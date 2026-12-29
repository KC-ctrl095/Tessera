// Counts what a search looks at: it must not grow with the chats.

/// A message of the person's, with a picture without a note of its own.
fn pasted(words: &str) -> EntryBody {
    EntryBody::User {
        content: vec![
            ContentPart::Image {
                mime: "image/jpeg".into(),
                data: "cGFzdGVk".into(),
            },
            ContentPart::text(words),
        ],
        author: None,
    }
}

/// One with a note of its own: it is a file too.
fn noted(words: &str, name: &str) -> EntryBody {
    let mut body = pasted(words);
    if let EntryBody::User { content, .. } = &mut body {
        let note = format!("[Attached image: {name} · 6 B · saved at /nowhere/{name}]");
        content.insert(1, ContentPart::text(note));
    }
    body
}

/// The database as a Tessera from before 0.3.0 left it: no word for a picture
/// without a note, and no lists.
fn as_before_0_3(s: &Store) {
    s.conn
        .lock()
        .execute_batch(
            "UPDATE entries SET text = replace(text, char(10) || '[Attached image]', '');
             INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');
             DELETE FROM said;
             DELETE FROM old_pictures;",
        )
        .unwrap();
    use_lists(s, false);
}

/// Whether a search may go by the lists.
fn use_lists(s: &Store, all_in: bool) {
    let mark = "UPDATE meta SET value = CAST(value AS INTEGER) || ?1 WHERE key = 'fts_upto'";
    let end = if all_in { " listed" } else { "" };
    s.conn.lock().execute(mark, [end]).unwrap();
}

fn number(s: &Store, sql: &str) -> i64 {
    s.conn.lock().query_row(sql, [], |r| r.get(0)).unwrap()
}

const LISTED: &str = "SELECT value LIKE '% listed' FROM meta WHERE key = 'fts_upto'";
const CLEAN: &str = "SELECT count(*) FROM meta WHERE key = 'fts_clean'";

#[test]
fn files_are_looked_for_only_among_messages_that_brought_some() {
    use std::sync::atomic::Ordering::Relaxed;
    let looked = |messages: usize, before_0_3: bool| {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.db");
        let mut s = Store::open(&path).unwrap();
        s.put_session(&info("beds"), &SessionInternal::default())
            .unwrap();
        s.append("beds", pasted("The fence leans")).unwrap();
        for i in 0..messages {
            s.append("beds", said(&format!("Paint the fence, part {i}")))
                .unwrap();
        }
        // (The index follows a moment later. This search waits for it.)
        s.find_chats("fence", 1).unwrap();
        if before_0_3 {
            as_before_0_3(&s);
            drop(s);
            s = Store::open(&path).unwrap();
            wait_for("listed", || number(&s, LISTED) == 1);
        }
        s.search.looked.store(0, Relaxed);
        let found = s.find_shared("fence", 10).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].said, "The fence leans");
        s.search.looked.load(Relaxed)
    };
    let (few, many) = (looked(20, false), looked(600, false));
    assert!(many < few + 50, "{few} steps, among 30 times as many {many}");
    // Among older ones the index is asked for all that have the word. None of
    // these is read: that takes 15 steps and a place on the disk for each.
    let (few, many) = (looked(20, true), looked(600, true));
    assert!(many < few + 580 * 8, "{few} steps, among 30 times as many {many}");
}

#[test]
fn a_person_may_say_the_words_that_mark_a_file() {
    let s = Store::in_memory().unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.append("beds", pasted("Look at the attached image I saved at noon"))
        .unwrap();
    s.find_chats("noon", 1).unwrap();
    for (query, there) in [
        ("attached", 1),
        ("image", 1),
        ("ima", 1),
        ("saved", 1),
        ("at", 1),
        ("attached image", 1),
        ("saved at noon", 1),
        ("savings at noon", 0),
    ] {
        let found = s.find_shared(query, 10).unwrap();
        assert_eq!(found.len(), there, "{query}");
    }
}

