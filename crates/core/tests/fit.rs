//! Any chat goes on with any model: switching says nothing and shows the new
//! model's own meter at once, a chat too long for it is summarised by itself
//! (ahead of time only by the user's own server), and long replies are not
//! cut short.
//!
//! New requests and fields are used as they travel (JSON).

mod common;

use std::sync::atomic::Ordering;
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

/// `own`: a server of the user's, several requests at once. `far`: the same
/// models from a hosted service. Windows: `big` 600k, `huge` 1M, `small` 32k.
const PROVIDERS: &str = r#"[tuning."*"]
small = "off"
check = false
[[provider]]
id = "own"
name = "Own"
kind = "openai_chat"
base_url = "{own}"
discover = false
parallel = 4
[[provider.models]]
id = "big"
context_window = 600000
[[provider.models]]
id = "huge"
context_window = 1000000
[[provider.models]]
id = "small"
name = "Pocket model"
context_window = 32000
[[provider.models]]
id = "stated"
context_window = 600000
max_output = 2000
[[provider]]
id = "far"
name = "Far"
kind = "openai_chat"
base_url = "{far}"
discover = false
[[provider.models]]
id = "big"
context_window = 600000
[[provider.models]]
id = "huge"
context_window = 1000000
[[provider.models]]
id = "small"
context_window = 32000
"#;

async fn harness_with(script: Vec<Reply>, top: &str) -> Harness {
    harness_on(4, script, top).await
}

/// `own` answers `slots` requests at once.
async fn harness_on(slots: u32, script: Vec<Reply>, top: &str) -> Harness {
    let mock = Mock::start(script).await;
    let dir = tempfile::tempdir().unwrap();
    let work_dir = tempfile::tempdir().unwrap();
    let work = work_dir.path().join("work");
    std::fs::create_dir_all(work.join(".git")).unwrap();
    let providers = PROVIDERS
        .replace("{own}", &mock.url)
        .replace("{far}", &mock.hosted_url())
        .replace("parallel = 4", &format!("parallel = {slots}"));
    let config = format!("[agent]\nreview_interval = 0\n{top}\n{providers}");
    std::fs::write(dir.path().join("config.toml"), config).unwrap();
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    // A hosted service is asked nothing without one.
    let key = "fixture".into();
    let key = tessera_core::auth::Credential::ApiKey { key };
    engine.auth().set("far", key).unwrap();
    Harness {
        engine,
        mock,
        dir,
        work,
        _work_dir: work_dir,
    }
}

async fn ask(h: &Harness, method: &str, params: Value) -> Result<Value, ApiError> {
    let request = json!({"method": method, "params": params});
    let request: Request = serde_json::from_value(request).expect("a request the server knows");
    h.engine.handle(request, None).await
}

async fn create(h: &Harness, model: &str) -> String {
    let model: ModelRef = model.parse().unwrap();
    let v = h
        .engine
        .handle(
            Request::CreateSession {
                cwd: Some(h.work.display().to_string()),
                model: Some(model),
                title: Some("Test".into()),
                bot_id: None,
                private: false,
                lean: false,
            },
            None,
        )
        .await
        .unwrap();
    v["id"].as_str().unwrap().to_string()
}

/// Switch the chat's model; its context as the answer gives it.
async fn switch(h: &Harness, id: &str, model: &str) -> ContextStats {
    let v = h
        .engine
        .handle(
            Request::UpdateSession {
                session_id: id.into(),
                title: None,
                model: Some(model.parse().unwrap()),
                thinking: None,
                permission: None,
                pinned: None,
                archived: None,
                cwd: None,
                members: None,
                fast: None,
                subagents: None,
            },
            None,
        )
        .await
        .unwrap();
    serde_json::from_value(v["context"].clone()).unwrap()
}

/// The chat's context as clients get it now.
async fn context(h: &Harness, id: &str) -> Value {
    serde_json::to_value(h.info(id).await.context).unwrap()
}

