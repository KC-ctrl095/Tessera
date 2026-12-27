#[test]
fn history_pages_reconstruct_ordered_history_across_appends_and_rewinds() {
    for private in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        let mut session = info("pages");
        session.private = private;
        s.put_session(&session, &SessionInternal::default())
            .unwrap();
        for n in 0..513 {
            s.append("pages", said(&format!("entry-{n}"))).unwrap();
        }
        let first = s.entries_page("pages", None, 120).unwrap();
        assert_eq!(
            first.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
            (394..=513).collect::<Vec<_>>()
        );
        s.append("pages", said("new while paging")).unwrap();
        let mut all = first.entries;
        let mut before = first.before;
        while before.is_some() {
            let page = s.entries_page("pages", before, 120).unwrap();
            assert_eq!(page.revision, 0);
            before = page.before;
            all.splice(..0, page.entries);
        }
        assert_eq!(
            all.iter().map(|e| e.seq).collect::<Vec<_>>(),
            (1..=513).collect::<Vec<_>>()
        );
        assert_eq!(
            texts(&all),
            (0..513).map(|n| format!("entry-{n}")).collect::<Vec<_>>()
        );
        assert!(
            s.entries_page("pages", Some(0), 120)
                .unwrap()
                .entries
                .is_empty()
        );
        s.truncate_entries("pages", 12).unwrap();
        s.append("pages", said("replacement")).unwrap();
        let page = s.entries_page("pages", Some(394), 120).unwrap();
        assert_eq!(page.revision, 1);
        assert!(page.before.is_none());
        assert_eq!(page.entries.len(), 13);
        assert_eq!(texts(&page.entries).last().unwrap(), "replacement");
    }
}

#[test]
fn history_pages_bound_bytes_but_always_advance_past_one_large_entry() {
    for private in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        let mut session = info("large-pages");
        session.private = private;
        s.put_session(&session, &SessionInternal::default())
            .unwrap();
        s.append("large-pages", said("first")).unwrap();
        s.append("large-pages", said(&"x".repeat(600_000))).unwrap();
        s.append("large-pages", said("last")).unwrap();
        let last = s.entries_page("large-pages", None, 120).unwrap();
        assert_eq!(texts(&last.entries), ["last"]);
        assert_eq!(last.before, Some(3));
        let large = s.entries_page("large-pages", last.before, 120).unwrap();
        assert_eq!(large.entries.len(), 1);
        assert_eq!(large.before, Some(2));
        assert_eq!(
            texts(
                &s.entries_page("large-pages", large.before, 120)
                    .unwrap()
                    .entries
            ),
            ["first"]
        );
    }
}

#[test]
fn a_page_leaves_the_message_unread_that_no_longer_fits() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    for text in ["first", "large", "last"] {
        s.append("a", said(text)).unwrap();
    }
    // Whoever reads this one finds no text.
    let large = "UPDATE entries SET body = zeroblob(600000) WHERE seq = 2";
    assert_eq!(s.conn.lock().execute(large, []).unwrap(), 1);
    assert!(s.entries_page("a", Some(3), 120).is_err());
    let page = s.entries_page("a", None, 120).unwrap();
    assert_eq!(texts(&page.entries), ["last"]);
    assert_eq!(page.before, Some(3));
}

fn checkpoint(first_kept_seq: u64) -> EntryBody {
    EntryBody::Compaction {
        external: false,
        summary: "Checkpoint fixture".into(),
        first_kept_seq,
        tokens_before: 500,
        tokens_after: 50,
    }
}

