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
