/// A tool's result with pictures of these lengths, `n` making them its own.
fn looked(n: usize, lengths: &[usize]) -> EntryBody {
    let picture = |length: &usize| ContentPart::Image {
        mime: "image/png".into(),
        data: format!("{n:08}").repeat(length / 8).into(),
    };
    let mut content = vec![ContentPart::text(format!("looked {n}"))];
    content.extend(lengths.iter().map(picture));
    EntryBody::ToolResult {
        call_id: format!("call-{n}"),
        tool: "read".into(),
        content,
        is_error: false,
        artifact: None,
        details: None,
    }
}

fn pictures(entry: &Entry) -> Vec<Picture> {
    let (EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. }) = &entry.body
    else {
        return Vec::new();
    };
    let of = |p: &ContentPart| match p {
        ContentPart::Image { data, .. } => Some(data.clone()),
        ContentPart::Text { .. } => None,
    };
    content.iter().filter_map(of).collect()
}

const LARGE: usize = 1 << 20;

#[test]
fn a_history_in_memory_weighs_what_its_words_weigh() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let mut told = Vec::new();
    // Half of them before the history is first read, half added to it.
    for n in 0..8 {
        if n == 4 {
            assert_eq!(s.history("a").unwrap().len(), 4);
        }
        told.push(s.append("a", looked(n, &[LARGE, 64, 2 * LARGE])).unwrap());
    }
    let kept = s.history_cache_stats().1;
    assert!(kept < 64 << 10, "{kept} bytes for a few words");
    let same = |s: &Store| {
        for got in [
            s.history("a").unwrap().to_vec(),
            s.context_history("a").unwrap().to_vec(),
            s.entries("a", 0).unwrap(),
            s.entries_page("a", None, 120).unwrap().entries,
        ] {
            assert!(told[told.len() - got.len()..] == got, "not what was said");
            // What is saved, sent or shown of it is the same to the letter.
            let last = serde_json::to_string(got.last().unwrap()).unwrap();
            assert!(last == serde_json::to_string(told.last().unwrap()).unwrap());
        }
    };
    same(&s);
    drop(s);
    same(&Store::open(&path).unwrap());
}

#[test]
fn a_page_for_a_device_that_asks_for_pictures_is_full_of_words_not_of_them() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let mut told = Vec::new();
    for n in 0..130 {
        told.push(s.append("a", looked(n, &[LARGE / 16, 64])).unwrap());
    }
    // With them in it, a few messages are a page.
    assert_eq!(s.entries_page("a", None, 120).unwrap().entries.len(), 7);
    let page = s.entries_page_for("a", None, 120, true).unwrap();
    assert_eq!((page.entries.len(), page.before), (120, Some(11)));
    let json = serde_json::to_string(&page.entries).unwrap();
    assert!(json.len() < 120 * 450, "{} bytes", json.len());
    let rest = s.entries_page_for("a", page.before, 120, true).unwrap();
    assert_eq!((rest.entries.len(), rest.before), (10, None));
    // Each says where its picture is, and has the small one.
    for (e, told) in rest.entries.iter().chain(&page.entries).zip(&told) {
        let (at, whole) = (pictures(e), pictures(told));
        assert_eq!((e.seq, &at[1]), (told.seq, &whole[1]));
        let at = serde_json::to_value(&at[0]).unwrap();
        let id = at["id"].as_str().unwrap();
        assert_eq!(search::sent_picture(id), Some(("a", e.seq, 1)));
        assert_eq!(search::sent_at(id), Some(&*e.ts.to_string()));
        assert_eq!(at["size"], LARGE / 16 / 4 * 3);
    }
    // A long text still ends a page.
    for _ in 0..3 {
        let body = EntryBody::User {
            content: vec![ContentPart::text("x".repeat(300 << 10))],
            author: None,
        };
        s.append("a", body).unwrap();
    }
    let page = s.entries_page_for("a", None, 120, true).unwrap();
    assert_eq!((page.entries.len(), page.before), (1, Some(133)));
    // So do about 8 MB that would have to be read for it.
    for n in 0..20 {
        s.append("a", looked(n, &[LARGE])).unwrap();
    }
    let page = s.entries_page_for("a", None, 120, true).unwrap();
    assert_eq!((page.entries.len(), page.before), (7, Some(147)));
}