#[test]
fn context_history_cache_preserves_views_and_follows_every_history_edit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let s = Store::open(&path).unwrap();
    s.put_session(&info("context"), &SessionInternal::default())
        .unwrap();
    for n in 0..30 {
        s.append("context", said(&format!("entry-{n}"))).unwrap();
    }
    s.append("context", checkpoint(21)).unwrap();
    let context = s.context_history("context").unwrap();
    assert_eq!(context.first().unwrap().seq, 21);
    assert_eq!(context.last().unwrap().seq, 31);
    if history_cache_budget() > 0 {
        assert!(std::sync::Arc::ptr_eq(
            &context,
            &s.context_history("context").unwrap()
        ));
    }
    let full = s.entries("context", 0).unwrap();
    let view = |entries: &[Entry]| {
        format!(
            "{:?}",
            crate::context::build_view(entries, &SessionInternal::default(), None).messages
        )
    };
    assert_eq!(view(&context), view(&full));
    assert_eq!(
        full.len(),
        31,
        "display reads never mistake a context tail for complete history"
    );
    s.append("context", said("appended")).unwrap();
    assert_eq!(
        texts(&s.context_history("context").unwrap())
            .last()
            .unwrap(),
        "appended"
    );
    s.append("context", checkpoint(29)).unwrap();
    // A full history may already be cached; either form must produce the same context.
    assert_eq!(
        view(&s.context_history("context").unwrap()),
        view(&s.entries("context", 0).unwrap())
    );
    s.replace_entry(
        "context",
        &Entry {
            client_id: None,
            seq: 29,
            ts: 1,
            body: said("rewritten"),
        },
    )
    .unwrap();
    assert_eq!(
        texts(&s.context_history("context").unwrap())[0],
        "rewritten"
    );
    s.truncate_entries("context", 10).unwrap();
    assert_eq!(
        s.context_history("context").unwrap().len(),
        10,
        "rewinding past checkpoints restores the original region"
    );
    let other = Store::open(&path).unwrap();
    other.append("context", checkpoint(5)).unwrap();
    assert_eq!(
        s.context_history("context").unwrap().first().unwrap().seq,
        5
    );
    assert_eq!(
        Store::open(&path)
            .unwrap()
            .context_history("context")
            .unwrap()
            .first()
            .unwrap()
            .seq,
        5,
        "restart rebuilds the cache from SQLite"
    );
    // Moving the kept boundary backward must still include earlier entries.
    s.append("context", checkpoint(2)).unwrap();
    assert_eq!(
        s.context_history("context").unwrap().first().unwrap().seq,
        2
    );
    s.delete_session("context").unwrap();
    assert!(s.context_history("context").unwrap().is_empty());
}

#[test]
fn private_context_history_preserves_the_same_checkpoint_view() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("private-context.db")).unwrap();
    let mut session = info("private-context");
    session.private = true;
    s.put_session(&session, &SessionInternal::default())
        .unwrap();
    for n in 0..30 {
        s.append("private-context", said(&format!("entry-{n}")))
            .unwrap();
    }
    s.append("private-context", checkpoint(21)).unwrap();
    let context = s.context_history("private-context").unwrap();
    assert_eq!(context.first().unwrap().seq, 21);
    assert_eq!(context.last().unwrap().seq, 31);
    let full = s.entries("private-context", 0).unwrap();
    let view = |entries: &[Entry]| {
        format!(
            "{:?}",
            crate::context::build_view(entries, &SessionInternal::default(), None).messages
        )
    };
    assert_eq!(view(&context), view(&full));
    assert_eq!(full.len(), 31);
}

#[test]
fn context_tail_fits_the_cache_even_when_the_full_history_does_not() {
    if history_cache_budget() == 0 {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("huge-context"), &SessionInternal::default())
        .unwrap();
    let text = "x".repeat(history_cache_budget() / 2 + 1);
    for _ in 0..3 {
        s.append("huge-context", said(&text)).unwrap();
    }
    s.append("huge-context", checkpoint(4)).unwrap();
    let first = s.context_history("huge-context").unwrap();
    assert_eq!(first.len(), 1);
    let all = s.history("huge-context").unwrap();
    assert_eq!(all.len(), 4);
    assert!(
        std::sync::Arc::ptr_eq(&first, &s.context_history("huge-context").unwrap()),
        "an uncachable recall must not evict the compacted model region"
    );
    assert!(s.history_cache_stats().1 < history_cache_budget());
}

