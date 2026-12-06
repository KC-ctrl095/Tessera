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
    let Msg::User(parts) = next.messages.last().unwrap() else {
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
        assert!(
            p.request.messages.iter().any(
                |m| matches!(m, Msg::User(parts) if plain_text(parts).contains("Draft source"))
            )
        );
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
    assert!(
        next.request
            .messages
            .iter()
            .any(|m| matches!(m, Msg::User(parts) if plain_text(parts).contains(&source.title)))
    );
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
    let held = slot.clone().acquire_owned().await.unwrap();
    let title = me.title_on_chat_slot(&rt, &model, &sid, "Please revise this draft", &cancel);
    tokio::pin!(title);
    assert!(futures::poll!(&mut title).is_pending());
    rt.st.lock().running = true;
    drop(held);
    assert!(title.await.unwrap_err().to_string().contains("queued"));
    assert_eq!(calls.load(Ordering::Relaxed), 0);

    rt.st.lock().running = false;
    rt.st.lock().internal.titled = false;
    me.clone().generate_title(rt.clone()).await;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(rt.st.lock().info.title, "Fixture result");

    // The alias advertises four slots. Even so, the review must acquire
    // this address's one slot and repeat its idle check after entry.
    let held = slot.acquire_owned().await.unwrap();
    let review = me.clone().review(rt.clone());
    tokio::pin!(review);
    let mut events = me.events.subscribe();
    assert!(futures::poll!(&mut review).is_pending());
    assert!(
        std::iter::from_fn(|| events.try_recv().ok())
            .any(|ev| matches!(ev, Event::StreamStarted { .. }))
    );
    rt.st.lock().running = true;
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

    // Move the main chat to its original, different address. Explicitly
    // configured utilities can still hit the mock above, not the chat's slot.
    me.providers.upsert(original);
    let result = me.utility_complete(&sid, "extract", "page", &cancel).await;
    assert_eq!(result.unwrap(), "Fixture result");
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    mock.abort();
    println!(
        "same-address aliases: 0 extracts in two opportunities, 1 title, and 0 busy/1 idle review requests; a separate endpoint served 1 extract"
    );
}

#[tokio::test]
async fn utility_work_never_waits_for_its_own_running_turn() {
    let (engine, _dir, rt) = test_support::engine().await;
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
