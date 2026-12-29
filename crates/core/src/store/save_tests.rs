// What a save writes: counted in pages of the log, so it must not grow back.

/// The pages in the log since it was last emptied.
fn log_pages(s: &Store) -> u64 {
    let path = s.conn.lock().path().unwrap().to_owned();
    let size = std::fs::metadata(format!("{path}-wal")).map_or(0, |m| m.len());
    size.saturating_sub(32) / (4096 + 24)
}

fn empty_log(s: &Store) {
    assert!(search::log_emptied(&s.conn.lock()));
}

#[test]
fn a_save_writes_only_what_changed() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("saves.db")).unwrap();
    // Others in the lists, and a chat with a frozen prompt of 60 KB.
    for n in 0..200 {
        let mut other = info(&format!("other-{n}"));
        other.updated_at = n;
        s.put_session(&other, &SessionInternal::default()).unwrap();
    }
    let mut chat = info("beds");
    chat.updated_at = 100;
    chat.task = Some(TaskLedger {
        goal: "Plant the beds. ".repeat(400),
        ..Default::default()
    });
    let mut state = SessionInternal {
        system_prompt: Some("You look after a garden. ".repeat(2_500)),
        revision: 100,
        ..Default::default()
    };
    s.put_session(&chat, &state).unwrap();
    let mut save = |chat: &SessionInfo, change: &dyn Fn(&mut SessionInternal)| {
        change(&mut state);
        state.revision += 1;
        empty_log(&s);
        s.update_session(chat, &state, state.revision).unwrap();
        let (_, stored) = s.get_session("beds").unwrap().unwrap();
        let json = |state: &SessionInternal| serde_json::to_value(state).unwrap();
        assert_eq!(json(&stored), json(&state));
        log_pages(&s)
    };
    // The first one may still find room for those after it.
    save(&chat, &|_| ());
    for step in 0..12 {
        chat.steps += 1;
        chat.usage.input += 7;
        let pages = save(&chat, &|state| {
            state.pruned_until = 90 + step;
            state.environment = (step % 3 > 0).then(|| "It is a new day.".repeat(step as usize));
            state.flagged = vec!["x".into(); step as usize % 5];
        });
        assert!(pages <= 6, "step {step}: {pages} pages");
    }
    // Its place in the lists takes the pages of one index.
    chat.updated_at = 150;
    let pages = save(&chat, &|_| ());
    assert!(pages <= 9, "{pages} pages");
}

