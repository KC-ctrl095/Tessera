//! A command that goes on in the background is seen, told and stopped: its
//! chat names it, its step goes on and says how it ended, and the person can
//! stop it alone.
#![cfg(unix)]

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_core::Engine;
use tessera_proto::*;

/// Prints a line, and another once the file `go` is there; then it ends with
/// `code`.
fn goes_on(code: i32) -> Value {
    json!({
        "command": format!(
            "echo first line; until [ -e go ]; do sleep 0.05; done; echo last line; exit {code}"
        ),
        "description": "Build the planner",
        "background": true,
    })
}

async fn snapshot(engine: &Engine, id: &str) -> SessionSnapshot {
    let request = Request::GetSession {
        session_id: id.into(),
        since_seq: None,
    };
    serde_json::from_value(engine.handle(request, None).await.unwrap()).unwrap()
}

async fn until(what: &str, mut is: impl AsyncFnMut() -> bool) {
    let waits = async {
        while !is().await {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let ended = tokio::time::timeout(Duration::from_secs(15), waits).await;
    ended.unwrap_or_else(|_| panic!("never: {what}"));
}

/// What each step of the chat says beside its text, by call.
async fn steps(engine: &Engine, id: &str) -> Vec<(String, String, Value)> {
    let entries = snapshot(engine, id).await.entries;
    let results = entries.into_iter().filter_map(|e| match e.body {
        EntryBody::ToolResult {
            call_id,
            content,
            details,
            ..
        } => Some((call_id, plain_text(&content), details.unwrap_or_default())),
        _ => None,
    });
    results.collect()
}

async fn stop(engine: &Engine, id: &str, call: &str) -> bool {
    let request = Request::StopCommand {
        session_id: id.into(),
        call_id: call.into(),
    };
    engine.handle(request, None).await.unwrap() == json!(true)
}

async fn notifications(engine: &Engine) -> Vec<UserNotification> {
    let all = engine.handle(Request::ListNotifications, None).await;
    serde_json::from_value(all.unwrap()).unwrap()
}

#[tokio::test]
async fn the_chat_names_what_goes_on_and_its_step_says_how_it_ended() {
    for code in [0, 3] {
        let h = harness(
            vec![
                Reply::Tools(vec![("bash".into(), goes_on(code))]),
                Reply::Text("It builds.".into()),
            ],
            100_000,
        )
        .await;
        let chat = h.session().await;
        let mut events = h.engine.subscribe();
        h.send(&chat.id, "Build it").await;
        h.settle(&chat.id).await;

        let now = snapshot(&h.engine, &chat.id).await;
        assert_eq!(now.info.status, SessionStatus::Idle);
        let (call, said, details) = steps(&h.engine, &chat.id).await.remove(0);
        assert_eq!(details["background"], true);
        let [command] = &now.info.commands[..] else {
            panic!("{:?}", now.info.commands);
        };
        assert_eq!(
            (&*command.what, &command.call_id),
            ("Build the planner", &call)
        );
        assert!(command.since > 0 && !command.waits);
        until("its first line is there", async || {
            let shown = snapshot(&h.engine, &chat.id).await.background;
            shown
                .iter()
                .any(|c| c.call_id == call && c.output == "first line\n")
        })
        .await;

        std::fs::write(h.work.join("go"), "").unwrap();
        until("it is over", async || {
            h.info(&chat.id).await.commands.is_empty()
        })
        .await;
        let (_, after, details) = steps(&h.engine, &chat.id).await.remove(0);
        assert_eq!(after, said, "what the agent read of it stays");
        assert_eq!(details["background"], false);
        assert_eq!(details["went_on"], true);
        assert_eq!(details["exit_code"], code);
        assert_eq!(details["failed"], code != 0);
        assert_eq!(details["output"], "first line\nlast line");
        assert!(details["duration_ms"].as_u64().unwrap() > 0);

        // Its output came as of any call, and the end of it as a changed step.
        let (mut printed, mut changed) = (String::new(), 0);
        while let Ok(event) = events.try_recv() {
            match event {
                Event::ToolOutput { call_id, chunk, .. } if call_id == call => printed += &chunk,
                Event::EntriesChanged { entries, .. } => changed += entries.len(),
                _ => {}
            }
        }
        assert_eq!((&*printed, changed), ("first line\nlast line\n", 1));

        let now = h.info(&chat.id).await.now;
        let waits = notifications(&h.engine).await;
        let [news] = &waits[..] else {
            panic!("{waits:?}");
        };
        assert_eq!((&*news.kind, news.quiet), ("finished", true));
        if code == 0 {
            assert!(
                now.ended.starts_with("Build the planner finished, "),
                "{now:?}"
            );
            assert!(now.stopped.is_empty() && news.title == now.ended);
            // The chat counts as new until the person was in it. Its line in
            // its own window stays.
            let done = now.done.expect("news");
            assert_eq!(json!(done.took), details["duration_ms"]);
            let seen = Request::SeenNotifications {
                ids: vec![],
                session_id: Some(chat.id.clone()),
            };
            h.engine.handle(seen, None).await.unwrap();
            let seen = h.info(&chat.id).await.now;
            assert!(seen.done.is_none() && seen.ended == now.ended, "{seen:?}");
        } else {
            assert_eq!(now.stopped, "Build the planner failed, exit 3");
            assert!(now.ended.is_empty() && news.title == now.stopped);
        }
        // The next message is what the chat is about then.
        h.mock.push(Reply::Text("Good.".into()));
        h.send(&chat.id, "Thanks").await;
        h.settle(&chat.id).await;
        let now = h.info(&chat.id).await.now;
        assert!(now.ended.is_empty() && now.stopped.is_empty(), "{now:?}");
    }
}

#[tokio::test]
async fn one_command_is_stopped_alone_and_the_agent_hears_of_it() {
    let other =
        json!({"command": "sleep 30", "description": "Watch the tests", "background": true});
    let h = harness(
        vec![
            Reply::Tools(vec![("bash".into(), goes_on(0)), ("bash".into(), other)]),
            Reply::Text("Both run.".into()),
        ],
        100_000,
    )
    .await;
    let chat = h.session().await;
    h.send(&chat.id, "Build it, and watch").await;
    h.settle(&chat.id).await;
    assert_eq!(h.info(&chat.id).await.commands.len(), 2);
    let call = steps(&h.engine, &chat.id).await[0].0.clone();
    let shown = snapshot(&h.engine, &chat.id).await.entries.len();
    let told = notifications(&h.engine).await;

    assert!(stop(&h.engine, &chat.id, &call).await);
    until("the other one goes on alone", async || {
        let left = h.info(&chat.id).await.commands;
        left.len() == 1 && left[0].what == "Watch the tests"
    })
    .await;
    let details = steps(&h.engine, &chat.id).await[0].2.clone();
    assert_eq!(details["stopped"], true);
    assert_eq!(details["by"], "person");
    assert_eq!(details["failed"], false);
    assert_eq!(details["exit_code"], Value::Null);
    assert_eq!(details["output"], "first line");
    assert!(!stop(&h.engine, &chat.id, &call).await, "it has ended");
    assert!(!stop(&h.engine, &chat.id, "no-such-call").await);

    // It is no news to the person, nothing starts, and nothing is shown.
    let now = h.info(&chat.id).await;
    assert_eq!(now.status, SessionStatus::Idle);
    assert!(now.now.ended.is_empty() && now.now.stopped.is_empty());
    assert_eq!(notifications(&h.engine).await, told);
    assert_eq!(snapshot(&h.engine, &chat.id).await.entries.len(), shown);
    assert_eq!(h.mock.agent_requests().len(), 2);

    // The agent reads it with the next message.
    h.mock.push(Reply::Text("Then not.".into()));
    h.send(&chat.id, "And now?").await;
    h.settle(&chat.id).await;
    let request = h.mock.agent_requests().last().unwrap().to_string();
    assert!(
        request.contains("The user stopped this command, not your work"),
        "{request}"
    );

    // "Stop everything" is theirs too, and the step says so.
    let everything = Request::AbortAll {
        session_id: chat.id.clone(),
    };
    h.engine.handle(everything, None).await.unwrap();
    until("nothing runs", async || {
        h.info(&chat.id).await.commands.is_empty()
    })
    .await;
    let details = steps(&h.engine, &chat.id).await[1].2.clone();
    assert_eq!(
        (&details["stopped"], &details["by"]),
        (&json!(true), &json!("person"))
    );
}

#[tokio::test]
async fn a_command_a_turn_waits_for_is_stopped_and_the_turn_goes_on() {
    let waits = json!({"command": "echo began; sleep 30", "description": "Build the planner"});
    let h = harness(
        vec![
            Reply::Tools(vec![("bash".into(), waits)]),
            Reply::Text("Without it, then.".into()),
        ],
        100_000,
    )
    .await;
    let chat = h.session().await;
    h.send(&chat.id, "Build it").await;
    let mut call = String::new();
    until("it runs", async || {
        let streaming = snapshot(&h.engine, &chat.id).await.streaming;
        let tools = streaming.map(|s| s.running_tools).unwrap_or_default();
        let its = tools.iter().find(|t| t.output.contains("began"));
        call = its.map(|t| t.call_id.clone()).unwrap_or_default();
        !call.is_empty()
    })
    .await;
    assert!(
        h.info(&chat.id).await.commands.is_empty(),
        "a turn waits for it"
    );
    assert!(stop(&h.engine, &chat.id, &call).await);
    h.settle(&chat.id).await;
    let (_, said, details) = steps(&h.engine, &chat.id).await.remove(0);
    assert!(said.contains("began"), "{said}");
    assert!(
        said.contains("The user stopped this command, not your work"),
        "{said}"
    );
    assert_eq!(
        (&details["stopped"], &details["by"]),
        (&json!(true), &json!("person"))
    );
    let last = snapshot(&h.engine, &chat.id).await.entries.pop().unwrap();
    assert!(matches!(&last.body, EntryBody::Assistant { content, .. }
        if format!("{content:?}").contains("Without it, then.")));
}