#[test]
fn whoever_looks_at_a_chat_does_not_hold_up_those_at_work() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let e = s.append("a", looked(7, &[LARGE, 2 * LARGE])).unwrap();
    // While the chats' own connection is busy, a page and a picture come.
    let (tell, told) = std::sync::mpsc::channel();
    std::thread::scope(|threads| {
        let at_work = s.conn.lock();
        threads.spawn(|| {
            let page = s.entries_page_for("a", None, 120, true).unwrap();
            let length = |ts| s.sent_text(("a", e.seq, 2), ts, str::len).unwrap();
            tell.send((page.entries.len(), length(None), length(Some(e.ts)), length(Some(1))))
        });
        let came = told.recv_timeout(std::time::Duration::from_secs(5));
        drop(at_work);
        assert_eq!(came, Ok((1, Some(2 * LARGE), Some(2 * LARGE), None)));
    });
    // The words before them are no picture.
    assert_eq!(s.sent_text(("a", e.seq, 0), None, str::len).unwrap(), None);
}

#[test]
fn a_photo_is_told_of_as_it_is_drawn() {
    use base64::Engine as _;
    // Stored lying down, 400 by 300, with a camera's note how to turn it.
    let photo = |turn: u8| {
        let mut exif = b"Exif\0\0MM\0\x2A\0\0\0\x08\0\x01".to_vec();
        exif.extend([1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]);
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1, 0, exif.len() as u8 + 2];
        jpeg.extend(exif);
        jpeg.extend([0xff, 0xc0, 0, 17, 8, 1, 44, 1, 144, 3]);
        jpeg.extend([0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xda]);
        jpeg.resize(20_000, 0);
        base64::engine::general_purpose::STANDARD.encode(jpeg)
    };
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    for (turn, sides) in [(1, (400, 300)), (6, (300, 400)), (8, (300, 400)), (3, (400, 300))] {
        let image = ContentPart::Image {
            mime: "image/jpeg".into(),
            data: photo(turn).into(),
        };
        let body = EntryBody::User {
            content: vec![image],
            author: None,
        };
        let added = s.append("a", body).unwrap();
        // Just added, out of the chat's history in memory, and in a page.
        let kept = s.history("a").unwrap().last().unwrap().clone();
        let page = s.entries_page_for("a", None, 1, true).unwrap();
        for mut entry in [added, kept, page.entries[0].clone()] {
            super::tell_of_pictures("a", &mut entry);
            let at = serde_json::to_value(&pictures(&entry)[0]).unwrap();
            assert_eq!((&at["width"], &at["height"]), (&sides.0.into(), &sides.1.into()));
            assert_eq!(at["size"], 20_000);
        }
    }
}

#[test]
fn a_picture_goes_with_its_message_into_another_chat() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    for id in ["a", "b"] {
        s.put_session(&info(id), &SessionInternal::default())
            .unwrap();
    }
    let told = s.append("a", looked(1, &[LARGE, LARGE])).unwrap();
    let read = s.entries("a", 0).unwrap().remove(0);
    let copy = s.append("b", read.body.clone()).unwrap();
    s.delete_session("a").unwrap();
    assert!(copy.body == told.body);
    assert!(s.entries("b", 0).unwrap()[0].body == told.body);
    // What only says where the picture was can still be shown, but not be
    // stored as if it had one.
    assert!(pictures(&read)[0].text().is_err());
    let shown = serde_json::to_string(&read).unwrap();
    assert!(shown.contains("looked 1") && shown.len() < 1024);
    assert!(s.append("b", read.body.clone()).is_err());
    assert_eq!(s.entries("b", 0).unwrap().len(), 1);
}

#[test]
fn what_is_read_to_be_sent_brings_its_pictures() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let told: Vec<Entry> = (0..3)
        .map(|n| s.append("a", looked(n, &[LARGE])).unwrap())
        .collect();
    let all = s.entries_to_send("a", 0, 4 * LARGE).unwrap();
    let end = s.entries_to_send("a", told[1].seq, 4 * LARGE).unwrap();
    assert!(s.entries_to_send("a", u64::MAX, LARGE).unwrap().is_empty());
    assert_eq!(s.history_cache_stats().0, 0, "nobody works in this chat");
    // More than fits is cut before it goes out: no picture of it is held.
    let more = s.entries_to_send("a", 0, 2 * LARGE).unwrap();
    assert!(more == told);
    s.truncate_entries("a", 0).unwrap();
    assert!(all == told && end == told[2..]);
    assert!(pictures(&more[0])[0].text().is_err());
}