#[test]
fn lists_follow_every_save_also_those_of_an_older_tessera() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("lists.db");
    let s = Store::open(&path).unwrap();
    let mut state = SessionInternal::default();
    for (id, kind) in [("a", SessionKind::Chat), ("b", SessionKind::Chat), ("job", SessionKind::Job)] {
        let mut chat = info(id);
        (chat.kind, chat.updated_at) = (kind, 1);
        s.put_session(&chat, &state).unwrap();
    }
    let page = |s: &Store, archived| {
        let page = s.list_session_page(archived, 10, None, &[]).unwrap().sessions;
        page.into_iter().map(|i| i.id).collect::<Vec<_>>()
    };
    let lists = |s: &Store| {
        let all = s.list_chat_summaries(false).unwrap();
        all.into_iter().map(|i| i.id).collect::<Vec<_>>()
    };
    assert_eq!((page(&s, false), lists(&s)), (vec!["b".into(), "a".into()], vec!["b".into(), "a".into()]));
    let mut save = |s: &Store, chat: &SessionInfo| {
        state.revision += 1;
        s.update_session(chat, &state, state.revision).unwrap();
    };
    let mut a = info("a");
    a.updated_at = 5;
    save(&s, &a);
    assert_eq!(page(&s, false), ["a", "b"]);
    let mut job = info("job");
    (job.kind, job.pinned, job.updated_at) = (SessionKind::Job, true, 3);
    save(&s, &job);
    assert_eq!(page(&s, false), ["a", "b", "job"]);
    assert_eq!(lists(&s), ["a", "job", "b"]);
    a.archived = true;
    save(&s, &a);
    assert_eq!((page(&s, false), page(&s, true)), (vec!["b".into(), "job".into()], vec!["a".into()]));
    // 0.3.0 on this database: its own triggers and indexes next to these, and a save that knows of no summary.
    const OLD: &str = "
        CREATE TRIGGER IF NOT EXISTS sessions_summary_insert AFTER INSERT ON sessions BEGIN
          UPDATE sessions SET summary=json_remove(NEW.info,'$.task'),
            list_kind=coalesce(json_extract(NEW.info,'$.kind'),'chat') WHERE id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS sessions_summary_update AFTER UPDATE OF info ON sessions BEGIN
          UPDATE sessions SET summary=json_remove(NEW.info,'$.task'),
            list_kind=coalesce(json_extract(NEW.info,'$.kind'),'chat') WHERE id=NEW.id;
        END;
        CREATE INDEX IF NOT EXISTS sessions_pinned ON sessions(archived)
          WHERE json_extract(summary,'$.pinned')=1 AND list_kind != 'subagent';
        CREATE INDEX IF NOT EXISTS sessions_chat_summaries ON sessions(archived,updated_at DESC,id DESC)
          WHERE list_kind IN ('chat','channel') OR (list_kind='job' AND json_extract(summary,'$.pinned')=1);";
    s.conn.lock().execute_batch(OLD).unwrap();
    let old_save = |s: &Store, chat: &SessionInfo| {
        let info = serde_json::to_string(chat).unwrap();
        s.conn
            .lock()
            .execute(
                "INSERT INTO sessions(id, info, internal, updated_at, archived, parent_id) VALUES (?1, ?2, '', ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET info = ?2, updated_at = ?3, archived = ?4",
                params![chat.id, info, chat.updated_at as i64, chat.archived as i64, chat.parent_id],
            )
            .unwrap();
    };
    job.pinned = false;
    old_save(&s, &job);
    assert_eq!(page(&s, false), ["b"]);
    let mut new = info("new");
    (new.kind, new.pinned, new.updated_at) = (SessionKind::Job, true, 9);
    new.title = "By the older one".into();
    old_save(&s, &new);
    // This one saves next to them as well.
    a.archived = false;
    a.title = "Both".into();
    save(&s, &a);
    assert_eq!((page(&s, false), lists(&s)), (vec!["a".into(), "b".into(), "new".into()], vec!["new".into(), "a".into(), "b".into()]));
    drop(s);
    // Opened again by this one: theirs are gone, nothing is lost.
    let s = Store::open(&path).unwrap();
    let theirs = "SELECT count(*) FROM sqlite_schema WHERE name IN ('sessions_summary_insert', 'sessions_summary_update', 'sessions_pinned', 'sessions_chat_summaries')";
    let left: i64 = s.conn.lock().query_row(theirs, [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
    assert_eq!((page(&s, false), lists(&s)), (vec!["a".into(), "b".into(), "new".into()], vec!["new".into(), "a".into(), "b".into()]));
    let shown = s.list_chat_summaries(false).unwrap();
    assert_eq!((shown[0].title.as_str(), shown[1].title.as_str()), ("By the older one", "Both"));
    assert!(shown[0].pinned && !shown[1].pinned);
}

#[test]
fn a_database_of_an_older_tessera_keeps_its_pins() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("older.db");
    let s = Store::open(&path).unwrap();
    for (id, pinned) in [("a", true), ("b", false)] {
        let mut chat = info(id);
        chat.pinned = pinned;
        s.put_session(&chat, &SessionInternal::default()).unwrap();
    }
    // As it was before the column.
    s.conn
        .lock()
        .execute_batch(
            "DROP TRIGGER sessions_listed_insert; DROP TRIGGER sessions_listed_update;
             DROP INDEX sessions_pinned_now; ALTER TABLE sessions DROP COLUMN pinned;",
        )
        .unwrap();
    drop(s);
    let s = Store::open(&path).unwrap();
    // (The page of one, and what is pinned beside it.)
    let page = s.list_session_page(false, 1, None, &[]).unwrap().sessions;
    let page: Vec<_> = page.into_iter().map(|i| (i.id, i.pinned)).collect();
    assert_eq!(page, [("b".to_string(), false), ("a".to_string(), true)]);
}

#[test]
fn a_long_value_takes_the_length_of_the_one_before_it() {
    let json = |n: usize| "x".repeat(n);
    assert_eq!(fitted(json(1_000), 0).len(), 1_000, "a short one stays");
    let first = fitted(json(5_000), 0);
    assert_eq!((first.len(), first.trim_end().len()), (6_144, 5_000));
    for n in [5_000, 6_144, 4_000] {
        assert_eq!(fitted(json(n), 6_144).len(), 6_144, "{n}");
    }
    // More than there is room for, or far less.
    assert_eq!(fitted(json(6_145), 6_144).len(), 7_168);
    assert_eq!(fitted(json(30_000), 90_000).len(), 30_720);
}