/// Notices with anything to worry about, in the whole chat.
async fn warnings(h: &Harness, id: &str) -> Vec<String> {
    h.entries(id)
        .await
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Notice { level, text, .. } if *level != NoticeLevel::Info => {
                Some(text.clone())
            }
            _ => None,
        })
        .collect()
}

async fn checkpoints(h: &Harness, id: &str) -> usize {
    h.entries(id)
        .await
        .iter()
        .filter(|e| matches!(e.body, EntryBody::Compaction { .. }))
        .count()
}

/// A chat on `model` with `notes` notes of about 12,500 estimated tokens.
async fn long_chat(h: &Harness, model: &str, notes: usize) -> String {
    let id = create(h, model).await;
    for i in 0..notes {
        h.mock.push(Reply::Text(format!("Noted {i}.")));
        h.send(
            &id,
            &format!("Historical note {i}: {}", "example ".repeat(5_600)),
        )
        .await;
        h.settle(&id).await;
    }
    id
}

/// What a request the mock got comes to, as it counts.
fn counted(req: &Value) -> u64 {
    (req.to_string().len() / 4) as u64
}

fn near(a: u64, b: u64, share: f64) -> bool {
    (a as f64 - b as f64).abs() <= b as f64 * share
}

async fn until(what: &str, mut done: impl AsyncFnMut() -> bool) {
    for _ in 0..300 {
        if done().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never happened: {what}");
}

// ---- the meter ---------------------------------------------------------------------

#[tokio::test]
async fn a_switch_says_nothing_and_the_meter_is_the_new_models_both_ways() {
    let h = harness_with(vec![], "").await;
    // `big` counts twice what the mock does: that is its own way of counting.
    h.mock
        .state
        .counts
        .lock()
        .insert("big".into(), (2.0, u64::MAX));
    let id = long_chat(&h, "own/big", 6).await;
    let on_big = h.info(&id).await.context;
    assert_eq!(on_big.window, 600_000);
    let sent = counted(h.mock.agent_requests().last().unwrap());
    assert!(near(on_big.tokens, sent * 2, 0.05), "{on_big:?} for {sent}");

    let small = switch(&h, &id, "own/small").await;
    assert_eq!(small.window, 32_000);
    assert_eq!(small.source.as_deref(), Some("estimated"));
    // Counted for this model: `big`'s ratio stays with `big`.
    assert!(near(small.tokens, sent, 0.25), "{small:?} for {sent}");

    let huge = switch(&h, &id, "own/huge").await;
    assert_eq!(huge.window, 1_000_000);
    assert!(near(huge.tokens, sent, 0.25), "{huge:?} for {sent}");

    let back = switch(&h, &id, "own/big").await;
    assert_eq!(back.window, 600_000);
    assert!(
        near(back.tokens, on_big.tokens, 0.25),
        "{back:?} after {on_big:?}"
    );
    assert!(
        !h.entries(&id)
            .await
            .iter()
            .any(|e| matches!(e.body, EntryBody::Notice { .. })),
        "a switch has nothing to say"
    );
}

#[tokio::test]
async fn the_answer_to_a_switch_does_not_wait_for_a_long_chat_to_be_read() {
    let h = harness_with(vec![], "").await;
    let id = long_chat(&h, "own/big", 8).await;
    let started = std::time::Instant::now();
    let small = switch(&h, &id, "own/small").await;
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
    // Whichever count came back, it is of this chat and for this model.
    let sent = counted(h.mock.agent_requests().last().unwrap());
    assert!(near(small.tokens, sent, 0.35), "{small:?} for {sent}");
}

#[tokio::test]
async fn a_model_switched_during_a_turn_is_counted_when_the_turn_ends() {
    let h = harness_with(vec![], "").await;
    h.mock
        .state
        .counts
        .lock()
        .insert("big".into(), (2.4, u64::MAX));
    let id = long_chat(&h, "own/big", 3).await;
    h.mock
        .push(Reply::Slow(Duration::from_millis(600), "Slowly.".into()));
    h.send(&id, "One more thing.").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    switch(&h, &id, "own/huge").await;
    h.settle(&id).await;
    let sent = counted(h.mock.agent_requests().last().unwrap());
    until("the chat is counted for the new model", async || {
        let c = h.info(&id).await.context;
        c.window == 1_000_000 && near(c.tokens, sent, 0.25)
    })
    .await;
}

#[tokio::test]
async fn a_model_picked_instead_of_waiting_for_a_usage_limit_answers_at_once() {
    let limit = json!({"error": {"type": "usage_limit_reached", "message": "Limit reached", "resets_in_seconds": 3600}});
    let h = harness_with(
        vec![
            Reply::HttpJsonError(429, limit),
            Reply::Text("Here I am.".into()),
        ],
        "permission = \"auto\"",
    )
    .await;
    let id = create(&h, "far/big").await;
    h.send(&id, "Hello?").await;
    until("it waits for the limit", async || {
        warnings(&h, &id).await.iter().any(|w| w.contains("resets"))
    })
    .await;
    switch(&h, &id, "far/huge").await;
    h.settle(&id).await;
    let asked: Vec<_> = h.mock.agent_requests();
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[1]["model"], "huge");
    assert_eq!(h.info(&id).await.status, SessionStatus::Idle);
}