#[test]
fn a_message_that_was_taken_back_never_lends_its_place_to_another_picture() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    s.append("a", said("look")).unwrap();
    s.append("a", looked(1, &[LARGE])).unwrap();
    let before = s.entries("a", 1).unwrap().remove(0);
    s.truncate_entries("a", 1).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(3));
    let new = s.append("a", looked(2, &[LARGE])).unwrap();
    assert_eq!(new.seq, before.seq);
    assert!(pictures(&before)[0].text().is_err());
    assert!(s.entries("a", 1).unwrap()[0].body == new.body);
}

/// Every request sends the pictures of a chat once more. After the first one it
/// is known where they stand, and nothing else of their messages is read.
#[test]
fn a_picture_that_is_sent_again_is_read_alone() {
    use std::sync::atomic::Ordering::Relaxed;
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let mut told = s.append("a", looked(1, &[LARGE, 64, 2 * LARGE])).unwrap();
    let sent = pictures(&s.history("a").unwrap()[0]);
    let same = |told: &Entry| {
        for (sent, told) in sent.iter().zip(pictures(told)) {
            assert!(sent.text().unwrap() == told.text().unwrap());
        }
    };
    let whole = &s.pictures.as_ref().unwrap().whole;
    for _ in 0..5 {
        same(&told);
    }
    assert_eq!(whole.load(Relaxed), 2, "each picture once");
    // With other words before them they stand elsewhere.
    let EntryBody::ToolResult { content, .. } = &mut told.body else {
        unreachable!()
    };
    content[0] = ContentPart::text("\"looked\" once more, and said more about it");
    s.replace_entry("a", &told).unwrap();
    same(&told);
    assert_eq!(whole.load(Relaxed), 4);
    // Another message in the place of theirs has pictures of its own.
    s.truncate_entries("a", 0).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(3));
    s.append("a", looked(2, &[LARGE, 64, 2 * LARGE])).unwrap();
    assert!(sent[0].text().is_err() && sent[2].text().is_err());
}

/// Where a picture stood there may be words by now, with a quote at both ends.
/// They are never taken for the picture if there is another one between them.
#[test]
fn words_in_the_place_of_a_picture_are_not_sent_for_it() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let message = |before: usize| {
        let mut body = looked(1, &[LARGE]);
        let EntryBody::ToolResult { content, .. } = &mut body else {
            unreachable!()
        };
        content[0] = ContentPart::text("-".repeat(before));
        // (As long as the picture from its first quote to its last one.)
        let words = format!("\"-\"{}\"", "-".repeat(LARGE - 4));
        content.push(ContentPart::text(words));
        body
    };
    let stored = || -> String {
        let body = "SELECT body FROM entries";
        s.conn.lock().query_row(body, [], |r| r.get(0)).unwrap()
    };
    let mut told = s.append("a", message(3 * LARGE)).unwrap();
    let sent = pictures(&s.history("a").unwrap()[0]).remove(0);
    let same = |told: &Entry| sent.text().unwrap() == pictures(told)[0].text().unwrap();
    assert!(same(&told));
    // What stands before them gets shorter by the way from one to the other.
    let body = stored();
    let at = body.find("\"00000001").unwrap() + 1;
    let words = body.find("\\\"").unwrap() + 2;
    told.body = message(3 * LARGE - (words - at));
    s.replace_entry("a", &told).unwrap();
    let body = stored().into_bytes();
    assert_eq!([body[at - 1], body[at + 2], body[at + LARGE]], [b'"'; 3]);
    assert!(same(&told));
}

#[test]
fn a_private_chat_keeps_its_pictures_to_itself() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    let mut private = info("p");
    private.private = true;
    s.put_session(&private, &SessionInternal::default())
        .unwrap();
    let told = s.append("p", looked(1, &[LARGE])).unwrap();
    let read = s.history("p").unwrap()[0].clone();
    s.delete_session("p").unwrap();
    // Nowhere but here, so it can't go away under whoever has it.
    assert!(read == told);
}