/// Counts what is written from now on.
fn commits(s: &Store) -> impl Fn() -> usize + use<> {
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let commits = Arc::new(AtomicUsize::new(0));
    let count = commits.clone();
    let conn = s.conn.lock();
    conn.commit_hook(Some(move || {
        count.fetch_add(1, Relaxed);
        false
    }))
    .expect("a connection of its own");
    drop(conn);
    move || commits.load(Relaxed)
}

#[test]
fn new_messages_go_into_the_index_together() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("together.db")).unwrap();
    s.put_session(&info("beds"), &SessionInternal::default())
        .unwrap();
    let commits = commits(&s);
    for n in 0..40 {
        s.append("beds", said(&format!("Water the beds, day {n}")))
            .unwrap();
        // (Time enough to take in each on its own.)
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let written = commits();
    assert!(written <= 42, "{written} commits for 40 messages");
    // Whoever looks for them doesn't wait for that, and finds the last one too.
    let found = s.find_chats("day 39", 5).unwrap();
    assert_eq!((found.len(), found[0].seq), (1, 40));
    assert_eq!(s.search("beds", None, 100).unwrap().len(), 40);
}

#[test]
fn a_request_says_that_its_device_is_here_without_writing_each_time() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("seen.db");
    let s = Store::open(&path).unwrap();
    let (id, token) = s.add_device("tablet").unwrap();
    let commits = commits(&s);
    for _ in 0..50 {
        assert_eq!(s.login(&token).unwrap().unwrap().device, id);
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(commits(), 1);
    let shown = |s: &Store| s.devices(None).unwrap()[0].last_seen.unwrap();
    let kept = |s: &Store| -> u64 {
        let kept = "SELECT last_seen FROM devices";
        s.conn.lock().query_row(kept, [], |r| r.get(0)).unwrap()
    };
    let last = shown(&s);
    assert!(kept(&s) + 49 <= last && last <= now_ms(), "still exact");
    // A minute later, and when the server stops.
    s.seen.lock().get_mut(&id).unwrap().kept -= SEEN_KEPT;
    s.login(&token).unwrap();
    assert_eq!((commits(), kept(&s)), (2, shown(&s)));
    std::thread::sleep(std::time::Duration::from_millis(2));
    s.login(&token).unwrap();
    s.keep_all_seen().unwrap();
    s.keep_all_seen().unwrap();
    assert_eq!(commits(), 3);
    let last = shown(&s);
    drop(s);
    let s = Store::open(&path).unwrap();
    assert_eq!(shown(&s), last);
    // A device that was signed out is forgotten.
    s.login(&token).unwrap();
    assert!(s.revoke_device(&id).unwrap());
    assert!(s.login(&token).unwrap().is_none() && s.seen.lock().is_empty());
}

/// A write of it fails here, as on a full disk: that of the pins, or one behind
/// them. A power cut there leaves the same behind. Then 0.3.0 runs for a while,
/// which knows nothing of their column, and another chat is pinned with it.
#[test]
fn pins_survive_a_first_start_that_was_cut_off() {
    for fails in ["UPDATE", "UPDATE OF summary"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let store = Store::open(&path).unwrap();
        for (id, at) in [("was", 1), ("is", 2), ("newest", 3)] {
            let mut chat = info(id);
            chat.pinned = id == "was";
            chat.updated_at = at;
            store
                .put_session(&chat, &SessionInternal::default())
                .unwrap();
        }
        // As an older one left it.
        store
            .conn
            .lock()
            .execute_batch(&format!(
                "DROP TRIGGER sessions_listed_insert;
                 DROP TRIGGER sessions_listed_update;
                 DROP INDEX sessions_pinned_now;
                 ALTER TABLE sessions DROP COLUMN pinned;
                 UPDATE sessions SET summary = NULL WHERE id = 'newest';
                 CREATE TRIGGER fixture_full BEFORE {fails} ON sessions
                  BEGIN SELECT RAISE(ABORT, 'fixture disk is full'); END;"
            ))
            .unwrap();
        drop(store);
        assert!(Store::open(&path).is_err(), "or the test proves nothing");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(
                "DROP TRIGGER fixture_full;
                 UPDATE sessions SET info = json_set(info, '$.pinned', json(iif(id = 'is', 'true', 'false')));
                 UPDATE sessions SET summary = json_remove(info, '$.task'), list_kind = 'chat';",
            )
            .unwrap();
        let store = Store::open(&path).unwrap();
        // A page of one: the newest, and what is pinned comes along.
        let page = store.list_session_page(false, 1, None, &[]).unwrap();
        let ids: Vec<&str> = page.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["newest", "is"], "{fails}");
    }
}