#[tokio::test]
async fn a_model_picked_while_in_line_for_a_busy_server_answers_at_once() {
    let gate = std::sync::Arc::new(tokio::sync::Notify::new());
    let h = harness_on(
        1,
        vec![
            Reply::Gate("Slowly.".into(), gate.clone()),
            Reply::Text("Here I am.".into()),
        ],
        "",
    )
    .await;
    let first = create(&h, "own/big").await;
    h.send(&first, "Something long.").await;
    until("the server is busy", async || {
        h.mock.agent_requests().len() == 1
    })
    .await;
    let second = create(&h, "own/big").await;
    h.send(&second, "Hello?").await;
    until("the second chat waits in line", async || {
        h.info(&second).await.local_model_wait.is_some()
    })
    .await;
    switch(&h, &second, "far/huge").await;
    h.settle(&second).await;
    let info = h.info(&second).await;
    assert_eq!(info.status, SessionStatus::Idle);
    assert_eq!(info.local_model_wait, None);
    let asked = h.mock.agent_requests();
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[1]["model"], "huge");
    let first_is = h.info(&first).await.status;
    assert_eq!(
        first_is,
        SessionStatus::Running,
        "the other chat was let be"
    );
    gate.notify_one();
    h.settle(&first).await;
}

#[tokio::test]
async fn summarised_counts_since_this_model_took_over() {
    let h = harness_with(vec![], "").await;
    let id = long_chat(&h, "own/big", 4).await;
    ask(&h, "compact", json!({"session_id": id})).await.unwrap();
    h.settle(&id).await;
    assert_eq!(h.info(&id).await.context.compactions, 1);
    assert_eq!(switch(&h, &id, "own/huge").await.compactions, 0);
    ask(&h, "compact", json!({"session_id": id})).await.unwrap();
    h.settle(&id).await;
    assert!(h.info(&id).await.context.compactions <= 1);
}

// ---- it fits by itself -------------------------------------------------------------

