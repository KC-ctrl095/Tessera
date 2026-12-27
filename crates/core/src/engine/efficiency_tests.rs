//! No model calls: stale-date repair, cached-prefix stability and persistence.
use super::*;

#[tokio::test]
async fn a_provider_key_stays_on_the_address_it_was_saved_for() {
    let (engine, _home, _) = test_support::engine().await;
    let me = &engine.0;
    let mut events = engine.subscribe();
    let spec = |base_url: &str, key: Option<&str>| ProviderSpec {
        id: "fixture".into(),
        name: "Fixture".into(),
        kind: ProviderKind::OpenaiChat,
        base_url: base_url.into(),
        api_key: key.map(str::to_owned),
        discover: false,
        models: vec![],
    };
    me.save_provider(spec("http://localhost/v1", Some("first-fixture-key")))
        .await
        .unwrap();
    me.save_provider(spec("http://LOCALHOST:80/v2", None))
        .await
        .unwrap();
    assert!(me.auth.get("fixture").is_some());
    assert!(
        std::iter::from_fn(|| events.try_recv().ok()).all(|e| !matches!(e, Event::Notice { .. }))
    );
    me.save_provider(spec("http://127.0.0.1/v2", None))
        .await
        .unwrap();
    me.save_provider(spec("https://127.0.0.1/v2", None))
        .await
        .unwrap();
    assert!(me.auth.get("fixture").is_none());
    let messages: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|e| match e {
            Event::Notice {
                session_id: None,
                message,
                ..
            } => Some(message),
            _ => None,
        })
        .collect();
    assert_eq!(messages.len(), 1);
    assert!(messages[0].contains("was removed because its address changed"));
    me.save_provider(spec(
        "https://127.0.0.1:8443/v2",
        Some("second-fixture-key"),
    ))
    .await
    .unwrap();
    assert!(
        matches!(me.auth.get("fixture"), Some(Credential::ApiKey { key }) if key == "second-fixture-key")
    );
}

#[tokio::test]
async fn project_memory_and_profile_values_are_hidden_even_after_freezing_the_prompt() {
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let project = tempfile::tempdir().unwrap();
    std::fs::create_dir(project.path().join(".git")).unwrap();
    let in_branch = "branch-fixture-value";
    let head = format!("ref: refs/heads/{in_branch}\n");
    std::fs::write(project.path().join(".git/HEAD"), head).unwrap();
    let in_file = "project-fixture-value";
    let in_memory = "memory-fixture-first\nsecond-line-of-value";
    let saved_later = "profile-fixture-value";
    std::fs::write(
        project.path().join("CLAUDE.md"),
        format!("Project sample: {in_file}"),
    )
    .unwrap();
    me.memory
        .set(
            tessera_proto::MemoryTarget::Memory,
            &format!("Memory sample: {in_memory}"),
        )
        .unwrap();
    me.memory
        .set(
            tessera_proto::MemoryTarget::User,
            &format!("Profile sample: {saved_later}"),
        )
        .unwrap();
    me.auth.set_secret("PROJECT_SAMPLE", in_file).unwrap();
    me.auth.set_secret("MEMORY_SAMPLE", in_memory).unwrap();
    let mut st = rt.st.lock();
    st.info.cwd = project.path().display().to_string();
    let first = me.system_prompt(&mut st);
    assert!(first.contains("Project sample: [REDACTED]"));
    assert!(first.contains("Memory sample: [REDACTED]"));
    assert!(!first.contains("second-line-of-value"));
    assert!(first.contains(saved_later));
    me.auth.set_secret("PROFILE_SAMPLE", saved_later).unwrap();
    let expected = first.replace(saved_later, "[REDACTED]");
    assert!(me.frozen_title_prompt(&st).is_some_and(|p| p == expected));
    assert!(me.system_prompt(&mut st) == expected);
    me.auth
        .set_secret("UNRELATED_SAMPLE", "not-written-in-the-prompt")
        .unwrap();
    assert!(me.system_prompt(&mut st) == expected);
    drop(st);

    // An entry that came since is told in a note. Its value is saved while the
    // request with it waits to go out, and before the next one is made.
    let ask = |text: &str| {
        let content = vec![ContentPart::text(text)];
        let author = None;
        me.append(&rt, EntryBody::User { content, author }).unwrap();
        me.prepare_request(&rt).unwrap().request
    };
    let said = |r: &LlmRequest| format!("{:?}", r.messages);
    me.invalidate_prompts();
    let before = ask("Look at the widget");
    let in_note = "note-fixture-value";
    let more = format!("Profile sample: {saved_later}\n§\nNote sample: {in_note}");
    let target = tessera_proto::MemoryTarget::User;
    me.memory.set(target, &more).unwrap();
    me.invalidate_profile_prompts();
    let waits = ask("And its corners?");
    assert!(waits.system == before.system && said(&waits).contains(in_note));
    me.auth.set_secret("NOTE_SAMPLE", in_note).unwrap();
    let next = ask("Go on");
    for sent in [&*me.providers.redact_request(&waits), &next] {
        assert!(sent.system == before.system);
        assert!(said(sent).contains("Note sample: [REDACTED]"));
        assert!(!said(sent).contains(in_note));
    }
    // The prompt a chat keeps is gone over like a new one, its branch too.
    assert!(next.system.contains(in_branch));
    let key = in_branch.into();
    let key = crate::auth::Credential::ApiKey { key };
    me.auth.set("another", key).unwrap();
    me.invalidate_prompts();
    let last = ask("And now?");
    assert!(last.system.contains(", branch [REDACTED]\n"));
    assert!(!format!("{}{}", last.system, said(&last)).contains(in_branch));
}

#[tokio::test]
async fn environment_updates_are_append_only_and_survive_reload() {
    let (engine, dir, rt) = test_support::engine().await;
    let inner = &engine.0;
    inner
        .append(
            &rt,
            EntryBody::User {
                content: vec![ContentPart::text("inspect the widget")],
                author: None,
            },
        )
        .unwrap();
    let first = inner.prepare_request(&rt).unwrap().request;
    assert!(first.system.ends_with(&crate::prompt::current_environment(
        &rt.st.lock().info.model
    )));
    // A long-lived session crossing midnight. No clock/global environment mutation.
    rt.st.lock().internal.environment = Some("- Date: 2000-01-01\n- Model: fixture/model\n".into());
    let next = inner.prepare_request(&rt).unwrap().request;
    assert_eq!(first.system.as_bytes(), next.system.as_bytes());
    assert_eq!(
        serde_json::to_vec(&first.tools).unwrap(),
        serde_json::to_vec(&next.tools).unwrap()
    );
    assert_eq!(
        format!("{:?}", first.messages),
        format!("{:?}", &next.messages[..first.messages.len()])
    );
    assert_eq!(next.messages.len(), first.messages.len() + 1);
    let Said::User(parts) = next.messages.last().unwrap().said() else {
        panic!("missing environment note")
    };
    let note = plain_text(parts);
    assert!(note.contains("[Environment update]"), "{note}");
    assert!(note.contains(&crate::prompt::current_environment(
        &rt.st.lock().info.model
    )));
    let again = inner.prepare_request(&rt).unwrap().request;
    assert_eq!(
        format!("{:?}", next.messages),
        format!("{:?}", again.messages)
    );
    inner.save(&rt);
    let id = rt.st.lock().info.id.clone();
    drop(rt);
    drop(engine);
    let resumed = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let rt = resumed.0.rt(&id).unwrap();
    let request = resumed.0.prepare_request(&rt).unwrap().request;
    assert_eq!(next.system, request.system);
    assert_eq!(
        format!("{:?}", next.messages),
        format!("{:?}", request.messages)
    );
}