#[test]
fn pictures_the_index_has_no_word_for_are_listed_once() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.append("beds", said("Paint the fence")).unwrap();
    s.append("beds", pasted("The fence leans")).unwrap();
    s.append("beds", said("[Attached image: a.jpg · 6 B · saved at /tmp/a.jpg]"))
        .unwrap();
    s.find_chats("fence", 1).unwrap();
    as_before_0_3(&s);
    let texts = |s: &Store| -> Vec<String> {
        let conn = s.conn.lock();
        let mut texts = conn.prepare("SELECT text FROM entries ORDER BY id").unwrap();
        let texts = texts.query_map([], |r| r.get(0)).unwrap();
        texts.collect::<Result<_, _>>().unwrap()
    };
    let old = texts(&s);
    assert_eq!(old[1], "The fence leans");
    drop(s);
    let s = Store::open(&path).unwrap();
    wait_for("listed", || {
        // Found all the while, as before.
        assert_eq!(s.find_shared("leans", 10).unwrap().len(), 1);
        number(&s, LISTED) == 1
    });
    for query in ["leans", "photos"] {
        assert_eq!(s.find_shared(query, 10).unwrap().len(), 1, "{query}");
    }
    // The messages themselves are as they were.
    assert_eq!(texts(&s), old);
}

/// An older Tessera stored one and was ended before its index had it: the mark
/// still says that all is listed.
#[test]
fn a_picture_an_older_tessera_had_no_time_to_index_is_found() {
    let s = Store::in_memory().unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.append("beds", said("The fence is green")).unwrap();
    wait_for("indexed", || indexed(&s));
    s.append("beds", pasted("The gate is green")).unwrap();
    // (The index takes it in ten seconds later or with the next search.)
    let as_it_wrote = "UPDATE entries SET text = 'The gate is green' WHERE seq = 2";
    s.conn.lock().execute_batch(as_it_wrote).unwrap();
    assert_eq!(number(&s, LISTED), 1, "or the test proves nothing");
    for query in ["photos", "gate"] {
        assert_eq!(s.find_shared(query, 5).unwrap().len(), 1, "{query}");
    }
}

/// Older and newer pictures, with a note and without one, files and words
/// alone, in chats that go on, are deleted, rewound and cleaned: found is what
/// reading every message with the words finds, in the same order.
#[test]
fn older_and_newer_pictures_are_found_as_by_reading_every_message() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let s = Store::open(&path).unwrap();
    let chats = ["beds", "pond", "shed"];
    for chat in chats {
        s.put_session(&info(chat), &SessionInternal::default())
            .unwrap();
    }
    let send = |s: &Store, i: usize| {
        let words = match i % 4 {
            0 => format!("The fence leans, number {i}"),
            1 => format!("A gate and a fence, both green, {i}"),
            2 => format!("I attached it to the gate at noon {i}"),
            _ => format!("Nothing but Fencing {i}"),
        };
        let body = match i % 7 {
            0..=2 => pasted(&words),
            3 => noted(&words, &format!("gate-{i}.jpg")),
            4 => said(&format!(
                "[Attached file: fence-{i}.pdf · 1 B · saved at /nowhere/{i}]\n{words}"
            )),
            _ => said(&words),
        };
        s.append(chats[i % 3], body).unwrap()
    };
    let mut sent: Vec<Entry> = (0..90).map(|i| send(&s, i)).collect();
    s.find_chats("fence", 1).unwrap();
    as_before_0_3(&s);
    drop(s);
    let s = Store::open(&path).unwrap();
    wait_for("listed", || number(&s, LISTED) == 1);
    let listed = number(&s, "SELECT count(*) FROM old_pictures");
    assert!(listed > 30, "{listed}");
    let same = |s: &Store, when: &str| {
        for query in [
            "fence", "fen", "gate", "gate fence", "attached", "attached gate", "green photos", "leans 0",
            "noon", "jpg", "gate-3", "nowhere", "pasted",
        ] {
            let found = |lists: bool| -> Vec<(String, Option<u64>, String)> {
                use_lists(s, lists);
                let found = s.find_shared(query, 200).unwrap();
                found.into_iter().map(|f| (f.file.id, f.seq, f.said)).collect()
            };
            let (read, asked) = (found(false), found(true));
            assert_eq!(asked, read, "{query}, {when}");
        }
        // Without words: every picture there is, the newest first.
        let there = "SELECT count(*) FROM entries WHERE instr(body, '\"type\":\"image\"') > 0";
        let photos = s.find_shared("photos", 200).unwrap();
        assert_eq!(photos.len() as i64, number(s, there), "{when}");
        let times: Vec<u64> = photos.iter().map(|p| p.file.created_at).collect();
        assert!(times.is_sorted_by(|a, b| a >= b), "{when}");
        assert_eq!(s.find_shared("photos", 3).unwrap().len(), 3);
    };
    same(&s, "older ones alone");
    sent.extend((90..150).map(|i| send(&s, i)));
    same(&s, "newer ones beside them");
    // (Eight pictures and "fence" in every 28 of them.)
    assert_eq!(s.find_shared("fence", 200).unwrap().len(), 44);
    // Cleaned: the word is gone from the message and from what finds it.
    assert_eq!(s.find_shared("leans 56", 9).unwrap().len(), 1);
    let entry = &mut sent[56];
    entry.body = pasted("The fence $NAME, number 56");
    s.replace_entry(chats[56 % 3], entry).unwrap();
    assert!(s.find_shared("leans 56", 9).unwrap().is_empty());
    assert_eq!(s.find_shared("name 56", 9).unwrap().len(), 1);
    same(&s, "one cleaned");
    // The newest are gone, their numbers in use again: by words alone where a
    // picture was, and the other way round.
    s.truncate_entries("pond", 4).unwrap();
    s.delete_session("shed").unwrap();
    s.conn
        .lock()
        .execute_batch("DELETE FROM entries WHERE id > 20; UPDATE meta SET value = '20' WHERE key = 'fts_upto';")
        .unwrap();
    s.put_session(&info("shed"), &SessionInternal::default())
        .unwrap();
    for i in 0..90 {
        send(&s, i * 5 + 3);
    }
    same(&s, "numbers in use again");
}