#[test]
fn external_compaction_notices_never_cut_native_model_history() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("external-context.db")).unwrap();
    s.put_session(&info("external-context"), &SessionInternal::default())
        .unwrap();
    for n in 0..30 {
        s.append("external-context", said(&format!("entry-{n}")))
            .unwrap();
    }
    let external = || EntryBody::Compaction {
        external: true,
        summary: "External notice".into(),
        first_kept_seq: 30,
        tokens_before: 500,
        tokens_after: 50,
    };
    s.append("external-context", external()).unwrap();
    assert_eq!(s.context_history("external-context").unwrap().len(), 31);
    s.append("external-context", checkpoint(21)).unwrap();
    s.append("external-context", external()).unwrap();
    s.histories.lock().forget("external-context");
    let context = s.context_history("external-context").unwrap();
    let full = s.entries("external-context", 0).unwrap();
    assert_eq!(context.first().unwrap().seq, 21);
    let view = |entries: &[Entry]| {
        format!(
            "{:?}",
            crate::context::build_view(entries, &SessionInternal::default(), None).messages
        )
    };
    assert_eq!(view(&context), view(&full));
}

#[test]
fn the_result_of_a_call_is_found_without_reading_the_chat() {
    use std::sync::atomic::Ordering::Relaxed;
    let step = |s: &Store, chat: &str, call: &str, result: Option<&str>| {
        let model = "p/m".parse().unwrap();
        let content = vec![AssistantPart::ToolCall {
            id: call.into(),
            name: "bash".into(),
            arguments: serde_json::json!({"command": "true"}),
        }];
        let body = EntryBody::Assistant {
            content,
            model,
            usage: Usage::default(),
            stop: StopReason::ToolUse,
            error: None,
            author: None,
        };
        s.append(chat, body).unwrap();
        result.map(|text| {
            let body = EntryBody::ToolResult {
                call_id: call.into(),
                tool: "bash".into(),
                content: vec![ContentPart::text(text)],
                is_error: false,
                artifact: None,
                details: None,
            };
            s.append(chat, body).unwrap()
        })
    };
    // From the list in memory, from one that begins with a checkpoint, without
    // any, and in a private chat.
    let room = 1 << 20;
    for (private, room, folded) in [
        (false, room, false),
        (false, room, true),
        (false, 0, false),
        (true, 0, false),
    ] {
        let _room = Room::of(room);
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        let mut session = info("a");
        session.private = private;
        s.put_session(&session, &SessionInternal::default())
            .unwrap();
        for n in 0..200 {
            step(&s, "a", &format!("old-{n}"), Some("done"));
        }
        let first = step(&s, "a", "odd \"id\"\n", Some("the first one"));
        let begun = step(&s, "a", "call-1", Some("goes on"));
        // Others that only speak of it, before and after.
        s.append("a", said("what does \"call-1\" do?")).unwrap();
        let other = step(&s, "a", "call-10", Some("it prints \"call-1\"")).unwrap();
        step(&s, "a", "on-its-way", None);
        if folded {
            s.append("a", checkpoint(other.seq)).unwrap();
        }
        s.context_history("a").unwrap();
        let read = s.request_reads.messages.load(Relaxed);
        // Nothing is read for it that is in memory, and never another result:
        // whoever does stumbles over this.
        let seq = |e: &Option<Entry>| e.as_ref().unwrap().seq as i64;
        let spoilt = "UPDATE entries SET body = '\"call-1\" \"nobody''s\"'
                      WHERE ?1 OR kind = 'tool_result' AND seq NOT IN (?2, ?3)";
        s.conn
            .lock()
            .execute(
                spoilt,
                params![room > 0 && !folded, seq(&first), seq(&begun)],
            )
            .unwrap();
        assert_eq!(s.result_of("a", "call-1").unwrap(), Some(begun));
        assert_eq!(s.result_of("a", "odd \"id\"\n").unwrap(), Some(first));
        assert_eq!(s.result_of("a", "on-its-way").unwrap(), Some(None));
        assert_eq!(s.result_of("a", "nobody's").unwrap(), None);
        assert_eq!(s.request_reads.messages.load(Relaxed), read);
    }
}