/// What was saved to memory meanwhile reaches a chat when it always did, but
/// behind what the provider has read already. What is gone is gone.
#[tokio::test]
async fn new_memory_entries_come_behind_what_the_provider_has_read() {
    use tessera_proto::{MemoryTarget, Request};
    let say = |me: &Inner, rt: &Rt, text: &str| {
        let content = vec![ContentPart::text(text)];
        let author = None;
        me.append(rt, EntryBody::User { content, author }).unwrap();
    };
    let answer = |me: &Inner, rt: &Rt, text: &str| {
        let answer = EntryBody::Assistant {
            content: vec![AssistantPart::Text { text: text.into() }],
            model: rt.st.lock().info.model.clone(),
            usage: Usage::default(),
            stop: StopReason::Stop,
            error: None,
            author: None,
        };
        me.append(rt, answer).unwrap();
    };
    let ask = |engine: &Engine, id: &str| {
        let rt = engine.0.rt(id).unwrap();
        let request = engine.0.prepare_request(&rt).unwrap().request;
        engine.0.save(&rt);
        (rt, request)
    };
    let said = |r: &LlmRequest| {
        r.messages
            .iter()
            .map(|m| format!("{m:?}"))
            .collect::<Vec<_>>()
    };
    let set = async |engine: &Engine, target, content: &str| {
        let content = content.into();
        let change = Request::SetMemory { target, content };
        engine.handle(change, None).await.unwrap();
    };
    let (mut engine, dir, rt) = test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    drop(rt);
    set(&engine, MemoryTarget::User, "Likes short answers").await;
    set(&engine, MemoryTarget::Memory, "Built with make").await;
    say(&engine.0, &engine.0.rt(&id).unwrap(), "Look at the widget");
    let (rt, first) = ask(&engine, &id);
    answer(&engine.0, &rt, "It is blue");
    say(&engine.0, &rt, "And its corners?");
    drop(rt);

    // Another chat saves something, and this one is loaded again, twice.
    set(
        &engine,
        MemoryTarget::Memory,
        "Built with make\n§\nCorners are round",
    )
    .await;
    let mut before = said(&first);
    // After the two messages that came since, and there it stays.
    let place = before.len() + 2;
    for again in [false, true] {
        engine.shutdown().await;
        drop(engine);
        engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let (rt, now) = ask(&engine, &id);
        assert_eq!(now.system, first.system);
        assert_eq!(
            serde_json::to_vec(&now.tools).unwrap(),
            serde_json::to_vec(&first.tools).unwrap()
        );
        let now = said(&now);
        assert_eq!(now[..before.len()], before[..], "{again}");
        let told: Vec<_> = (0..now.len())
            .filter(|i| now[*i].contains("Corners are round"))
            .collect();
        assert_eq!(told, [place], "{again}: {now:#?}");
        assert!(!now[place].contains("Built with make"));
        answer(&engine.0, &rt, "Round");
        say(&engine.0, &rt, "Go on");
        before = now;
    }

    // The person adds to their profile: the very next request has it.
    set(
        &engine,
        MemoryTarget::User,
        "Likes short answers\n§\nWrites from a phone",
    )
    .await;
    let (_, now) = ask(&engine, &id);
    assert_eq!(now.system, first.system);
    let now = said(&now);
    assert_eq!(now[..before.len()], before[..]);
    assert!(
        now.last().unwrap().contains("Writes from a phone"),
        "{now:#?}"
    );
    assert!(!now.last().unwrap().contains("Corners are round"));

    // Something is taken away: it is in no part of the next request.
    set(&engine, MemoryTarget::Memory, "Built with make").await;
    set(&engine, MemoryTarget::User, "Writes from a phone").await;
    let (_, now) = ask(&engine, &id);
    assert!(now.system.contains("- [m-") && now.system.contains("Built with make"));
    assert!(now.system.contains("Writes from a phone"));
    let all = format!("{}{:?}", now.system, now.messages);
    for gone in [
        "Likes short answers",
        "Corners are round",
        "New since your instructions",
    ] {
        assert!(!all.contains(gone), "{gone}: {all}");
    }
}

/// A branch made at a message from before the note that told today's date.
#[tokio::test]
async fn a_branch_from_an_earlier_day_knows_the_day() {
    use tessera_proto::Request;
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let id = rt.st.lock().info.id.clone();
    let content = vec![ContentPart::text("Look at the widget")];
    let author = None;
    let first = me
        .append(&rt, EntryBody::User { content, author })
        .unwrap()
        .seq;
    me.prepare_request(&rt).unwrap();
    // The chat began on another day…
    let today = crate::prompt::current_environment(&rt.st.lock().info.model);
    let then = "- Date: 2000-01-01\n- Model: fixture/model\n";
    {
        let mut st = rt.st.lock();
        let prompt = st.internal.system_prompt.as_mut().unwrap();
        assert!(prompt.ends_with(&today));
        *prompt = prompt.replace(&today, then);
        st.internal.environment = Some(then.into());
    }
    // …and goes on today: it is told the date.
    let day = today.lines().next().unwrap();
    let now = me.prepare_request(&rt).unwrap().request;
    assert!(format!("{:?}", now.messages).contains(day));
    me.save(&rt);
    drop(rt);
    // A branch from the first message has no such note any more.
    let branch = Request::ForkSession {
        session_id: id,
        at_seq: Some(first),
    };
    let branch = engine.handle(branch, None).await.unwrap();
    let branch: tessera_proto::SessionInfo = serde_json::from_value(branch).unwrap();
    let rt = me.rt(&branch.id).unwrap();
    let now = me.prepare_request(&rt).unwrap().request;
    let all = format!("{}{:?}", now.system, now.messages);
    assert!(all.contains(day), "nothing says {day}: {all}");
}