/// Nothing that is done about older pictures puts a message into the index a
/// second time: what is taken out of it later has to be gone. (With 200
/// messages instead of 600 the index merges the old words away by itself.)
#[test]
fn a_password_taken_out_of_an_older_message_with_a_picture_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let store = Store::open(&path).unwrap();
    store
        .put_session(&info("chat"), &SessionInternal::default())
        .unwrap();
    let words: Vec<String> = (0..20).map(word).collect();
    let mut entries: Vec<Entry> = Vec::new();
    for i in 0..600 {
        if i % 30 == 0 {
            let body = pasted(&format!("the thing is {} for today", words[i / 30]));
            entries.push(store.append("chat", body).unwrap());
        } else {
            store
                .append("chat", said(&format!("Water bed number {i}")))
                .unwrap();
        }
    }
    wait_for("indexed", || indexed(&store));
    as_before_0_3(&store);
    drop(store);
    let store = Store::open(&path).unwrap();
    wait_for("listed", || number(&store, LISTED) == 1);
    let listed = number(&store, "SELECT count(*) FROM old_pictures");
    assert_eq!(listed, 20, "or the test proves nothing");
    wait_for("written anew", || number(&store, CLEAN) == 1);
    for entry in &mut entries {
        entry.body = pasted("the thing is $NAME for today");
        store.replace_entry("chat", entry).unwrap();
    }
    for w in &words {
        assert!(store.search(w, None, 5).unwrap().is_empty(), "{w} is found");
    }
    // (One can stay, see `replace_entry`.)
    assert!(on_disk(dir.path(), &words) <= 1);
    store
        .conn
        .lock()
        .execute_batch("INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)")
        .unwrap();
}

/// A password is taken out of an older message that brought a picture as it is
/// out of any other. The word its picture got meanwhile leaves no second copy.
#[test]
fn a_password_in_an_older_message_with_a_picture_leaves_the_search_index_too() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("chat"), &SessionInternal::default())
        .unwrap();
    let text = |i: u64, thing: &str| format!("the thing is {thing} for number {i} today");
    let mut entries = Vec::new();
    for i in 0..300 {
        entries.push(s.append("chat", said(&text(i, &word(i)))).unwrap());
        // Many small batches: the index lies in parts, as in daily use.
        if i % 5 == 0 {
            wait_for("indexed", || indexed(&s));
        }
    }
    wait_for("indexed", || indexed(&s));
    let gone: Vec<u64> = (0..300).step_by(30).collect();
    let words: Vec<String> = gone.iter().map(|i| word(*i)).collect();
    {
        // As an older Tessera wrote them: a picture, and no word for it.
        let conn = s.conn.lock();
        for i in &gone {
            conn.execute(
                "UPDATE entries SET body = ?1 WHERE seq = ?2",
                params![
                    serde_json::to_string(&pasted(&text(*i, &word(*i)))).unwrap(),
                    entries[*i as usize].seq as i64
                ],
            )
            .unwrap();
        }
    }
    use_lists(&s, false);
    drop(s);
    let s = Store::open(&path).unwrap();
    wait_for("listed", || number(&s, LISTED) == 1);
    assert_eq!(number(&s, "SELECT count(*) FROM old_pictures"), 10);
    for i in &gone {
        let entry = &mut entries[*i as usize];
        entry.body = pasted(&text(*i, "$NAME"));
        s.replace_entry("chat", entry).unwrap();
    }
    for w in &words {
        assert!(s.search(w, None, 5).unwrap().is_empty(), "still found: {w}");
    }
    // The index of an older Tessera is written anew, and leaves them behind. (One can stay, see `replace_entry`.)
    wait_for("written anew", || number(&s, CLEAN) == 1);
    assert!(on_disk(dir.path(), &words) <= 1);
    s.conn
        .lock()
        .execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('integrity-check',1)")
        .unwrap();
}