/// A chat with nothing left to do.
fn at_rest(id: &str) -> (SessionInfo, SessionInternal) {
    let state = SessionInternal {
        titled: true,
        ..Default::default()
    };
    (info(id), state)
}

fn known(s: &Store, id: &str) -> Option<bool> {
    let conn = s.conn.lock();
    conn.query_row("SELECT awake FROM sessions WHERE id = ?1", [id], |r| {
        r.get(0)
    })
    .unwrap()
}

/// Counted in steps of the database: a start does the same with ten chats
/// and with five hundred.
#[test]
fn a_start_does_not_go_over_every_chat() {
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let steps = |chats: usize| {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("start.db");
        let s = Store::open(&path).unwrap();
        for n in 0..chats {
            let (chat, state) = at_rest(&format!("chat-{n}"));
            s.put_session(&chat, &state).unwrap();
        }
        let (mut busy, state) = at_rest("busy");
        busy.status = SessionStatus::Running;
        s.put_session(&busy, &state).unwrap();
        drop(s);
        let conn = rusqlite::Connection::open(&path).unwrap();
        let steps = Arc::new(AtomicUsize::new(0));
        let count = steps.clone();
        conn.progress_handler(
            1,
            Some(move || {
                count.fetch_add(1, Relaxed);
                false
            }),
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let chats = s.to_settle(&Default::default()).unwrap();
        assert_eq!((chats.now, chats.later.len()), (vec!["busy".into()], 0));
        steps.load(Relaxed)
    };
    let (few, many) = (steps(10), steps(500));
    assert!(
        many < few + 100,
        "{few} steps with 10 chats, {many} with 500"
    );
}

/// From a cold disk it is the ways between what is read that take the time.
#[test]
fn a_first_start_goes_through_the_chats_as_they_lie_in_the_file() {
    let s = Store::in_memory().unwrap();
    let conn = s.conn.lock();
    let how = |sql: &str| {
        let sql = format!("EXPLAIN QUERY PLAN {sql}");
        conn.query_row(&sql, [], |r| r.get::<_, String>("detail"))
            .unwrap()
    };
    assert_eq!(how(unsettled::UNKNOWN), "SCAN sessions");
    // Any other start asks the index for the few there are.
    let few = how(&unsettled::AWAKE.replace("?1", "1"));
    assert!(few.contains("COVERING INDEX sessions_awake"), "{few}");
}

/// An older version doesn't say whether a chat rests: what it wrote last is
/// looked at, and only that. It says so by leaving the summary to a trigger.
#[test]
fn what_an_older_tessera_wrote_is_looked_at_again() {
    let s = Store::in_memory().unwrap();
    for id in ["older", "ours"] {
        let (mut chat, mut state) = at_rest(id);
        s.put_session(&chat, &state).unwrap();
        assert_eq!(known(&s, id), Some(false));
        // A turn, and its end. (Nothing but the revision changes the last time.)
        for (status, awake) in [
            (SessionStatus::Running, true),
            (SessionStatus::Idle, false),
            (SessionStatus::Idle, false),
        ] {
            chat.status = status;
            state.revision += 1;
            s.update_session(&chat, &state, state.revision).unwrap();
            assert_eq!(known(&s, id), Some(awake));
        }
        s.put_session(&chat, &state).unwrap();
        assert_eq!(known(&s, id), Some(false));
    }
    let older = |sql: &str| s.conn.lock().execute(sql, []).unwrap();
    older("UPDATE sessions SET info = json_set(info, '$.title', 'Beds') WHERE id = 'older'");
    older(
        "INSERT INTO sessions(id, info, internal, updated_at)
         SELECT 'new', json_set(info, '$.id', 'new'), '', 9 FROM sessions WHERE id = 'ours'",
    );
    assert_eq!((known(&s, "older"), known(&s, "ours")), (None, Some(false)));
    let chats = s.to_settle(&Default::default()).unwrap();
    assert_eq!(chats.now, ["new", "older"]);
    // Written before it is settled, it still has to be.
    let (chat, state) = at_rest("older");
    s.put_session(&chat, &state).unwrap();
    assert_eq!(known(&s, "older"), None);
    let settled = |id: &str, known, awake| Settled {
        id: id.into(),
        known,
        awake,
        info: None,
        state: None,
    };
    s.put_settled(&[settled("older", None, false), settled("ours", None, true)])
        .unwrap();
    // (Of the other one somebody else had said something meanwhile.)
    assert_eq!(
        (known(&s, "older"), known(&s, "ours")),
        (Some(false), Some(false))
    );
}

/// A long-used server has them in thousands of chats, and nobody waits for the
/// chats' connection meanwhile.
#[test]
fn the_folders_of_claude_code_are_told_once_beside_the_chats() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("folders.db")).unwrap();
    for n in 0..200 {
        let (mut chat, mut state) = at_rest(&format!("chat-{n:04}"));
        chat.cwd = format!("/beds/{}", n % 3);
        if n < 150 {
            state.claude_code = Some(Default::default());
        } else {
            chat.cwd = "/somewhere else".into();
        }
        s.put_session(&chat, &state).unwrap();
    }
    let s = Arc::new(s);
    let (tell, told) = std::sync::mpsc::sync_channel(0);
    let beside = s.clone();
    std::thread::spawn(move || beside.claude_code_folders(|folder| Ok(tell.send(folder.into())?)));
    let wait = std::time::Duration::from_secs(30);
    let mut told_of: Vec<String> = vec![told.recv_timeout(wait).unwrap()];
    // From here on a chat is at work in the database.
    let chats = s.conn.lock();
    while let Ok(folder) = told.recv_timeout(wait) {
        told_of.push(folder);
    }
    // (Through, and not held up.)
    let through = told.try_recv();
    assert_eq!(through, Err(std::sync::mpsc::TryRecvError::Disconnected));
    drop(chats);
    assert_eq!(told_of, ["/beds/2", "/beds/1", "/beds/0"]);
}