#[tokio::test]
async fn an_over_full_chat_is_prepared_ahead_and_the_next_message_is_answered_at_once() {
    let h = harness_with(vec![], "").await;
    let id = long_chat(&h, "own/big", 8).await;
    h.mock.state.summary_delay_ms.store(400, Ordering::Relaxed);
    switch(&h, &id, "own/small").await;
    assert_eq!(h.mock.summary_requests(), 0, "the switch may not be final");
    until("the chat shows it is making room", async || {
        context(&h, &id).await["preparing"] == json!(true)
    })
    .await;
    assert_eq!(h.info(&id).await.status, SessionStatus::Idle);
    until("the room is there", async || {
        context(&h, &id).await.get("preparing").is_none()
    })
    .await;
    let ready = h.info(&id).await.context;
    assert!(ready.tokens < 26_000, "{ready:?}");
    let written = h.mock.summary_requests();
    assert!(written > 0);
    // Nothing is folded away before it is needed.
    assert_eq!(checkpoints(&h, &id).await, 0);

    h.mock.push(Reply::Text("Going on.".into()));
    h.send(&id, "Continue from those notes.").await;
    h.settle(&id).await;
    assert_eq!(h.mock.summary_requests(), written, "written once");
    assert_eq!(checkpoints(&h, &id).await, 1);
    let last = h.mock.agent_requests().pop().unwrap();
    assert_eq!(last["model"], "small");
    let messages = last["messages"].to_string();
    assert!(messages.contains("[Context checkpoint]"));
    assert!(messages.contains("Continue from those notes."));
    assert_eq!(h.info(&id).await.context.compactions, 1);
    assert_eq!(warnings(&h, &id).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_switch_undone_in_time_summarises_nothing() {
    let h = harness_with(vec![], "").await;
    let id = long_chat(&h, "own/big", 8).await;
    let before = h.mock.state.requests.lock().len();
    switch(&h, &id, "own/small").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    switch(&h, &id, "own/big").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(h.mock.state.requests.lock().len(), before);

    // And one undone while the checkpoint is being written keeps the chat.
    h.mock
        .state
        .summary_delay_ms
        .store(3_000, Ordering::Relaxed);
    switch(&h, &id, "own/small").await;
    until("the checkpoint is being written", async || {
        h.mock.summary_requests() > 0
    })
    .await;
    let back = switch(&h, &id, "own/big").await;
    assert!(back.tokens > 80_000, "{back:?}");
    assert!(context(&h, &id).await.get("preparing").is_none());
    let asked = h.mock.summary_requests();
    h.send(&id, "And now?").await;
    h.settle(&id).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(h.mock.summary_requests(), asked);
    assert_eq!(checkpoints(&h, &id).await, 0);
    let last = h.mock.agent_requests().pop().unwrap();
    assert!(last["messages"].to_string().contains("Historical note 0"));
}

#[tokio::test]
async fn a_hosted_model_is_asked_nothing_until_the_next_message() {
    // The chat's own model is hosted, then only the summariser is.
    for (utility, model) in [
        ("", "far/small"),
        ("[models]\nutility = \"far/huge\"", "own/small"),
    ] {
        let h = harness_with(vec![], utility).await;
        let id = long_chat(&h, "own/big", 8).await;
        let before = h.mock.state.requests.lock().len();
        switch(&h, &id, model).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(h.mock.state.requests.lock().len(), before, "{model}");
        assert!(context(&h, &id).await.get("preparing").is_none());

        h.mock.push(Reply::Text("Going on.".into()));
        h.send(&id, "Continue from those notes.").await;
        h.settle(&id).await;
        assert!(h.mock.summary_requests() > 0);
        assert_eq!(checkpoints(&h, &id).await, 1);
        let last = h.mock.agent_requests().pop().unwrap();
        assert_eq!(last["model"], "small");
        assert_eq!(warnings(&h, &id).await, Vec::<String>::new());
    }
}

#[tokio::test]
async fn a_chat_many_times_the_summarisers_window_goes_on_with_its_recent_part_whole() {
    // As estimated, and for a tokenizer that needs half as many again.
    for ratio in [1.0, 1.5] {
        let h = harness_with(vec![], "").await;
        let id = long_chat(&h, "own/big", 32).await;
        let full = h.info(&id).await.context.tokens;
        assert!(full > 340_000, "{full}");
        h.mock.push(Reply::Text("Short answer.".into()));
        h.send(&id, "The last word before the switch is MARIGOLD.")
            .await;
        h.settle(&id).await;
        h.mock
            .state
            .counts
            .lock()
            .insert("small".into(), (ratio, 32_000));
        switch(&h, &id, "own/small").await;
        h.mock.push(Reply::Text("Here is the answer.".into()));
        h.send(&id, "Continue from those notes.").await;
        h.settle(&id).await;
        let entries = h.entries(&id).await;
        let said = entries.iter().rev().find_map(|e| match &e.body {
            EntryBody::Assistant { content, error, .. } => Some((format!("{content:?}"), error)),
            _ => None,
        });
        let (said, error) = said.unwrap();
        assert!(said.contains("Here is the answer."), "{ratio}: {said}");
        assert!(error.is_none());
        assert!(checkpoints(&h, &id).await >= 1);
        let last = h.mock.agent_requests().pop().unwrap()["messages"].to_string();
        for kept in ["MARIGOLD", "Short answer.", "Continue from those notes."] {
            assert!(last.contains(kept), "{ratio}: {kept} is gone");
        }
        assert_eq!(warnings(&h, &id).await, Vec::<String>::new(), "{ratio}");
        // Nothing left the stored chat.
        for i in 0..32 {
            let note = format!("Historical note {i}: ");
            assert!(entries.iter().any(|e| matches!(&e.body,
                EntryBody::User { content, .. } if plain_text(content).starts_with(&note))));
        }
    }
}

#[tokio::test]
async fn a_failed_summariser_is_replaced_by_the_chats_own_model() {
    let h = harness_with(vec![], "[models]\nutility = \"own/huge\"").await;
    *h.mock.state.summaries_fail.lock() = vec!["huge".into()];
    let go_on = async |id: &str| {
        h.mock.push(Reply::Text("Going on.".into()));
        h.send(id, "Continue from those notes.").await;
        h.settle(id).await;
        assert_eq!(checkpoints(&h, id).await, 1);
        let last = h.mock.agent_requests().pop().unwrap();
        assert_eq!(last["model"], "small");
        last["messages"].to_string()
    };
    let id = long_chat(&h, "own/big", 8).await;
    switch(&h, &id, "far/small").await;
    let sent = go_on(&id).await;
    assert!(sent.contains("marker-XYZ"), "its own model's summary");
    assert_eq!(warnings(&h, &id).await, Vec::<String>::new());

    // Neither can: a rough list, and the chat says so once.
    h.mock.state.summaries_fail.lock().push("small".into());
    let id = long_chat(&h, "own/big", 8).await;
    switch(&h, &id, "far/small").await;
    let sent = go_on(&id).await;
    assert!(!sent.contains("marker-XYZ"));
    assert_eq!(
        warnings(&h, &id).await,
        [
            "The older part of this chat couldn't be summarised, so the agent only has a rough outline of it. The chat itself is complete."
        ]
    );
}

/// Written ahead there, it would hold up every other chat for as long as it
/// takes.
#[tokio::test]
async fn a_switch_takes_no_turn_of_a_server_that_answers_one_at_a_time() {
    let h = harness_on(1, vec![], "").await;
    let id = long_chat(&h, "far/big", 8).await;
    let before = h.mock.state.requests.lock().len();
    switch(&h, &id, "own/small").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(h.mock.state.requests.lock().len(), before);
    assert!(context(&h, &id).await.get("preparing").is_none());
    h.mock.push(Reply::Text("Going on.".into()));
    h.send(&id, "Continue from those notes.").await;
    h.settle(&id).await;
    assert_eq!(checkpoints(&h, &id).await, 1);
    let last = h.mock.agent_requests().pop().unwrap();
    assert!(last["messages"].to_string().contains("marker-XYZ"));
}

#[tokio::test]
async fn switching_back_while_the_message_waits_for_a_summary_keeps_the_chat_whole() {
    // Written for the message, and ahead of it.
    for (small, ahead) in [("far/small", false), ("own/small", true)] {
        let h = harness_with(vec![], "").await;
        let id = long_chat(&h, "own/big", 8).await;
        h.mock
            .state
            .summary_delay_ms
            .store(6_000, Ordering::Relaxed);
        switch(&h, &id, small).await;
        let being_written = async || h.mock.summary_requests() > 0;
        if ahead {
            until("it is written ahead", being_written).await;
        }
        h.mock.push(Reply::Text("Answer.".into()));
        h.send(&id, "And now?").await;
        until("the message waits for it", async || {
            being_written().await && h.info(&id).await.status == SessionStatus::Compacting
        })
        .await;
        let started = std::time::Instant::now();
        switch(&h, &id, "own/big").await;
        h.settle(&id).await;
        assert!(started.elapsed() < Duration::from_secs(4), "{small}");
        let last = h.mock.agent_requests().pop().unwrap();
        assert_eq!(last["model"], "big", "{small}");
        let sent = last["messages"].to_string();
        assert!(sent.contains("Historical note 0: example"), "{small}");
        assert!(sent.contains("And now?"), "{small}");
        assert_eq!(checkpoints(&h, &id).await, 0, "{small}");
        assert_eq!(warnings(&h, &id).await, Vec::<String>::new(), "{small}");
    }
}

#[tokio::test]
async fn a_summary_the_user_asked_for_is_kept_on_another_model() {
    let h = harness_with(vec![], "").await;
    let id = long_chat(&h, "own/big", 8).await;
    h.mock.state.summary_delay_ms.store(500, Ordering::Relaxed);
    ask(&h, "compact", json!({"session_id": id})).await.unwrap();
    until("it is being written", async || {
        h.mock.summary_requests() > 0
    })
    .await;
    switch(&h, &id, "own/huge").await;
    h.settle(&id).await;
    assert_eq!(checkpoints(&h, &id).await, 1);
}

#[tokio::test]
async fn stop_and_deleting_the_chat_end_a_summary_written_ahead() {
    let h = harness_with(vec![], "").await;
    h.mock
        .state
        .summary_delay_ms
        .store(1_500, Ordering::Relaxed);
    for method in ["abort", "delete_session"] {
        let id = long_chat(&h, "own/big", 8).await;
        let before = h.mock.summary_requests();
        switch(&h, &id, "own/small").await;
        until("the chat is making room", async || {
            context(&h, &id).await["preparing"] == json!(true) && h.mock.summary_requests() > before
        })
        .await;
        ask(&h, method, json!({"session_id": id})).await.unwrap();
        if method == "abort" {
            assert!(context(&h, &id).await.get("preparing").is_none());
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        let done = h.mock.state.summaries_done.load(Ordering::Relaxed);
        assert_eq!(done, 0, "{method}");
        assert_eq!(h.mock.summary_requests(), before + 1, "{method}");
    }
}

#[tokio::test]
async fn a_message_longer_than_the_model_can_read_is_said_plainly() {
    let h = harness_with(vec![], "").await;
    let counts = ("small".into(), (1.0, 32_000));
    h.mock.state.counts.lock().extend([counts]);
    let id = create(&h, "own/small").await;
    h.send(&id, &"example ".repeat(60_000)).await;
    h.settle(&id).await;
    let said = warnings(&h, &id).await;
    assert_eq!(said.len(), 1, "{said:?}");
    let tokens: u64 = said[0]
        .strip_prefix("One message in this chat is too long for Pocket model: it takes about ")
        .and_then(|s| s.strip_suffix("k tokens, and the model can read 32k."))
        .unwrap_or_else(|| panic!("{said:?}"))
        .parse()
        .unwrap();
    assert!(near(tokens, 120, 0.2), "{tokens}");
}

// ---- room and replies --------------------------------------------------------------

#[tokio::test]
async fn an_own_server_uses_its_whole_window_and_a_hosted_model_the_users_choice() {
    let h = harness_with(vec![], "").await;
    let own = create(&h, "own/huge").await;
    assert_eq!(h.info(&own).await.context.window, 1_000_000);
    let far = create(&h, "far/huge").await;
    assert_eq!(h.info(&far).await.context.window, 262_144);

    let room = async |provider: &str| {
        let v = ask(&h, "list_providers", json!({"refresh": false}))
            .await
            .unwrap();
        let p = v
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == provider)
            .unwrap();
        let m = p["models"].as_array().unwrap().iter();
        m.clone().find(|m| m["id"] == "huge").unwrap()["room"].clone()
    };
    assert_eq!(
        room("far").await,
        json!({"tokens": 262_144, "automatic": 262_144})
    );
    assert_eq!(
        room("own").await,
        json!({"tokens": 1_000_000, "automatic": 1_000_000, "reply": {"automatic": 131_072}})
    );

    let set = async |tokens: Value| {
        let params = json!({"provider": "far", "model": "huge", "tokens": tokens});
        ask(&h, "set_model_room", params).await
    };
    // Open chats follow at once, and it is kept as a setting of the model.
    set(json!(0)).await.unwrap();
    assert_eq!(h.info(&far).await.context.window, 1_000_000);
    assert_eq!(room("far").await["set"], json!(0));
    assert_eq!(room("far").await["tokens"], json!(1_000_000));
    let saved = std::fs::read_to_string(h.dir.path().join("config.toml")).unwrap();
    assert!(saved.contains("[tuning.\"far/huge\"]"), "{saved}");
    set(json!(500_000)).await.unwrap();
    assert_eq!(h.info(&far).await.context.window, 500_000);
    assert!(set(json!(100)).await.is_err());
    set(Value::Null).await.unwrap();
    assert_eq!(h.info(&far).await.context.window, 262_144);
    let saved = std::fs::read_to_string(h.dir.path().join("config.toml")).unwrap();
    assert!(!saved.contains("far/huge"), "{saved}");
}

#[tokio::test]
async fn the_reply_limit_fits_the_window_and_what_is_left_of_it() {
    let h = harness_with(vec![], "").await;
    for (model, limit) in [
        ("own/huge", 131_072),
        ("own/small", 8_000),
        ("own/stated", 2_000),
    ] {
        let id = create(&h, model).await;
        h.send(&id, "Hello.").await;
        h.settle(&id).await;
        let req = h.mock.agent_requests().pop().unwrap();
        assert_eq!(req["max_tokens"], json!(limit), "{model}");
    }
    // Hosted services have limits of their own.
    let far = create(&h, "far/huge").await;
    h.send(&far, "Hello.").await;
    h.settle(&far).await;
    let req = h.mock.agent_requests().pop().unwrap();
    assert!(req.get("max_tokens").is_none(), "{}", req["max_tokens"]);

    let set = async |provider: &str, tokens: Value| {
        let params = json!({"provider": provider, "model": "huge", "tokens": tokens});
        ask(&h, "set_model_reply", params).await
    };
    set("own", json!(500_000)).await.unwrap();
    assert!(set("far", json!(500_000)).await.is_err());
    // As long as the user wants, but never past the end of the window.
    let id = long_chat(&h, "own/huge", 45).await;
    let req = h.mock.agent_requests().pop().unwrap();
    let asked = req["max_tokens"].as_u64().unwrap();
    assert!(asked < 500_000, "{asked}");
    assert!(asked + counted(&req) <= 1_000_000, "{asked}");
    assert!(asked > 300_000, "{asked}");
    drop(id);
    set("own", Value::Null).await.unwrap();
    let id = create(&h, "own/huge").await;
    h.send(&id, "Hello.").await;
    h.settle(&id).await;
    let req = h.mock.agent_requests().pop().unwrap();
    assert_eq!(req["max_tokens"], json!(131_072));
}

fn cut(text: &str) -> Reply {
    Reply::Raw(vec![
        json!({"choices": [{"index": 0, "delta": {"content": text}}]}),
        json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "length"}]}),
    ])
}