/// Every entry of the index that somebody said is in `said`, and nothing else.
const ALL_SAID: &str = "SELECT count(*) = (SELECT count(*) FROM said) FROM entries e JOIN said USING(id)
     WHERE e.kind IN ('user','assistant') AND NOT EXISTS (
         SELECT 1 FROM entries WHERE kind IN ('user','assistant') AND id NOT IN said)";

fn printed(text: &str) -> EntryBody {
    EntryBody::ToolResult {
        call_id: "c".into(),
        tool: "bash".into(),
        content: vec![ContentPart::text(text)],
        is_error: false,
        artifact: None,
        details: None,
    }
}

#[test]
fn what_was_said_is_found_without_reading_what_commands_printed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let s = Store::open(&path).unwrap();
    many(&s, 2_000);
    // All but every fiftieth is what a command printed, each on a page of its own.
    s.conn
        .lock()
        .execute_batch(
            "UPDATE entries SET kind = 'tool_result', text = 'fence ' || hex(zeroblob(1500)) WHERE id % 50 > 0;
             INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');",
        )
        .unwrap();
    drop(s);
    let s = Store::open(&path).unwrap();
    wait_for("listed", || number(&s, LISTED) == 1);
    assert_eq!(number(&s, ALL_SAID), 1);
    // How many pages the search has read from the file.
    let read = || {
        let conn = s.search.snapshot().unwrap();
        let (mut pages, mut most) = (0, 0);
        let what = rusqlite::ffi::SQLITE_DBSTATUS_CACHE_MISS;
        // SAFETY: the connection is open and ours for as long as `conn` is held.
        unsafe { rusqlite::ffi::sqlite3_db_status(conn.handle(), what, &mut pages, &mut most, 0) };
        pages
    };
    let before = read();
    assert_eq!(s.find_chats("fence", 5).unwrap()[0].count, Some(40));
    let pages = read() - before;
    assert!(pages < 400, "{pages} pages for 40 messages among 2,000");
}

/// An older Tessera went on with the database: it used numbers again, for
/// something else, and listed nothing. What was said is found at once, and the
/// same when all of it is listed.
#[test]
fn what_an_older_tessera_wrote_is_found_before_it_is_listed_and_after() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    for i in 1..=20 {
        let text = format!("The fence, part {i}");
        let body = if i % 2 == 1 { said(&text) } else { printed(&text) };
        s.append("beds", body).unwrap();
    }
    wait_for("indexed", || indexed(&s));
    // A new database is listed from its first message on. What is taken back is gone.
    assert_eq!((number(&s, LISTED), number(&s, ALL_SAID)), (1, 1));
    s.truncate_entries("beds", 19).unwrap();
    assert_eq!((number(&s, LISTED), number(&s, ALL_SAID)), (1, 1));
    drop(s);
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "PRAGMA foreign_keys = ON;
         DELETE FROM entries WHERE seq > 10;
         INSERT INTO entries(session_id, seq, ts, kind, body, text)
             SELECT session_id, seq + 9, ts, kind, body, text FROM entries WHERE seq BETWEEN 2 AND 10 ORDER BY seq;
         INSERT INTO entries_fts(rowid, text) SELECT id, text FROM entries WHERE id > 10;
         UPDATE meta SET value = '19' WHERE key = 'fts_upto';",
    )
    .unwrap();
    drop(old);
    let s = Store::open(&path).unwrap();
    let found = |query: &str| format!("{:?}", s.find_chats(query, 5).unwrap());
    let queries = ["fence", "part 3", "part 4", "fence 5", "bash", "gate"];
    let at_once = queries.map(found);
    assert_eq!(s.find_chats("fence", 5).unwrap()[0].count, Some(9));
    wait_for("listed", || number(&s, LISTED) == 1);
    assert_eq!(number(&s, ALL_SAID), 1);
    assert_eq!(queries.map(found), at_once);
}