/// Reasoning written while a note stood in front of it, once the note is gone:
/// the instructions are word for word the first ones again, the history isn't.
#[tokio::test]
async fn reasoning_behind_a_note_goes_with_the_note() {
    use tessera_proto::{MemoryTarget, Request};
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let say = |text: &str| {
        let content = vec![ContentPart::text(text)];
        let author = None;
        me.append(&rt, EntryBody::User { content, author }).unwrap();
    };
    let set = async |content: &str| {
        let (target, content) = (MemoryTarget::User, content.into());
        let change = Request::SetMemory { target, content };
        engine.handle(change, None).await.unwrap();
    };
    set("Likes short answers").await;
    say("Look at the widget");
    let first = me.prepare_request(&rt).unwrap().request;
    set("Likes short answers\n§\nWrites from a phone").await;
    me.prepare_request(&rt).unwrap();
    let model = rt.st.lock().info.model.clone();
    let answer = EntryBody::Assistant {
        content: vec![
            AssistantPart::Thinking {
                text: "Thought behind the note".into(),
                opaque: Some(json!({"signature": "made"})),
            },
            AssistantPart::Text {
                text: "It is blue".into(),
            },
        ],
        model,
        usage: Usage::default(),
        stop: StopReason::Stop,
        error: None,
        author: None,
    };
    me.append(&rt, answer).unwrap();
    say("Go on");
    // Taken out again the same day.
    set("Likes short answers").await;
    let now = me.prepare_request(&rt).unwrap().request;
    assert_eq!(now.system, first.system);
    let said = format!("{:?}", now.messages);
    assert!(!said.contains("Writes from a phone"), "{said}");
    assert!(!said.contains("Thought behind the note"), "{said}");
}

/// A new line in a project file belongs to the file, whatever it begins with.
#[tokio::test]
async fn a_new_line_of_a_project_file_stands_with_the_file() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let work = tempfile::tempdir().unwrap();
    rt.st.lock().info.cwd = work.path().display().to_string();
    let rules = "# Never touch\n- the generated folder\n";
    let file = work.path().join("AGENTS.md");
    std::fs::write(&file, rules).unwrap();
    let content = vec![ContentPart::text("Look at the widget")];
    let author = None;
    me.append(&rt, EntryBody::User { content, author }).unwrap();
    let first = me.prepare_request(&rt).unwrap().request;
    assert!(first.system.contains("- the generated folder"));
    std::fs::write(&file, format!("{rules}- [u-boot](docs/u-boot.md)\n")).unwrap();
    me.invalidate_profile_prompts();
    let now = me.prepare_request(&rt).unwrap().request;
    assert!(now.system.contains("- [u-boot]"), "{:?}", now.messages);
}

/// Between turns a channel has the instructions of no bot of its own. A note
/// would reach every bot in it, also one that has a memory to itself.
#[tokio::test]
async fn a_channel_gets_new_instructions_instead_of_a_note() {
    use tessera_proto::MemoryTarget::User;
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    me.memory.set(User, "Likes short answers").unwrap();
    rt.st.lock().info.kind = SessionKind::Channel;
    let first = me.system_prompt(&mut rt.st.lock());
    assert!(first.contains("Likes short answers"));
    let more = "Likes short answers\n§\nWrites from a phone";
    me.memory.set(User, more).unwrap();
    me.invalidate_profile_prompts();
    let mut st = rt.st.lock();
    assert!(me.system_prompt(&mut st).contains("Writes from a phone"));
    assert!(st.internal.prompt_added.is_empty());
}