#[test]
fn the_end_of_a_history_begins_with_the_turn_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    for private in [false, true] {
        let id = if private { "private" } else { "stored" };
        let mut info = info(id);
        info.private = private;
        s.put_session(&info, &SessionInternal::default()).unwrap();
        let asked = |text: &str| EntryBody::User {
            content: vec![ContentPart::text(text)],
            author: None,
        };
        let answered = |text: &str| EntryBody::Assistant {
            content: vec![AssistantPart::Text { text: text.into() }],
            model: ModelRef {
                provider: "p".into(),
                model: "m".into(),
            },
            usage: Usage::default(),
            stop: StopReason::Stop,
            error: None,
            author: None,
        };
        for body in [
            asked("one"),
            answered("1"),
            asked("two"),
            looked(1, &[LARGE]),
            answered("2"),
            asked("three"),
        ] {
            s.append(id, body).unwrap();
        }
        let first = |seq| {
            let entries = s.entries_from_turn(id, seq).unwrap();
            assert_eq!(entries.last().unwrap().seq, 6);
            entries[0].seq
        };
        assert_eq!([0, 1, 2, 3, 4, 5, 6, 9].map(first), [1, 1, 1, 3, 3, 3, 6, 6]);
        if !private {
            // What came before isn't even looked at.
            s.conn
                .lock()
                .execute(
                    "UPDATE entries SET body = '' WHERE session_id = ?1 AND seq < 3",
                    [id],
                )
                .unwrap();
            assert_eq!(first(5), 3);
        }
    }
}

thread_local! {
    /// The room for histories in memory, as on another computer.
    pub(super) static ROOM: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    /// And for those of the chats at work, where that is more.
    pub(super) static WORK_ROOM: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    /// How far a test put the clock on.
    pub(super) static LATER: std::cell::Cell<std::time::Duration> = const { std::cell::Cell::new(std::time::Duration::ZERO) };
}

/// `ROOM` for the rest of a test.
struct Room;

impl Room {
    fn of(bytes: usize) -> Self {
        ROOM.set(Some(bytes));
        Self
    }

    /// `bytes`, and more for the chats at work.
    fn and_at_work(bytes: usize, at_work: usize) -> Self {
        WORK_ROOM.set(Some(at_work));
        Self::of(bytes)
    }
}

impl Drop for Room {
    fn drop(&mut self) {
        ROOM.set(None);
        WORK_ROOM.set(None);
    }
}

/// With little memory no history is kept, and a chat is read anew for every
/// step. Its pictures aren't: what is said beside them is known.
#[test]
fn a_history_that_is_not_kept_is_read_without_its_pictures() {
    use std::sync::atomic::Ordering::Relaxed;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    let mut told = Vec::new();
    for n in 0..12 {
        let lengths: &[usize] = if n % 2 == 0 { &[LARGE, 64] } else { &[64] };
        told.push(s.append("a", looked(n, lengths)).unwrap());
    }
    drop(s);
    let _room = Room::of(0);
    let s = Store::open(&path).unwrap();
    for _ in 0..10 {
        assert!(s.context_history("a").unwrap()[..] == told);
    }
    let reads = &s.request_reads;
    assert_eq!(reads.pictured.load(Relaxed), 6, "each picture once");
    // Nor is one read that comes while the chat goes on.
    told.push(s.append("a", looked(12, &[LARGE])).unwrap());
    assert!(s.context_history("a").unwrap()[..] == told);
    assert!(s.history("a").unwrap()[..] == told);
    assert!(s.entries("a", 5).unwrap()[..] == told[5..]);
    assert_eq!(reads.pictured.load(Relaxed), 6);
    assert_eq!(s.history_cache_stats().0, 0);
    // With room for one chat, the history of the other one makes way for it.
    let _room = Room::of(6_000);
    s.put_session(&info("b"), &SessionInternal::default())
        .unwrap();
    let mut other = vec![s.append("b", looked(20, &[LARGE])).unwrap()];
    for _ in 0..3 {
        assert!(s.context_history("a").unwrap()[..] == told);
        assert!(s.context_history("b").unwrap()[..] == other);
        assert!(s.history_cache_stats().0 > 0);
        other.push(s.append("b", said(&"b".repeat(5_000))).unwrap());
    }
    assert_eq!(reads.pictured.load(Relaxed), 6);
}