/// The computer was switched off in between: the next start goes on behind the
/// last message that was listed, and an index that is clean stays as it is.
#[test]
fn listing_older_messages_goes_on_where_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let s = Store::open(&path).unwrap();
    many(&s, 1_000);
    s.conn
        .lock()
        .execute_batch(
            "DELETE FROM said;
             UPDATE meta SET value = '1000 to 600' WHERE key = 'fts_upto';",
        )
        .unwrap();
    drop(s);
    let s = Store::open(&path).unwrap();
    assert_eq!(number(&s, CLEAN), 1);
    wait_for("listed", || number(&s, LISTED) == 1);
    let listed = number(&s, "SELECT count(*) FROM said WHERE id > 600");
    assert_eq!((listed, number(&s, "SELECT count(*) FROM said")), (400, 400));
}

/// While it lists, an older Tessera uses the number of a message again that is
/// listed already, and writes how far its index goes.
#[test]
fn listing_begins_anew_where_an_older_tessera_wrote_meanwhile() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let s = Store::open(&path).unwrap();
    many(&s, 1_000);
    s.conn
        .lock()
        .execute_batch(
            "DELETE FROM said;
             CREATE TRIGGER fixture_older AFTER INSERT ON said
             WHEN NEW.id = 300 AND NOT EXISTS (SELECT 1 FROM meta WHERE key = 'fixture') BEGIN
                 INSERT INTO meta(key, value) VALUES ('fixture', '1');
                 DELETE FROM said WHERE id = 100;
                 UPDATE meta SET value = '1000' WHERE key = 'fts_upto';
             END;",
        )
        .unwrap();
    drop(s);
    let s = Store::open(&path).unwrap();
    wait_for("listed", || number(&s, LISTED) == 1);
    let wrote = "SELECT count(*) FROM meta WHERE key = 'fixture'";
    assert_eq!((number(&s, wrote), number(&s, ALL_SAID)), (1, 1));
}

/// Whether the index has the newest message, asked without a search.
fn all_in(s: &Store) -> bool {
    let conn = s.conn.lock();
    let last = "SELECT coalesce(MAX(id), 0) FROM entries";
    let last: i64 = conn.query_row(last, [], |r| r.get(0)).unwrap();
    search::indexed_through(&conn).unwrap() == last
}

#[test]
fn much_new_text_goes_into_the_index_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    let start = std::time::Instant::now();
    s.append("beds", said("Water the beds")).unwrap();
    // (A message alone waits for others: ten seconds, or until there is enough.)
    s.append("beds", said(&"Water the beds. ".repeat(9_000)))
        .unwrap();
    wait_for("indexed", || all_in(&s));
    assert!(start.elapsed().as_secs() < 8, "{:?}", start.elapsed());
}

#[test]
fn a_search_waits_for_a_chat_that_writes() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.append("beds", said("The fence is dry")).unwrap();
    std::thread::scope(|scope| {
        let conn = s.conn.lock();
        let asks = scope.spawn(|| {
            let start = std::time::Instant::now();
            let found = s.find_chats("fence", 5).map_or(0, |hits| hits.len());
            (found, start.elapsed())
        });
        std::thread::sleep(std::time::Duration::from_millis(300));
        drop(conn);
        // (A busy computer may come back to this one later than a search waits.)
        let (found, took) = asks.join().unwrap();
        assert!(found == 1 || took >= search::WRITER, "nothing in {took:?}");
    });
}

/// A database with this many messages of one word.
fn many(s: &Store, messages: usize) {
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.conn
        .lock()
        .execute_batch(&format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {messages})
             INSERT INTO entries(session_id, seq, ts, kind, body, text)
                 SELECT 'beds', i, i, 'user', '{{\"kind\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":\"fence\"}}]}}', 'fence' FROM n;
             INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');
             UPDATE meta SET value = '{messages}' WHERE key = 'fts_upto';"
        ))
        .unwrap();
}