fn cut_thinking() -> Reply {
    Reply::Raw(vec![
        json!({"choices": [{"index": 0, "delta": {"reasoning_content": "Let me think about it."}}]}),
        json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "length"}]}),
    ])
}

async fn answer(h: &Harness) -> (String, usize) {
    let id = create(h, "own/big").await;
    let before = h.mock.agent_requests().len();
    h.send(&id, "Write it all out.").await;
    h.settle(&id).await;
    (id, h.mock.agent_requests().len() - before)
}

#[tokio::test]
async fn a_long_answer_goes_on_by_itself_until_it_is_whole() {
    let h = harness_with(
        vec![
            cut("Part one, which opens the story, "),
            cut("part two, with all that happens in it, "),
            cut("part three, where it is all explained, "),
            Reply::Text("the end.".into()),
        ],
        "",
    )
    .await;
    let (id, asked) = answer(&h).await;
    assert_eq!(asked, 4);
    assert_eq!(warnings(&h, &id).await, Vec::<String>::new());

    // One that never ends stops, and says so once.
    for i in 0..12 {
        h.mock.push(cut(&piece(i)));
    }
    let (id, asked) = answer(&h).await;
    assert_eq!(asked, 5);
    let said = warnings(&h, &id).await;
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(said[0].contains("stops here unfinished"), "{said:?}");
    h.mock.clear();

    // One that starts over, or adds a word or two, is no progress.
    let long = "Here is the whole report, with every table and all of its notes. ".repeat(3);
    for again in [
        &|_| "I will now write the file. ".to_string(),
        &|i| format!("I will now write the file. ({i}) "),
        &|i| format!("{long}{}", piece(i)),
        &|i| format!("{i}..."),
    ] as [&dyn Fn(usize) -> String; 4]
    {
        for i in 0..6 {
            h.mock.push(cut(&again(i)));
        }
        let (id, asked) = answer(&h).await;
        assert_eq!(asked, 2, "{}", again(0));
        assert_eq!(warnings(&h, &id).await.len(), 1);
        h.mock.clear();
    }
}