#[tokio::test]
async fn wire_prefixes_and_cache_routing_hold_for_twenty_steps() {
    use crate::llm::{anthropic, openai_chat, responses};
    use crate::thinking::ChatStyle;

    let (engine, _dir, rt) = test_support::engine().await;
    let inner = &engine.0;
    let http = reqwest::Client::new();
    let wire = openai_chat::Wire::default();
    let chat = |base_url| openai_chat::Endpoint {
        http: &http,
        base_url,
        headers: &[],
        style: ChatStyle::None,
        vision: false,
        replay: Default::default(),
        wire: &wire,
    };
    let response = |codex| responses::Endpoint {
        http: &http,
        base_url: "",
        headers: &[],
        reasoning: true,
        vision: false,
        codex,
        fast: false,
        cyber: None,
        limits: None,
    };
    inner
        .append(
            &rt,
            EntryBody::User {
                content: vec![ContentPart::text("Inspect the widget")],
                author: None,
            },
        )
        .unwrap();

    type Prefix = (Vec<u8>, Vec<Vec<u8>>);
    let mut previous: Vec<Prefix> = Vec::new();
    let mut matched_bytes = 0;
    for step in 0..20 {
        if step == 10 {
            rt.st.lock().internal.environment = Some("- Date: 2000-01-01\n".into());
        }
        let p = inner.prepare_request(&rt).unwrap();
        let req = &p.request;
        let official = openai_chat::request_body(&chat("https://api.openai.com/v1/"), req);
        let local = openai_chat::request_body(&chat("http://127.0.0.1:1/v1"), req);
        let compatible = openai_chat::request_body(&chat("https://models.example/v1"), req);
        let api = responses::build_body(req, &response(false));
        let codex = responses::build_body(req, &response(true));
        let claude = anthropic::build_body(req, 4096);
        for body in [&official, &api, &codex] {
            assert_eq!(body["prompt_cache_key"], req.cache_key);
        }
        for body in [&local, &compatible] {
            assert!(body.get("prompt_cache_key").is_none());
        }
        assert_eq!(claude["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(claude["cache_control"]["type"], "ephemeral");
        let bytes = |value: &serde_json::Value| serde_json::to_vec(value).unwrap();
        let fixed = |body: &serde_json::Value, system: &serde_json::Value| {
            assert!(body["tools"].as_array().is_some_and(|t| !t.is_empty()));
            bytes(&json!([system, body["tools"], body["prompt_cache_key"]]))
        };
        let items = |value: &serde_json::Value, skip| -> Vec<Vec<u8>> {
            value
                .as_array()
                .unwrap()
                .iter()
                .skip(skip)
                .map(bytes)
                .collect()
        };
        // Claude merges consecutive user blocks into one message, so compare
        // provider-visible blocks, not the enclosing JSON array boundaries.
        let claude_blocks: Vec<Vec<u8>> = claude["messages"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|m| {
                m["content"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(move |b| bytes(&json!([m["role"], b])))
            })
            .collect();
        let current = vec![
            (
                fixed(&official, &official["messages"][0]),
                items(&official["messages"], 1),
            ),
            (
                fixed(&local, &local["messages"][0]),
                items(&local["messages"], 1),
            ),
            (fixed(&api, &api["instructions"]), items(&api["input"], 0)),
            (
                fixed(&codex, &codex["instructions"]),
                items(&codex["input"], 0),
            ),
            (fixed(&claude, &claude["system"]), claude_blocks),
        ];
        for ((a, older), (b, newer)) in previous.iter().zip(&current) {
            assert_eq!(a, b, "fixed prefix changed at step {step}");
            assert_eq!(
                older,
                &newer[..older.len()],
                "history changed at step {step}"
            );
            matched_bytes += a.len() + older.iter().map(Vec::len).sum::<usize>();
        }
        previous = current;

        let id = format!("sample-{step}");
        inner
            .append(
                &rt,
                EntryBody::Assistant {
                    content: vec![AssistantPart::ToolCall {
                        id: id.clone(),
                        name: "read".into(),
                        arguments: json!({"path": format!("widget-{step}.txt")}),
                    }],
                    model: p.model,
                    usage: Usage::default(),
                    stop: StopReason::ToolUse,
                    error: None,
                    author: None,
                },
            )
            .unwrap();
        inner
            .append(
                &rt,
                EntryBody::ToolResult {
                    call_id: id,
                    tool: "read".into(),
                    content: vec![ContentPart::text(format!("Widget revision {step}"))],
                    is_error: false,
                    artifact: None,
                    details: None,
                },
            )
            .unwrap();
    }
    println!(
        "20 steps per wire, 95 matching consecutive prefixes, {matched_bytes} matching serialized bytes; official Chat cache keys 0 -> 20"
    );
}

#[tokio::test]
async fn count_history_and_attribution_reads() {
    use std::sync::atomic::Ordering::Relaxed;
    let (engine, dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let id = rt.st.lock().info.id.clone();
    let (mut source, mut state) = me.store.get_session(&id).unwrap().unwrap();
    source.id = new_id();
    source.title = "Draft source".into();
    state.system_prompt = Some("Fixture text ".repeat(1_000));
    me.store.put_session(&source, &state).unwrap();
    me.append(
        &rt,
        EntryBody::User {
            content: vec![ContentPart::text("Draft ready")],
            author: Some(format!("chat:{}", source.id)),
        },
    )
    .unwrap();
    // Warm the cache; don't count the cold load.
    me.store.context_history(&id).unwrap();
    let counts = &me.store.request_reads;
    let baseline = || {
        [
            counts.version_probes.load(Relaxed),
            counts.history_loads.load(Relaxed),
            counts.session_reads.load(Relaxed),
            counts.session_bytes.load(Relaxed),
        ]
    };
    let before = baseline();
    for _ in 0..20 {
        let p = me.prepare_request(&rt).unwrap();
        assert!(p.request.messages.iter().any(
            |m| matches!(m.said(), Said::User(parts) if plain_text(parts).contains("Draft source"))
        ));
    }
    let delta = |before: [usize; 4]| std::array::from_fn::<_, 4, _>(|i| baseline()[i] - before[i]);
    let normal = delta(before);
    let before = baseline();
    me.compact(&rt, false, None, &CancellationToken::new())
        .await
        .unwrap();
    let compact = delta(before);
    println!(
        "[version probes, row loads, full session reads, attribution payload bytes]: 20 steps {normal:?}; extra compaction evaluation {compact:?}"
    );
    assert_eq!(normal, [20, 0, 0, 20 * source.title.len()]);
    assert_eq!(compact, [1, 0, 0, source.title.len()]);

    // No stale title across requests, including writes by another connection.
    source.title = "Renamed draft source".into();
    let writer = Store::open(&Paths::at(dir.path()).db_file()).unwrap();
    writer.put_session_info(&source).unwrap();
    let next = me.prepare_request(&rt).unwrap();
    assert!(next.request.messages.iter().any(
        |m| matches!(m.said(), Said::User(parts) if plain_text(parts).contains(&source.title))
    ));
}

#[tokio::test]
async fn aliases_cannot_evict_the_one_slot_with_utility_requests() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let app = axum::Router::new().fallback(axum::routing::post(move || {
        let count = count.clone();
        async move {
            count.fetch_add(1, Ordering::Relaxed);
            (
                [("content-type", "text/event-stream")],
                concat!(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"Fixture result\"},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n"
                ),
            )
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mock = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let mut provider = me
        .providers
        .configs()
        .into_iter()
        .find(|p| p.id == "fixture")
        .unwrap();
    let original = provider.clone();
    provider.base_url = format!("{url}/v1");
    provider.parallel = Some(1);
    me.providers.upsert(provider.clone());
    provider.id = "also-fixture".into();
    provider.base_url = url.clone();
    provider.parallel = Some(4);
    me.providers.upsert(provider);
    me.config
        .write()
        .set_role("utility", Some("also-fixture/model"))
        .unwrap();
    let sid = {
        let mut st = rt.st.lock();
        st.internal.titled = false;
        st.internal.user_turns = 2;
        st.info.id.clone()
    };
    me.append(
        &rt,
        EntryBody::User {
            content: vec![ContentPart::text("Please revise this draft")],
            author: None,
        },
    )
    .unwrap();
    let cancel = CancellationToken::new();
    for running in [true, false] {
        rt.st.lock().running = running;
        let result = me.utility_complete(&sid, "extract", "page", &cancel).await;
        assert!(result.unwrap_err().contains("Extraction skipped"));
    }
    // A cold title cannot initialize any of the chat's request state.
    let cold = || {
        let st = rt.st.lock();
        let mut internal = serde_json::to_value(&st.internal).unwrap();
        // Naming metadata is intentionally persisted even when no model
        // is called. It is not part of the agent's request state.
        let internal = internal.as_object_mut().unwrap();
        internal.remove("titled");
        internal.remove("revision");
        (
            serde_json::to_value(internal).unwrap(),
            st.prompt_helpers,
            st.agent_list.get().cloned(),
            st.info.last_seq,
        )
    };
    let before = cold();
    me.clone().generate_title(rt.clone()).await;
    assert_eq!(cold(), before);
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    assert_eq!(rt.st.lock().info.title, "Please revise this draft");

    me.prepare_request(&rt).unwrap();
    let model = me.effective_model(&rt.st.lock());
    let slot = me.providers.test_slot(&url);
    let held = slot
        .clone()
        .acquire("model", crate::providers::Work::Once)
        .await;
    let title = me.title_on_chat_slot(&rt, &model, &sid, "Please revise this draft", &cancel);
    tokio::pin!(title);
    assert!(futures::poll!(&mut title).is_pending());
    rt.st.lock().running = true;
    drop(held);
    assert_eq!(title.await.unwrap(), None, "queued title must be rebuilt");
    assert_eq!(calls.load(Ordering::Relaxed), 0);

    rt.st.lock().running = false;
    rt.st.lock().internal.titled = false;
    me.clone().generate_title(rt.clone()).await;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(rt.st.lock().info.title, "Fixture result");

    // Stop the chat while its review is queued. It must not dispatch or
    // consume the slice that the next review is about to claim again.
    let held = slot
        .clone()
        .acquire("model", crate::providers::Work::Once)
        .await;
    let stopped_review = me.clone().review(rt.clone());
    tokio::pin!(stopped_review);
    assert!(futures::poll!(&mut stopped_review).is_pending());
    engine
        .handle(
            Request::Abort {
                session_id: sid.clone(),
            },
            None,
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), stopped_review)
        .await
        .unwrap();
    assert_eq!(rt.st.lock().internal.reviewed_turns, 0);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    drop(held);

    // The alias advertises four slots. Even so, the review must acquire
    // this address's one slot and repeat its idle check after entry.
    let held = slot.acquire("model", crate::providers::Work::Once).await;
    let review = me.clone().review(rt.clone());
    tokio::pin!(review);
    let mut events = me.events.subscribe();
    assert!(futures::poll!(&mut review).is_pending());
    assert_eq!(rt.st.lock().internal.reviewed_turns, 0);
    me.clone().review(rt.clone()).await; // second claimant does not wait for the slot
    let claimed_end = rt.st.lock().info.last_seq + 1;
    assert!(
        std::iter::from_fn(|| events.try_recv().ok())
            .any(|ev| matches!(ev, Event::StreamStarted { .. }))
    );
    rt.st.lock().running = true;
    let next = me
        .append(
            &rt,
            EntryBody::User {
                content: vec![ContentPart::text("Please compare the second draft as well")],
                author: None,
            },
        )
        .unwrap();
    rt.st.lock().internal.user_turns = 3;
    drop(held);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            tokio::select! {
                () = &mut review => panic!("review finished while the parent was busy"),
                event = events.recv() => if matches!(event.unwrap(), Event::StreamEnded { .. }) { break; },
            }
        }
    }).await.unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    rt.st.lock().running = false;
    me.turn_ended.notify_waiters();
    tokio::time::timeout(std::time::Duration::from_secs(5), review)
        .await
        .unwrap();
    assert_eq!(rt.st.lock().internal.reviewed_turns, 2);
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(rt.st.lock().internal.reviewed_seq, claimed_end);
    assert_eq!(next.seq, claimed_end);
    me.clone().review(rt.clone()).await;
    assert_eq!(rt.st.lock().internal.reviewed_turns, 3);
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    let holders = Arc::strong_count(&rt.st.lock().permission_ceiling);
    assert_eq!(holders, 1, "a review that is over holds its chat in memory");

    // A harness-only addition is not new work to learn from. Keep the
    // title and the real review above, but spend no request on this slice.
    rt.st.lock().internal.user_turns = 4;
    me.append(
        &rt,
        EntryBody::User {
            content: vec![ContentPart::text(
                "[Environment update] Here are the current facts.",
            )],
            author: Some("harness".into()),
        },
    )
    .unwrap();
    me.clone().review(rt.clone()).await;
    assert_eq!(rt.st.lock().internal.reviewed_turns, 4);
    assert_eq!(calls.load(Ordering::Relaxed), 3);

    // Move the main chat to its original, different address. Explicitly
    // configured utilities can still hit the mock above, not the chat's slot.
    me.providers.upsert(original);
    let result = me.utility_complete(&sid, "extract", "page", &cancel).await;
    assert_eq!(result.unwrap(), "Fixture result");
    assert_eq!(calls.load(Ordering::Relaxed), 4);
    mock.abort();
    println!(
        "same-address aliases: 0 extracts in two opportunities, 1 title, 0 busy/2 idle review requests, and 1 extract on a separate endpoint"
    );
}

#[tokio::test]
async fn tool_check_defers_when_an_alias_is_busy_before_or_after_waiting() {
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let count = requests.clone();
    let app = axum::Router::new().fallback(axum::routing::post(move || {
        count.fetch_add(1, Relaxed);
        async { ([ ("content-type", "text/event-stream") ], concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Fixture result\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        )) }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let mut provider = me.providers.configs().remove(0);
    provider.base_url = format!("{url}/v1");
    provider.parallel = Some(1);
    me.providers.upsert(provider.clone());
    provider.id = "alias".into();
    provider.base_url = url.clone();
    provider.parallel = Some(4);
    me.providers.upsert(provider);
    let other = me
        .create_session(
            None,
            Some("alias/model".parse().unwrap()),
            None,
            SessionKind::Chat,
            None,
            None,
            None,
        )
        .unwrap();
    let cancel = CancellationToken::new();
    other.st.lock().running = true;
    me.check_model_once(&rt, &cancel).await;
    assert_eq!(requests.load(Relaxed), 0);
    other.st.lock().running = false;
    let held = me
        .providers
        .test_slot(&url)
        .acquire("model", crate::providers::Work::Once)
        .await;
    let probe = me.check_model_once(&rt, &cancel);
    tokio::pin!(probe);
    assert!(futures::poll!(&mut probe).is_pending());
    other.st.lock().running = true;
    drop(held);
    probe.await;
    assert_eq!(requests.load(Relaxed), 0);
    other.st.lock().running = false;
    let held = me
        .providers
        .test_slot(&url)
        .acquire("model", crate::providers::Work::Once)
        .await;
    let first = me.check_model_once(&rt, &cancel);
    tokio::pin!(first);
    assert!(futures::poll!(&mut first).is_pending());
    let second = me.check_model_once(&rt, &cancel);
    tokio::pin!(second);
    assert!(futures::poll!(&mut second).is_ready());
    drop(held);
    first.await;
    assert_eq!(requests.load(Relaxed), 1);
    server.abort();
}

#[tokio::test]
async fn failed_review_start_does_not_consume_history() {
    let (engine, dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let sid = rt.st.lock().info.id.clone();
    me.append(
        &rt,
        EntryBody::User {
            content: vec![ContentPart::text("Please review these draft figures")],
            author: None,
        },
    )
    .unwrap();
    let missing = dir.path().join("missing");
    {
        let mut st = rt.st.lock();
        st.info.cwd = missing.display().to_string();
        st.internal.user_turns = 2;
    }
    me.clone().review(rt.clone()).await;
    let (_, saved) = me.store.get_session(&sid).unwrap().unwrap();
    assert_eq!((saved.reviewed_turns, saved.reviewed_seq), (0, 0));
    assert_eq!(rt.st.lock().internal.reviewed_turns, 0);
    // On retry, this is a valid, deliberately empty review of the new slice.
    std::fs::create_dir(missing).unwrap();
    me.store.truncate_entries_revision(&sid, 0).unwrap();
    rt.st.lock().info.last_seq = 0;
    me.clone().review(rt.clone()).await;
    assert_eq!(rt.st.lock().internal.reviewed_turns, 2);
}

#[test]
fn a_stream_repair_keeps_duplicate_call_ids_distinct() {
    let mut asm = crate::llm::Assembler::default();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    asm.tool_start(&tx, "repeat", "read");
    asm.tool_start(&tx, "repeat", "grep");
    let content = asm.finish();
    let [
        AssistantPart::ToolCall { id: a, .. },
        AssistantPart::ToolCall { id: b, .. },
    ] = &content[..]
    else {
        panic!("expected two calls");
    };
    assert_eq!(a, "repeat");
    assert_ne!(a, b);
}

#[tokio::test]
async fn utility_work_never_waits_for_its_own_running_turn() {
    let (engine, _dir, rt) = test_support::engine().await;
    let mut provider = engine
        .0
        .providers
        .configs()
        .into_iter()
        .find(|p| p.id == "fixture")
        .unwrap();
    provider.parallel = Some(1);
    engine.0.providers.upsert(provider);
    let sid = {
        let mut st = rt.st.lock();
        st.running = true;
        st.info.id.clone()
    };
    // Port 1 is a non-answering fixture, so a provider attempt would fail or retry.
    // The rejection must happen before any request (and before waiting for idle).
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        engine
            .0
            .utility_complete(&sid, "extract", "page", &CancellationToken::new()),
    )
    .await
    .unwrap();
    assert!(result.unwrap_err().contains("Extraction skipped"));
}

#[tokio::test]
async fn auto_compaction_replays_a_long_small_model_chat_with_fewer_checkpoints() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let requests = Arc::new(AtomicUsize::new(0));
    let counted = requests.clone();
    let app = axum::Router::new().fallback(axum::routing::post(move || {
        counted.fetch_add(1, Ordering::Relaxed);
        async {
            let core = format!(
                "## Goal\nReview the reports.\n## Current State\n{}\n## Next Steps\nCompare the next report.",
                "The next report is ready to read and compare.\n".repeat(180)
            );
            let chunk = json!({"choices":[{"delta":{"content":core},"finish_reason":"stop"}]}).to_string();
            ([ ("content-type", "text/event-stream") ], format!("data: {chunk}\n\ndata: [DONE]\n\n"))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut results = Vec::new();
    for explicit in [true, false] {
        let (engine, _home, rt) = test_support::engine().await;
        let me = &engine.0;
        let mut provider = me.providers.configs().remove(0);
        let model = ModelRef {
            provider: provider.id.clone(),
            model: "qwen3.5-30b-a3b".into(),
        };
        provider.models[0].id = model.model.clone();
        provider.models[0].context_window = Some(212_992);
        provider.models[0].max_output = Some(8_192);
        provider.base_url = url.clone();
        provider.parallel = Some(1);
        me.providers.upsert(provider);
        {
            let mut cfg = me.config.write();
            cfg.agent.review_interval = 0;
            let tune = cfg.tuning.entry("*".into()).or_default();
            tune.context_budget = explicit.then_some(32_000);
            tune.check = Some(false);
        }
        {
            let mut st = rt.st.lock();
            st.info.model = model.clone();
            st.info.task = Some(TaskLedger {
                goal: "Compare the reports.".into(),
                constraints: vec![
                    "Compare the stated period and units before comparing totals.\n".repeat(190),
                ],
                done_criteria: vec![
                    "Record what was compared and point to the exact source.\n".repeat(190),
                ],
                open_questions: vec![
                    "Explain any change in the reporting period and source.\n".repeat(190),
                ],
                ..TaskLedger::default()
            });
        }
        let id = rt.st.lock().info.id.clone();
        let info = me.providers.model_info(&model).unwrap();
        assert_eq!(me.compact_budget(&rt, &model, &info).trigger, 32_000);
        let append = |body| me.store.append(&id, body).unwrap();
        append(EntryBody::User {
            content: vec![ContentPart::text("Review the reports.")],
            author: None,
        });
        let cancel = CancellationToken::new();
        let before = requests.load(Ordering::Relaxed);
        let mut retained = Vec::new();
        for i in 0..48 {
            let call_id = format!("report-{i}");
            append(EntryBody::Assistant {
                author: None,
                model: model.clone(),
                usage: Usage::default(),
                stop: StopReason::ToolUse,
                error: None,
                content: vec![
                    AssistantPart::Text {
                        text: "I will compare these figures to the previous report.\n".repeat(320),
                    },
                    AssistantPart::ToolCall {
                        id: call_id.clone(),
                        name: "read".into(),
                        arguments: json!({"path": format!("{call_id}.txt")}),
                    },
                ],
            });
            append(EntryBody::ToolResult {
                call_id,
                tool: "read".into(),
                is_error: false,
                artifact: None,
                details: None,
                content: vec![ContentPart::text(
                    "The sample report lists the updated total and the previous total.\n"
                        .repeat(220),
                )],
            });
            let p = me.prepare_request(&rt).unwrap();
            let prev = rt.st.lock().info.context.compactions;
            if me.over_trigger(&rt, &p) {
                me.compact(&rt, false, None, &cancel).await.unwrap();
            }
            let next = me.prepare_request(&rt).unwrap();
            let budget = me.compact_budget(&rt, &model, &info);
            if rt.st.lock().info.context.compactions > prev {
                retained.push(next.estimate.calibrated(1.0));
            }
            assert!(next.estimate.calibrated(1.0) < budget.limit);
        }
        let count = rt.st.lock().info.context.compactions;
        assert_eq!(count as usize, requests.load(Ordering::Relaxed) - before);
        let trigger = me.compact_budget(&rt, &model, &info).trigger;
        assert_eq!(
            rt.st.lock().internal.checkpoint_headrooms.is_empty(),
            explicit
        );
        if !explicit {
            let (_, persisted) = me.store.get_session(&id).unwrap().unwrap();
            assert_eq!(persisted.checkpoint_headrooms.len(), 1);
            assert_eq!(persisted.checkpoint_headrooms[0].model, model);
            assert_eq!(persisted.checkpoint_headrooms[0].trigger, trigger);
        }
        println!(
            "48 steps with explicit budget {explicit}: {count} checkpoints, retained estimates {retained:?}, final trigger {trigger}"
        );
        results.push(count);
    }
    server.abort();
    assert!(results[0] >= 10);
    assert!(results[1] > 0 && results[1] * 2 <= results[0]);
}

struct SlowQuery {
    name: &'static str,
    runs: Arc<Mutex<Vec<String>>>,
}

impl crate::tools::Tool for SlowQuery {
    fn name(&self) -> &'static str {
        self.name
    }
    fn description(&self) -> String {
        String::new()
    }
    fn schema(&self) -> Value {
        json!({})
    }
    fn kind(&self) -> crate::tools::ToolKind {
        if self.name == "write" {
            crate::tools::ToolKind::Write
        } else {
            crate::tools::ToolKind::Read
        }
    }
    fn assess(&self, args: &Value, _: &ToolCtx) -> Risk {
        if args["ask"] == true {
            Risk::Ask {
                reason: "Please confirm this read.".into(),
                key: "sample-read".into(),
            }
        } else {
            Risk::None
        }
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let id = &ctx.call_id;
            self.runs.lock().push(format!("start {id}"));
            let delay = std::time::Duration::from_millis(args["ms"].as_u64().unwrap_or(0));
            tokio::select! {
                () = ctx.cancel.cancelled() => return ToolOutput::error(format!("Stopped {id}")),
                () = tokio::time::sleep(delay) => {}
            }
            self.runs.lock().push(format!("end {id}"));
            let label = args["label"].as_str().unwrap_or(id);
            if args["fail"] == true {
                ToolOutput::error(format!("Failed {label}"))
            } else {
                ToolOutput::text(label)
            }
        })
    }
}

#[tokio::test(start_paused = true)]
async fn read_batches_bound_work_and_keep_call_and_result_order() {
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let runs = Arc::new(Mutex::new(Vec::new()));
    for name in ["read", "grep", "glob", "write", "recall"] {
        me.registry.write().add(Arc::new(SlowQuery {
            name,
            runs: runs.clone(),
        }));
    }
    let sid = {
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = me.stops_here();
        st.info.id.clone()
    };
    let calls = || {
        [
            ("a", "read", 100),
            ("b", "grep", 90),
            ("c", "glob", 80),
            ("d", "recall", 99),
            ("e", "write", 50),
            ("f", "read", 50),
        ]
        .map(|(id, name, ms)| (id.into(), name.into(), json!({"ms": ms})))
        .to_vec()
    };
    let cancel = CancellationToken::new();
    let sample = calls();
    let measure = async |tag: &str, sizes: &[usize]| {
        let start = tokio::time::Instant::now();
        let mut from = 0;
        for &size in sizes {
            let work = sample[from..from + size].iter().map(
                |(id, name, args): &(String, String, Value)| {
                    let tool = me.registry.read().get(name).unwrap();
                    let id = format!("{tag}-{id}");
                    let (rt, cancel) = (&rt, &cancel);
                    async move {
                        me.execute_tool(rt, tool, &id, args.clone(), 0, cancel)
                            .await
                    }
                },
            );
            assert!(
                futures::future::join_all(work)
                    .await
                    .iter()
                    .all(|out| !out.is_error)
            );
            from += size;
        }
        start.elapsed().as_millis()
    };
    let serial = measure("serial", &[1, 1, 1, 1, 1, 1]).await;
    let old = measure("old", &[4, 1, 1]).await;
    assert_eq!((serial, old), (469, 200));
    for lsp in [false, true] {
        rt.st.lock().internal.lsp = lsp;
        runs.lock().clear();
        let from = rt.st.lock().info.last_seq;
        let start = tokio::time::Instant::now();
        let mut guard = Guardrails::new(
            LoopLimits::default(),
            verify::Verification::new(crate::config::VerifyCheck::On, PathBuf::new()),
        );
        me.run_tools(
            &rt,
            calls(),
            0,
            &cancel,
            &mut guard,
            super::ToolNotes {
                plan: Some("Next step".into()),
                ..Default::default()
            },
        )
        .await;
        let elapsed = start.elapsed().as_millis();
        assert_eq!(elapsed, old);
        let entries = me.store.entries(&sid, from).unwrap();
        let results: Vec<_> = entries
            .iter()
            .filter_map(|e| match &e.body {
                EntryBody::ToolResult {
                    call_id,
                    is_error: false,
                    content,
                    ..
                } => Some((call_id.as_str(), plain_text(content))),
                _ => None,
            })
            .collect();
        assert_eq!(
            results.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            ["a", "b", "c", "d", "e", "f"]
        );
        assert!(results[..5].iter().all(|(id, result)| *id == result));
        assert!(results[5].1.contains("Next step"));
        assert_eq!(
            *runs.lock(),
            [
                "start a", "start b", "start c", "start d", "end c", "end b", "end d", "end a",
                "start e", "end e", "start f", "end f"
            ]
        );
        println!(
            "LSP {lsp}: serial {serial} ms, old unbounded {old} ms, bounded {elapsed} ms (simulated)"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn failed_read_and_stop_keep_each_result_on_its_call() {
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let runs = Arc::new(Mutex::new(Vec::new()));
    for name in ["read", "write"] {
        me.registry.write().add(Arc::new(SlowQuery {
            name,
            runs: runs.clone(),
        }));
    }
    let sid = {
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = me.stops_here();
        st.info.id.clone()
    };
    let mut asm = crate::llm::Assembler::default();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    for (id, name, args) in [
        ("reused", "read", json!({"label":"first report","ms":200})),
        (
            "reused",
            "read",
            json!({"label":"second report","ms":20,"fail":true}),
        ),
        ("later", "write", json!({"label":"third report"})),
    ] {
        let i = asm.tool_start(&tx, id, name);
        asm.tool_args(&tx, i, &args.to_string());
    }
    let calls = asm
        .finish()
        .into_iter()
        .map(|p| match p {
            AssistantPart::ToolCall {
                id,
                name,
                arguments,
            } => (id, name, arguments),
            _ => unreachable!(),
        })
        .collect::<Vec<_>>();
    let ids = calls
        .iter()
        .map(|(id, _, _)| id.clone())
        .collect::<Vec<_>>();
    assert_ne!(ids[0], ids[1]);
    let cancel = CancellationToken::new();
    let mut guard = Guardrails::new(
        LoopLimits::default(),
        verify::Verification::new(crate::config::VerifyCheck::On, PathBuf::new()),
    );
    let work = me.run_tools(&rt, calls, 0, &cancel, &mut guard, Default::default());
    tokio::pin!(work);
    assert!(futures::poll!(&mut work).is_pending());
    tokio::time::advance(std::time::Duration::from_millis(21)).await;
    assert!(futures::poll!(&mut work).is_pending());
    assert_eq!(
        *runs.lock(),
        [
            format!("start {}", ids[0]),
            format!("start {}", ids[1]),
            format!("end {}", ids[1])
        ]
    );
    cancel.cancel();
    work.await;
    let results = me
        .store
        .entries(&sid, 0)
        .unwrap()
        .into_iter()
        .filter_map(|e| match e.body {
            EntryBody::ToolResult {
                call_id,
                content,
                is_error,
                ..
            } => Some((call_id, plain_text(&content), is_error)),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(results.len(), 3);
    assert_eq!(
        results[0],
        (ids[0].clone(), format!("Stopped {}", ids[0]), true)
    );
    assert_eq!(
        results[1],
        (ids[1].clone(), "Failed second report".into(), true)
    );
    assert_eq!(results[2].0, "later");
    assert!(results[2].2 && results[2].1.contains("Not executed"));
    assert_eq!(runs.lock().len(), 3); // the write barrier never dispatched
}

#[tokio::test(start_paused = true)]
async fn read_batch_waits_for_approval_and_does_not_start_a_denied_read() {
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let runs = Arc::new(Mutex::new(Vec::new()));
    me.registry.write().add(Arc::new(SlowQuery {
        name: "read",
        runs: runs.clone(),
    }));
    let sid = {
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = me.stops_here();
        st.info.permission = PermissionMode::Ask;
        st.info.id.clone()
    };
    let calls = vec![
        ("early".into(), "read".into(), json!({"ms": 100})),
        (
            "approved-separately".into(),
            "read".into(),
            json!({"ask": true}),
        ),
        ("later".into(), "read".into(), json!({})),
    ];
    let cancel = CancellationToken::new();
    let mut guard = Guardrails::new(
        LoopLimits::default(),
        verify::Verification::new(crate::config::VerifyCheck::On, PathBuf::new()),
    );
    let work = me.run_tools(&rt, calls, 0, &cancel, &mut guard, Default::default());
    tokio::pin!(work);
    assert!(futures::poll!(&mut work).is_pending());
    assert_eq!(*runs.lock(), ["start early"]);
    assert!(me.approvals.lock().is_empty());
    tokio::time::advance(std::time::Duration::from_millis(101)).await;
    assert!(futures::poll!(&mut work).is_pending());
    assert_eq!(*runs.lock(), ["start early", "end early"]);
    let request_id = me.approvals.lock().keys().next().unwrap().clone();
    engine
        .handle(
            Request::RespondApproval {
                session_id: sid.clone(),
                request_id,
                decision: ApprovalDecision::Deny,
            },
            None,
        )
        .await
        .unwrap();
    work.await;
    assert_eq!(
        *runs.lock(),
        ["start early", "end early", "start later", "end later"]
    );
    assert!(me.store.entries(&sid, 0).unwrap().iter().any(|e| matches!(&e.body, EntryBody::ToolResult { call_id, is_error: true, .. } if call_id == "approved-separately")));
    assert!(rt.st.lock().internal.allowed.is_empty());
}

async fn review_cache_comparison(url: &str, model_id: &str) -> [(u64, std::time::Duration); 2] {
    let (engine, _home, rt) = test_support::engine().await;
    let me = &engine.0;
    let mut provider = me.providers.configs().remove(0);
    provider.base_url = url.into();
    provider.parallel = Some(1);
    provider.models[0].id = model_id.into();
    me.providers.upsert(provider);
    rt.st.lock().info.model.model = model_id.into();
    let append_user = |text| {
        me.append(
            &rt,
            EntryBody::User {
                content: vec![ContentPart::text(text)],
                author: None,
            },
        )
        .unwrap()
    };
    append_user(format!(
        "Compare these made-up weekly reports. {} Reply briefly.",
        "Each report names its reporting period and lists a sample total. ".repeat(240)
    ));
    let first = me.prepare_request(&rt).unwrap();
    let reply = me
        .append(
            &rt,
            EntryBody::Assistant {
                content: vec![AssistantPart::Text {
                    text: "The reports have matching periods.".into(),
                }],
                model: first.model.clone(),
                usage: Default::default(),
                stop: StopReason::Stop,
                error: None,
                author: None,
            },
        )
        .unwrap();
    append_user("What should I check next? Reply briefly.".into());
    let next = me.prepare_request(&rt).unwrap();
    let ask = async |p: &Prepared| {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let started = std::time::Instant::now();
        let read = async {
            while let Some(ev) = rx.recv().await {
                if matches!(ev, crate::llm::LlmEvent::Text { .. }) {
                    return Some(started.elapsed());
                }
            }
            None
        };
        let request = async {
            let mut req = p.request.clone();
            req.no_tool_calls = true;
            req.max_output = Some(128);
            let response = me.providers.stream(&p.model, &req, &tx, &cancel).await;
            drop(tx);
            response.unwrap()
        };
        let (response, ttft) = tokio::join!(request, read);
        (
            response.usage.cache_read,
            ttft.expect("provider sent no visible text"),
        )
    };
    let mut measurements = Vec::new();
    for with_review in [false, true] {
        ask(&first).await;
        if with_review {
            {
                let mut st = rt.st.lock();
                st.internal.user_turns = 2;
                st.internal.reviewable_seq = Some(reply.seq + 1);
            }
            me.clone().review(rt.clone()).await;
            assert_eq!(
                rt.st.lock().internal.reviewed_turns,
                2,
                "review did not succeed"
            );
        }
        let (cached, ttft) = ask(&next).await;
        println!(
            "With review {with_review}, cached input {cached}, first visible token {:.1} ms",
            ttft.as_secs_f64() * 1_000.0
        );
        measurements.push((cached, ttft));
    }
    measurements.try_into().unwrap()
}

#[tokio::test]
async fn one_slot_review_breaks_the_cache_prefix_without_widening_access() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new((Vec::<u8>::new(), 0_usize)));
    let cache = state.clone();
    let app = axum::Router::new().route("/v1/chat/completions", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
        let cache = cache.clone();
        async move {
            let tools = body["tools"].as_array().unwrap();
            let review = tools.len() == 1 && tools[0]["function"]["name"] == "memory";
            // Exact-match byte prefix with one byte per simulated token.
            // Different system/tool templates cost a miss in this fixture.
            let mut current = serde_json::to_vec(&body["tools"]).unwrap();
            for msg in body["messages"].as_array().unwrap() {
                current.extend(serde_json::to_vec(msg).unwrap());
            }
            let cached = {
                let mut state = cache.lock();
                let cached = state.0.iter().zip(&current).take_while(|(a, b)| a == b).count();
                state.0 = current;
                state.1 += usize::from(review);
                cached
            };
            let chunk = json!({"choices":[{"delta":{"content":"Nothing new to remember."},"finish_reason":"stop"}],
                "usage":{"prompt_tokens": 100_000,"prompt_tokens_details":{"cached_tokens": cached}}});
            ([("content-type", "text/event-stream")], format!("data: {chunk}\n\ndata: [DONE]\n\n"))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let [(warm, _), (interrupted, _)] = review_cache_comparison(&url, "model").await;
    server.abort();
    assert_eq!(state.lock().1, 1);
    assert!(warm > 10_000);
    assert!(interrupted < 1_000);
}

#[tokio::test]
#[ignore = "requires a disposable one-slot OpenAI-compatible model on loopback"]
async fn live_one_slot_review_cache_cost() {
    let url = std::env::var("TESSERA_H2_BENCH_URL").unwrap();
    let parsed = url::Url::parse(&url).unwrap();
    assert_eq!(parsed.scheme(), "http");
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert!(parsed.port().is_some_and(|p| (18451..=18459).contains(&p)));
    assert_eq!(parsed.path(), "/v1");
    assert!(
        parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
    );
    let model = std::env::var("TESSERA_H2_BENCH_MODEL").unwrap();
    let measurements = tokio::time::timeout(
        std::time::Duration::from_secs(180),
        review_cache_comparison(&url, &model),
    )
    .await
    .unwrap();
    assert!(measurements[0].0 > 0, "control had no measurable cache hit");
}