#[test]
fn a_search_that_was_cut_off_reads_on_while_nobody_waits() {
    use std::sync::atomic::Ordering::Acquire;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    many(&s, 5_000);
    // One that saw everything has nothing to read on.
    assert!(s.find_chats("pond", 5).unwrap().is_empty());
    let read_on = s.search.read_on.clone();
    // More messages than a search counts.
    assert_eq!(s.find_chats("fence", 5).unwrap()[0].count, None);
    wait_for("read on", || read_on.load(Acquire) > 0);
    assert_eq!(read_on.load(Acquire), 5_000);
}

/// Chats with this many messages each that say "gate", or commands that printed
/// it, as an older Tessera left them: nobody has listed yet who said what.
fn gates(s: &Store, chats: usize, messages: usize, kind: &str) {
    let result = match kind {
        "tool_result" => r#""call_id":"c","tool":"bash","is_error":false,"#,
        _ => "",
    };
    let said = r#"[{"type":"text","text":"The gate is shut"}]"#;
    let body = format!(r#"{{"kind":"{kind}",{result}"content":{said}}}"#);
    for chat in 0..chats {
        s.put_session(&info(&format!("gate{chat}")), &SessionInternal::default())
            .unwrap();
        s.conn
            .lock()
            .execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
                 INSERT INTO entries(session_id, seq, ts, kind, body, text)
                     SELECT 'gate' || ?1, i, ?1 * 100000 + i, ?3, ?4, 'The gate is shut' FROM n",
                rusqlite::params![chat, messages, kind, body],
            )
            .unwrap();
    }
    s.conn
        .lock()
        .execute_batch(
            "INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');
             UPDATE meta SET value = (SELECT max(id) FROM entries) WHERE key = 'fts_upto';",
        )
        .unwrap();
}

/// A look stands still that long whenever it is asked whether its time is up:
/// every few messages.
fn slow_disk(s: &Store, stands: std::time::Duration) {
    let slow = &s.search.slow;
    slow.store(
        stands.as_micros() as usize,
        std::sync::atomic::Ordering::Release,
    );
}

#[test]
fn a_search_whose_time_is_up_still_shows_what_it_found() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    // One chat is all there is, and to count its messages takes far too long.
    gates(&s, 1, 5_000, "user");
    slow_disk(&s, Duration::from_millis(60));
    let hits = s.find_chats("gate", 5).unwrap();
    assert_eq!(hits.len(), 1, "a slow disk isn't an empty one");
    assert_eq!((hits[0].seq, hits[0].count), (5_000, None));
}

#[test]
fn a_search_whose_time_is_up_before_the_first_one_is_no_answer() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    // Said once, long ago. What stands before it never counts.
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    s.append("beds", said("The gate is shut")).unwrap();
    gates(&s, 1, 12_000, "note");
    slow_disk(&s, Duration::from_millis(60));
    let found = s.find_chats("gate", 5);
    assert!(found.is_err(), "nothing found, it says: {found:?}");
    slow_disk(&s, Duration::ZERO);
    assert_eq!(s.find_chats("gate", 5).unwrap()[0].session_id, "beds");
    assert_eq!(s.find_chats("pond", 5).unwrap(), []);
}

/// More of them than are looked at: "try again" would find no more.
#[test]
fn a_word_that_only_tools_were_called_with_is_found_nowhere() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    gates(&s, 1, 2_500, "assistant");
    let call = EntryBody::Assistant {
        content: vec![AssistantPart::ToolCall {
            id: "c".into(),
            name: "bash".into(),
            arguments: serde_json::json!({"command": "echo The gate is shut"}),
        }],
        model: info("beds").model,
        usage: Usage::default(),
        stop: StopReason::ToolUse,
        error: None,
        author: None,
    };
    let body = serde_json::to_string(&call).unwrap();
    let changed = s.conn.lock().execute("UPDATE entries SET body = ?1", [body]);
    assert_eq!(changed.unwrap(), 2_500);
    assert_eq!(s.find_chats("gate", 5).unwrap(), []);
}