/// What is known of messages with pictures is what stands in the database,
/// whoever changes it.
#[test]
fn what_is_said_beside_pictures_follows_every_change() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let _room = Room::of(0);
    let s = Store::open(&path).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    // Read from the database itself, whatever is known.
    let same = |what: &str| {
        let there = s.entries_to_send("a", 0, usize::MAX >> 2).unwrap();
        for got in [s.context_history("a").unwrap(), s.history("a").unwrap()] {
            assert!(got[..] == there[..], "{what}");
            for (got, there) in got.iter().zip(&there) {
                let text = |e: &Entry| serde_json::to_string(e).unwrap();
                assert!(text(got) == text(there), "{what}");
            }
        }
    };
    let mut entries: Vec<Entry> = (0..6)
        .map(|n| s.append("a", looked(n, &[LARGE])).unwrap())
        .collect();
    same("added");
    let EntryBody::ToolResult { details, .. } = &mut entries[1].body else {
        unreachable!()
    };
    *details = Some(serde_json::json!({"took": 5}));
    s.amend_entry("a", &entries[1]).unwrap();
    same("amended");
    entries[2].body = looked(12, &[LARGE]);
    s.replace_entry("a", &entries[2]).unwrap();
    same("rewritten");
    entries[3].body = said("no picture any more");
    s.replace_entry("a", &entries[3]).unwrap();
    same("its picture gone");
    s.truncate_entries("a", 4).unwrap();
    same("taken back");
    s.append("a", looked(15, &[LARGE])).unwrap();
    same("another one in its place");
    let elsewhere = Store::open(&path).unwrap();
    entries[0].body = looked(10, &[LARGE]);
    elsewhere.replace_entry("a", &entries[0]).unwrap();
    same("rewritten by another program");
    elsewhere.truncate_entries("a", 4).unwrap();
    elsewhere.append("a", looked(25, &[LARGE])).unwrap();
    same("taken back by another program");
    s.delete_session("a").unwrap();
    assert!(s.context_history("a").unwrap().is_empty());
    assert!(s.histories.lock().pictured.is_empty());
    // One that was just opened hasn't looked yet whether somebody else writes.
    s.put_session(&info("b"), &SessionInternal::default())
        .unwrap();
    let new = Store::open(&path).unwrap();
    let mut entry = new.append("b", looked(1, &[LARGE])).unwrap();
    entry.body = looked(2, &[LARGE]);
    s.replace_entry("b", &entry).unwrap();
    assert!(new.context_history("b").unwrap()[..] == [entry]);
}

#[test]
fn what_is_known_beside_pictures_has_a_limit() {
    let dir = tempfile::tempdir().unwrap();
    let _room = Room::of(0);
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    let mut told = Vec::new();
    for id in ["a", "b", "c"] {
        s.put_session(&info(id), &SessionInternal::default())
            .unwrap();
        for n in 0..12 {
            let mut body = looked(n, &[32 << 10]);
            if let EntryBody::ToolResult { details, .. } = &mut body {
                // One alone is too much.
                let words = if n == 7 { PICTURED } else { PICTURED / 20 };
                *details = Some(serde_json::json!("w".repeat(words)));
            }
            told.push((id, s.append(id, body).unwrap()));
            let known = s.histories.lock();
            let known = known.pictured.values().flat_map(|of| of.values());
            assert!(known.map(|(_, words)| words).sum::<usize>() <= PICTURED);
        }
    }
    for id in ["a", "b", "c"] {
        let of = told.iter().filter(|(chat, _)| *chat == id);
        let of: Vec<Entry> = of.map(|(_, e)| e.clone()).collect();
        assert!(s.context_history(id).unwrap()[..] == of);
    }
}

/// Chats that say a little more beside their pictures than there is room for:
/// a step reads again what is too much, not all of it. What stands before a
/// checkpoint makes way for what comes after.
#[test]
fn a_little_too_much_beside_pictures_costs_a_little() {
    use std::sync::atomic::Ordering::Relaxed;
    let dir = tempfile::tempdir().unwrap();
    let _room = Room::of(0);
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    let look = |id: &str, n: usize| {
        let mut body = looked(n, &[32 << 10]);
        if let EntryBody::ToolResult { details, .. } = &mut body {
            // There is room for 19 of these.
            *details = Some(serde_json::json!("w".repeat(PICTURED / 20)));
        }
        s.append(id, body).unwrap()
    };
    // How many of a chat's messages with pictures one step reads again.
    let step = |id: &str| {
        let before = s.request_reads.pictured.load(Relaxed);
        s.context_history(id).unwrap();
        s.request_reads.pictured.load(Relaxed) - before
    };
    for id in ["a", "b", "c"] {
        s.put_session(&info(id), &SessionInternal::default())
            .unwrap();
        step(id);
    }
    for n in 0..24 {
        look("a", n);
    }
    for _ in 0..3 {
        assert_eq!(step("a"), 5);
    }
    s.append("a", checkpoint(20)).unwrap();
    for n in 0..12 {
        look("a", n);
        assert_eq!(step("a"), 0, "after {n} more");
    }
    // Two chats that have room for all but one of theirs.
    s.delete_session("a").unwrap();
    for n in 0..10 {
        look("b", n);
        look("c", n);
    }
    for _ in 0..3 {
        assert_eq!([step("b"), step("c")], [1; 2]);
    }
}