/// The person's own chats come first, and the ones used last before all others.
#[test]
fn the_chats_used_last_are_settled_before_the_server_opens() {
    let s = Store::in_memory().unwrap();
    let all = unsettled::USED_LAST + 40;
    for n in 0..all {
        let (mut chat, state) = at_rest(&format!("chat-{n:04}"));
        chat.updated_at = n as u64;
        if n % 4 > 0 {
            chat.kind = SessionKind::Job;
        }
        match n {
            1 => chat.status = SessionStatus::AwaitingApproval,
            2 => chat.kind = SessionKind::Channel,
            _ => (),
        }
        s.put_session(&chat, &state).unwrap();
    }
    s.put_queued("chat-0003", r#"{"now":[],"steer":[],"followups":[],"delivering":[]}"#)
        .unwrap();
    s.put_queued("chat-0005", r#"{"now":[1],"steer":[],"followups":[],"delivering":[]}"#)
        .unwrap();
    let older = "UPDATE sessions SET info = info";
    assert_eq!(s.conn.lock().execute(older, []).unwrap(), all);
    let planned = ["chat-0006".to_string()].into();
    let chats = s.to_settle(&planned).unwrap();
    let id = |n: usize| format!("chat-{n:04}");
    let early: Vec<_> = [1, 2, 5, 6].into_iter().map(id).collect();
    assert_eq!(chats.now[..4], early);
    assert_eq!(chats.now.len(), 4 + unsettled::USED_LAST);
    assert_eq!(chats.now.last(), Some(&id(all - 1)));
    assert_eq!(chats.queued, [id(5)].into());
    assert_eq!(chats.later.len(), 36);
    assert_eq!(chats.later[..2], [id(36), id(32)]);
    assert_eq!(chats.later.last(), Some(&id(3)));
}

/// An older Tessera knows of no column for the chat a helper works for. The
/// first start of this one is cut off in the middle, as by a full disk.
#[test]
fn a_helper_of_an_older_tessera_is_found_by_its_chat() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("helpers.db");
    let older = |s: &Store, id: &str| {
        let mut helper = info(id);
        (helper.kind, helper.parent_id) = (SessionKind::Subagent, Some("lead".into()));
        let helper = serde_json::to_string(&helper).unwrap();
        s.conn
            .lock()
            .execute(
                "INSERT INTO sessions(id, info, internal, updated_at) VALUES (?1, ?2, '', 1)",
                params![id, helper],
            )
            .unwrap();
    };
    let helpers = |s: &Store| {
        let mut all = s.children_of("lead").unwrap();
        all.sort_by(|a, b| a.id.cmp(&b.id));
        all.into_iter().map(|i| i.id).collect::<Vec<_>>()
    };
    let s = Store::open(&path).unwrap();
    s.put_session(&info("lead"), &SessionInternal::default())
        .unwrap();
    s.conn
        .lock()
        .execute_batch("DROP TRIGGER sessions_parent_insert")
        .unwrap();
    older(&s, "before");
    s.conn
        .lock()
        .execute_batch(
            "CREATE TRIGGER fixture_full BEFORE UPDATE ON sessions
              BEGIN SELECT RAISE(ABORT, 'fixture disk is full'); END;",
        )
        .unwrap();
    drop(s);
    assert!(Store::open(&path).is_err(), "or the test proves nothing");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("DROP TRIGGER fixture_full")
        .unwrap();
    let s = Store::open(&path).unwrap();
    assert_eq!(helpers(&s), ["before"]);
    // And run on it once more afterwards.
    older(&s, "since");
    assert_eq!(helpers(&s), ["before", "since"]);
    drop(s);
    assert_eq!(helpers(&Store::open(&path).unwrap()), ["before", "since"]);
}

/// An older Tessera ran on this database and left its triggers. While this one
/// starts again, somebody else writes for a moment: it waits for them.
#[test]
fn a_start_after_an_older_tessera_waits_for_whoever_writes() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::mpsc::channel;
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("start.db");
    drop(Store::open(&path).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER sessions_summary_insert AFTER INSERT ON sessions
          WHEN NEW.summary IS NULL BEGIN SELECT 1; END;",
    )
    .unwrap();
    let (begins, begin) = channel();
    let (begun, has_begun) = channel();
    let other = std::thread::spawn(move || {
        if begin.recv_timeout(Duration::from_secs(60)).is_err() {
            return false;
        }
        let other = rusqlite::Connection::open(&path).unwrap();
        other.busy_timeout(Duration::ZERO).unwrap();
        // (It can't where the start writes already. Then nobody waits.)
        let writes = other
            .execute_batch(
                "BEGIN IMMEDIATE; UPDATE meta SET value = value WHERE key = 'schema_version';",
            )
            .is_ok();
        begun.send(()).unwrap();
        if writes {
            std::thread::sleep(Duration::from_millis(300));
            other.execute_batch("COMMIT").unwrap();
        }
        true
    });
    // SQLite asks for leave while it compiles a statement: there the start stands
    // still until the other one has begun.
    let mut begins = Some(begins);
    let hold = move |asked: AuthContext<'_>| {
        if let AuthAction::DropTrigger { trigger_name, .. } = asked.action
            && trigger_name == "sessions_summary_insert"
            && let Some(begins) = begins.take()
        {
            begins.send(()).unwrap();
            let _ = has_begun.recv_timeout(Duration::from_secs(60));
        }
        Authorization::Allow
    };
    conn.authorizer(Some(hold)).unwrap();
    let started = Store::init(conn).map(drop);
    assert!(other.join().unwrap(), "or the test proves nothing");
    started.expect("it waits");
}

/// A chat at work asks the same of the database with every step.
#[test]
fn a_second_step_compiles_nothing() {
    use std::sync::atomic::Ordering::Relaxed;
    let s = Store::in_memory().unwrap();
    s.put_session(&info("steps"), &SessionInternal::default())
        .unwrap();
    let step = |n: u64| {
        let call = format!("call-{n}");
        s.append("steps", said("the next step")).unwrap();
        s.tools_waiting("steps", &[(&call, "edit", true)], false)
            .unwrap();
        s.tool_started("steps", &call, "edit").unwrap();
        s.tool_seen("steps", &call, "edit").unwrap();
        s.record_file_snapshot("steps", n, "/notes.md", Some(b"before"), None)
            .unwrap();
        for (id, _) in s.open_snapshots("steps", n).unwrap() {
            s.seal_snapshot_hash(id, "after").unwrap();
        }
        s.tool_finished("steps", &call).unwrap();
        s.tool_duration("steps", &call).unwrap().unwrap();
        s.append("steps", said("its result")).unwrap();
    };
    let compiled = s.count_compiled();
    step(1);
    let first = compiled.load(Relaxed);
    assert!(first > 7, "{first}");
    step(2);
    assert_eq!(compiled.load(Relaxed), first);
}