/// A message or a chat of another version, or a damaged one.
#[test]
fn what_cannot_be_read_is_left_out_and_the_rest_is_found() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    gates(&s, 3, 2, "user");
    let found = || {
        let hits = s.find_chats("gate", 5).unwrap().into_iter();
        hits.map(|h| (h.session_id, h.seq)).collect::<Vec<_>>()
    };
    let chat = |id: &str, seq| (id.to_owned(), seq);
    let all = [chat("gate2", 2), chat("gate1", 2), chat("gate0", 2)];
    assert_eq!(found(), all);
    let unread = "UPDATE entries SET body = '{\"from\":\"tomorrow\"}' WHERE session_id = 'gate2' AND seq = 2";
    s.conn.lock().execute(unread, []).unwrap();
    let older = [chat("gate2", 1), chat("gate1", 2), chat("gate0", 2)];
    assert_eq!(found(), older);
    let unread = "UPDATE sessions SET info = json_set(info, '$.title', 5) WHERE id = 'gate1'";
    s.conn.lock().execute(unread, []).unwrap();
    assert_eq!(found(), [chat("gate2", 1), chat("gate0", 2)]);
}

#[test]
fn what_commands_printed_has_its_time_too() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    // Finding out that nobody said it takes all the time there is.
    gates(&s, 3, 12_000, "tool_result");
    slow_disk(&s, Duration::from_millis(60));
    let hits = s.find_chats("gate", 5).unwrap();
    assert!(!hits.is_empty() && hits.iter().all(|h| h.output));
    assert_eq!(hits[0].session_id, "gate2");
}

#[test]
fn with_enough_chats_a_search_no_longer_counts() {
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    gates(&s, 40, 50, "user");
    let ids = |hits: Vec<SearchHit>| hits.into_iter().map(|h| h.session_id).collect::<Vec<_>>();
    let all = s.find_chats("gate", 5).unwrap();
    assert!(all.iter().all(|h| h.count == Some(50)), "{all:?}");
    slow_disk(&s, Duration::from_millis(60));
    let start = Instant::now();
    let few = s.find_chats("gate", 5).unwrap();
    let took = start.elapsed();
    assert!(took < Duration::from_millis(1250), "{took:?}");
    // The same ones, without a number that wouldn't be right.
    assert!(few.iter().all(|h| h.count.is_none()), "{few:?}");
    assert_eq!(ids(few), ids(all));
}

#[test]
fn reading_on_stops_for_whoever_wants_something_and_at_the_end() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::atomic::Ordering::{Acquire, SeqCst};
    use std::time::{Duration, Instant};
    const ALL: usize = 5_000;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    many(&s, ALL);
    let read_on = s.search.read_on.clone();
    // It has begun, and stands still until somebody says that they wait. (SQLite
    // asks for leave to use a function. Nothing else there uses this one.)
    let begin = |s: &Store| {
        let (begins, begun) = std::sync::mpsc::channel();
        let mut begins = Some(begins);
        let (wanted, read_on) = (s.search.wanted.clone(), read_on.clone());
        let hold = move |asked: AuthContext<'_>| {
            if let AuthAction::Function { function_name } = asked.action
                && function_name == "length"
                && let Some(begins) = begins.take()
            {
                let _ = begins.send(());
                let until = Instant::now() + Duration::from_secs(30);
                while wanted.load(Acquire) == 0 {
                    if Instant::now() >= until {
                        // They wait, and it would go on to the end.
                        read_on.fetch_add(ALL, SeqCst);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
            Authorization::Allow
        };
        s.search.snapshot().unwrap().authorizer(Some(hold)).unwrap();
        s.find_chats("fence", 5).unwrap();
        begun.recv_timeout(Duration::from_secs(60)).unwrap();
    };
    let stops = |what: &str, asks: &dyn Fn()| {
        begin(&s);
        asks();
        // (It had the connection they needed, so it is over.)
        let read = read_on.swap(0, SeqCst);
        assert!(read < ALL / 10, "{what}: {read} messages");
    };
    stops("the next letter", &|| {
        assert!(s.find_chats("pond", 5).unwrap().is_empty());
    });
    stops("files", &|| {
        assert!(s.find_shared("fence", 5).unwrap().is_empty());
    });
    let entry = Entry {
        client_id: None,
        seq: 7,
        ts: 7,
        body: said("$NAME"),
    };
    stops("a password", &|| s.replace_entry("beds", &entry).unwrap());
    // The store closes: its worker is gone as soon.
    begin(&s);
    drop(s);
    wait_for("closed", || Arc::strong_count(&read_on) == 1);
    let read = read_on.load(Acquire);
    assert!(read < ALL / 10, "{read} messages");
}

#[test]
fn a_pasted_picture_beside_a_file_is_found_too() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("test.db")).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    let mut files = Vec::new();
    for (name, mime) in [("plan.pdf", "application/pdf"), ("bed.jpg", "image/jpeg")] {
        let path = dir.path().join(name);
        std::fs::write(&path, "x").unwrap();
        let file = SharedFile {
            id: name.into(),
            name: name.into(),
            mime: mime.into(),
            session_id: Some("beds".into()),
            source: "upload".into(),
            path: path.display().to_string(),
            ..Default::default()
        };
        s.add_shared_file(&file, true).unwrap();
        files.push(file);
    }
    // One is pasted, a file's note stands behind it. The other has its own.
    for (file, what) in files.iter().zip(["file", "image"]) {
        let mut body = pasted("The fence leans");
        if let EntryBody::User { content, .. } = &mut body {
            let note = format!("[Attached {what}: {} · 1 B · saved at {}]", file.name, file.path);
            content.insert(1, ContentPart::text(note));
        }
        s.append("beds", body).unwrap();
    }
    let names = |query: &str| {
        let found = s.find_shared(query, 9).unwrap();
        let mut names: Vec<String> = found.into_iter().map(|f| f.file.name).collect();
        names.sort();
        names
    };
    assert_eq!(names("fence"), ["Photo", "bed.jpg", "plan.pdf"]);
    assert_eq!(names("images"), ["Photo", "bed.jpg"]);
}