/// Part `i` of a long text: each begins in its own way.
fn piece(i: usize) -> String {
    format!("{i} comes after what was said before it, and there is more. ")
}

/// Each reply there is paid for with the whole chat.
#[tokio::test]
async fn a_hosted_model_goes_on_twice_at_most() {
    let h = harness_with(vec![], "").await;
    for thinks in [false, true] {
        let id = create(&h, "far/big").await;
        for i in 0..8 {
            h.mock.push(if thinks && i % 2 == 1 {
                cut_thinking()
            } else {
                cut(&piece(i))
            });
        }
        let before = h.mock.agent_requests().len();
        h.send(&id, "Write it all out.").await;
        h.settle(&id).await;
        assert_eq!(h.mock.agent_requests().len() - before, 3, "{thinks}");
        assert_eq!(warnings(&h, &id).await.len(), 1);
        h.mock.clear();
    }
}

#[tokio::test]
async fn a_reply_that_only_thought_is_asked_for_the_answer() {
    let h = harness_with(
        vec![
            cut_thinking(),
            cut_thinking(),
            Reply::Text("The answer.".into()),
        ],
        "",
    )
    .await;
    let (id, asked) = answer(&h).await;
    assert_eq!(asked, 3);
    assert_eq!(warnings(&h, &id).await, Vec::<String>::new());
    for _ in 0..6 {
        h.mock.push(cut_thinking());
    }
    let (id, asked) = answer(&h).await;
    assert_eq!(asked, 3);
    assert_eq!(warnings(&h, &id).await.len(), 1);
}