/// More chats work than their histories have room for: each is read once, not
/// again for every step of each. Afterwards they take no more than the room.
#[test]
fn chats_at_work_do_not_throw_each_others_history_out() {
    use std::sync::atomic::Ordering::Relaxed;
    let _room = Room::and_at_work(10_000, 40_000);
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    let chats = ["a", "b", "c", "long", "read"];
    for id in chats {
        s.put_session(&info(id), &SessionInternal::default())
            .unwrap();
        let words = if id == "long" { 12_000 } else { 4_000 };
        s.append(id, said(&"x".repeat(words))).unwrap();
    }
    let loads = || s.request_reads.history_loads.load(Relaxed);
    let work = &chats[..4];
    for step in 0..5 {
        for id in work {
            // The last of them alone is more than there is room for.
            assert_eq!(s.context_history(id).unwrap().len(), step + 1);
            s.append(id, said("a step")).unwrap();
        }
        // Somebody looks at another chat meanwhile.
        assert_eq!(s.history("read").unwrap().len(), 1);
    }
    assert_eq!(loads(), 4, "each of them once");
    assert!(s.history_cache_stats().1 > 20_000);

    // One of them waits for its answer, however long; the others are over,
    // although a device still looks at them.
    let asked = s.context_history("a").unwrap();
    Store::later(2 * AT_WORK);
    for id in ["b", "c", "long"] {
        assert_eq!(s.history(id).unwrap().len(), 6);
    }
    assert!(s.tidy_histories());
    let kept = |id: &str| s.histories.lock().map.contains_key(id);
    assert!(kept("a") && !kept("long"));
    assert!(s.history_cache_stats().1 <= 10_000);
    s.append("b", said("on it goes")).unwrap();
    assert_eq!(s.context_history("b").unwrap().len(), 7);
    s.context_history("a").unwrap();
    assert!(loads() <= 5);

    // And when nobody has read them for long, nothing of them stays: only
    // what a request holds is there anyway.
    Store::later(KEPT);
    assert!(s.tidy_histories() && kept("a"));
    drop(asked);
    assert!(s.tidy_histories() && !s.tidy_histories());
    assert_eq!(s.history_cache_stats(), (0, 0));
}

/// No model is sent any more what stands before a checkpoint: it isn't kept
/// for the chat's next steps, nor copied while it is written.
#[test]
fn a_checkpoint_lets_go_of_what_stands_before_it() {
    let _room = Room::and_at_work(50_000, 50_000);
    let s = Store::in_memory().unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    for _ in 0..4 {
        s.append("a", said(&"x".repeat(4_000))).unwrap();
    }
    // (The one that writes it still has the whole in its hands.)
    let whole = s.context_history("a").unwrap();
    assert!(s.history_cache_stats().1 > 16_000);
    s.append("a", checkpoint(4)).unwrap();
    assert_eq!(s.history_cache_stats(), (0, 0));
    assert_eq!(whole.len(), 4);
    let after = s.context_history("a").unwrap();
    assert_eq!((after[0].seq, after.len()), (4, 2));
    assert!((4_000..6_000).contains(&s.history_cache_stats().1));
    assert_eq!(s.history("a").unwrap().len(), 5);
}

fn replied(calls: &[&str]) -> EntryBody {
    let call = |id: &&str| tessera_proto::AssistantPart::ToolCall {
        id: id.to_string(),
        name: "read".into(),
        arguments: serde_json::json!({ "path": "notes.md" }),
    };
    EntryBody::Assistant {
        content: calls.iter().map(call).collect(),
        model: info("a").model,
        usage: Default::default(),
        stop: tessera_proto::StopReason::ToolUse,
        error: None,
        author: None,
    }
}

fn resulted(call: &str, report: &str) -> EntryBody {
    EntryBody::ToolResult {
        call_id: call.into(),
        tool: "agents".into(),
        content: vec![ContentPart::text("What it says")],
        is_error: false,
        details: Some(serde_json::json!({ "report_attempt": report })),
        artifact: None,
    }
}