/// A message is taken back, sent again, and later a password is taken out of
/// it: the first copy, which the index has marked as gone, doesn't come back.
#[test]
fn a_password_taken_out_of_a_message_that_was_sent_twice_is_not_found() {
    taken_out_of_a_message_sent_twice(false);
}

/// The same where an older Tessera sent it twice: it gave both one number.
#[test]
fn a_password_taken_out_of_a_message_an_older_tessera_sent_twice_is_not_found() {
    taken_out_of_a_message_sent_twice(true);
}

fn taken_out_of_a_message_sent_twice(older: bool) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut s = Store::open(&path).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    let text = |i: u64, thing: &str| format!("the thing is {thing} for number {i} today");
    for i in 0..1_200 {
        s.append("beds", said(&text(i, &word(i)))).unwrap();
    }
    wait_for("indexed", || indexed(&s));
    // The older messages lie in one part of the index, as after its cleaning.
    s.conn
        .lock()
        .execute_batch("INSERT INTO entries_fts(entries_fts) VALUES ('optimize')")
        .unwrap();
    let last = number(&s, "SELECT max(id) FROM entries");
    s.truncate_entries("beds", 1_190).unwrap();
    if older {
        // (It doesn't write down which numbers were used.)
        let used = "DELETE FROM meta WHERE key = 'ids_used'";
        s.conn.lock().execute_batch(used).unwrap();
    }
    let again: Vec<Entry> = (1_190..1_200)
        .map(|i| s.append("beds", said(&text(i, &word(i)))).unwrap())
        .collect();
    assert_eq!(again[0].seq, 1_191);
    let first = number(&s, "SELECT id FROM entries WHERE seq = 1191");
    assert_eq!(first, if older { last - 9 } else { last + 1 });
    wait_for("indexed", || indexed(&s));
    for i in 1_200..1_260 {
        s.append("beds", said(&text(i, "dry"))).unwrap();
        if i % 5 == 0 {
            wait_for("indexed", || indexed(&s));
        }
    }
    if older {
        wait_for("indexed", || indexed(&s));
        use_lists(&s, false);
        drop(s);
        s = Store::open(&path).unwrap();
        wait_for("listed and cleaned", || {
            number(&s, LISTED) + number(&s, CLEAN) == 2
        });
    }
    for (mut entry, i) in again.into_iter().zip(1_190..) {
        entry.body = said(&text(i, "$NAME"));
        s.replace_entry("beds", &entry).unwrap();
        assert!(s.search(&word(i), None, 5).unwrap().is_empty(), "{i}");
    }
    s.conn
        .lock()
        .execute_batch("INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)")
        .unwrap();
    // The newest chat goes, and the next one goes on behind it.
    let last = number(&s, "SELECT max(id) FROM entries");
    s.delete_session("beds").unwrap();
    s.put_session(&info("pond"), &SessionInternal::default())
        .unwrap();
    s.append("pond", said("The pond is dry")).unwrap();
    assert_eq!(number(&s, "SELECT max(id) FROM entries"), last + 1);
    assert_eq!(s.find_chats("pond", 5).unwrap().len(), 1);
}