/// What a turn and a helper's report want to know of a long chat is found
/// without reading the whole of it.
#[test]
fn facts_of_a_long_chat_are_read_without_the_whole_of_it() {
    use std::sync::atomic::Ordering::Relaxed;
    for private in [false, true] {
        let s = Store::in_memory().unwrap();
        let mut chat = info("a");
        chat.private = private;
        s.put_session(&chat, &SessionInternal::default()).unwrap();
        s.append("a", replied(&["one", "two"])).unwrap();
        s.append("a", resulted("one", "early")).unwrap();
        s.append("a", said("tool_call three")).unwrap();
        s.append("a", replied(&["four"])).unwrap();
        s.append("a", resulted("four", "late")).unwrap();
        s.append("a", checkpoint(5)).unwrap();
        s.context_history("a").unwrap();

        let read = s.request_reads.messages.load(Relaxed);
        let ids = || {
            let mut ids: Vec<_> = s.call_ids("a").unwrap().into_iter().collect();
            ids.sort_unstable();
            ids
        };
        assert_eq!(ids(), ["four", "one", "two"]);
        let of = |report: &str, since: u64| {
            let its = |body: &EntryBody| matches!(body, EntryBody::ToolResult { details: Some(d), .. } if d["report_attempt"] == report);
            let found = s.late_result("a", since, report, its).unwrap();
            found.map(|e| e.seq)
        };
        assert_eq!((of("late", 0), of("early", 0)), (Some(5), Some(2)));
        assert_eq!((of("never", 0), of("late", u64::MAX)), (None, None));
        assert_eq!(s.request_reads.messages.load(Relaxed), read);

        let count = |all: &mut (usize, usize), e: Result<&Entry>| {
            if e.is_ok() { all.0 += 1 } else { all.1 += 1 };
            Ok(())
        };
        let messages = |before| s.gather("a", ["user", "assistant"], before, count).unwrap();
        assert_eq!((messages(u64::MAX), messages(4)), ((3, 0), (2, 0)));

        // The same from the whole of it, where that is there already.
        assert_eq!(s.history("a").unwrap().len(), 6);
        assert_eq!(ids(), ["four", "one", "two"]);
        assert_eq!((messages(u64::MAX), messages(4)), ((3, 0), (2, 0)));
        if !private {
            let damage = "UPDATE entries SET body = 'unreadable' WHERE seq = 4";
            s.conn.lock().execute(damage, []).unwrap();
            s.histories.lock().forget("a");
            assert_eq!(messages(u64::MAX), (2, 1));
            assert!(s.call_ids("a").is_err());
        }
    }
}

/// A long chat is gone through a slice at a time, so that nobody waits for all
/// of it, and a damaged message doesn't end that.
#[test]
fn a_long_chat_is_gone_through_in_slices() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    s.put_session(&info("a"), &SessionInternal::default())
        .unwrap();
    for _ in 0..7 {
        s.append("a", said(&"x".repeat(400_000))).unwrap();
        s.append("a", resulted("one", "early")).unwrap();
    }
    let seen = |before| {
        let add = |all: &mut Vec<Option<u64>>, e: Result<&Entry>| {
            all.push(e.ok().map(|e| e.seq));
            Ok(())
        };
        s.gather("a", ["user", "assistant"], before, add).unwrap()
    };
    let all = [1, 3, 5, 7, 9, 11, 13].map(Some);
    assert_eq!((seen(u64::MAX), seen(6)), (all.to_vec(), all[..3].to_vec()));
    for (seq, body) in [(5, "CAST(X'FF' AS TEXT)"), (9, "'unreadable'")] {
        let damage = format!("UPDATE entries SET body = {body} WHERE seq = {seq}");
        s.conn.lock().execute(&damage, []).unwrap();
    }
    let left = [1, 3, 0, 7, 0, 11, 13].map(|seq| Some(seq).filter(|seq| *seq > 0));
    assert_eq!(seen(u64::MAX), left);
}

/// The room for chats at work has an end too: the one asked longest ago goes.
#[test]
fn the_histories_of_chats_at_work_have_a_limit() {
    let _room = Room::and_at_work(10_000, 20_000);
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("history.db")).unwrap();
    for id in ["a", "b", "c", "huge"] {
        s.put_session(&info(id), &SessionInternal::default())
            .unwrap();
        s.append(id, said(&"x".repeat(9_000))).unwrap();
        s.context_history(id).unwrap();
    }
    let kept = |id: &str| s.histories.lock().map.contains_key(id);
    assert!(!kept("a") && !kept("b") && kept("c") && kept("huge"));
    // One alone that outgrows it isn't kept, and what it says is still right.
    s.append("huge", said(&"y".repeat(12_000))).unwrap();
    assert!(!kept("huge"));
    assert_eq!(s.context_history("huge").unwrap().len(), 2);
    assert!(!kept("huge") && kept("c"));
    // A history read only to be shown has the smaller room, as before.
    s.put_session(&info("shown"), &SessionInternal::default())
        .unwrap();
    s.append("shown", said(&"x".repeat(11_000))).unwrap();
    assert_eq!(s.history("shown").unwrap().len(), 1);
    assert!(!kept("shown"));
}
