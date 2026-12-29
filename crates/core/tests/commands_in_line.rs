//! Commands in line for a free processor (the line itself: `tools/bash/queue.rs`). An agent's call waits for its
//! command's turn or leaves it waiting as a job. Either way it starts by itself and once, by the rules of the moment
//! it starts in, and the wait is no time of its own. (What a restart does to them: `restart.rs`.)

// (Only a debug build can be told that no processor is free.)
#![cfg(debug_assertions)]

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_proto::*;

const WAITS: &str = "Waiting for a free processor";

/// A chat on a computer where no processor is free until `h.free()`.
async fn full(script: Vec<Reply>) -> (Harness, String) {
    let h = harness(script, 100_000).await;
    h.engine.no_free_processor_for_test(true);
    let id = h.session().await.id;
    (h, id)
}

fn free(h: &Harness) {
    h.engine.no_free_processor_for_test(false);
}

fn bash(args: Value) -> Reply {
    Reply::Tools(vec![("bash".into(), args)])
}

fn job(args: Value) -> (String, Value) {
    ("job".into(), args)
}

fn text(t: &str) -> Reply {
    Reply::Text(t.into())
}

/// How often the command has run: each run writes a line.
fn runs(h: &Harness) -> usize {
    std::fs::read_to_string(h.work.join("ran.txt")).map_or(0, |t| t.lines().count())
}

async fn until(what: &str, mut is: impl AsyncFnMut() -> bool) {
    for _ in 0..200 {
        if is().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

/// Long enough for a command that may start to have run.
async fn a_while() {
    tokio::time::sleep(Duration::from_millis(1500)).await;
}

async fn results(h: &Harness, id: &str) -> Vec<(String, bool, String)> {
    tool_results(&h.entries(id).await)
}

/// The job the chat's first command waits as.
async fn waiting_job(h: &Harness, id: &str) -> String {
    let out = results(h, id).await.remove(0);
    assert!(!out.1, "{out:?}");
    assert!(
        out.2.contains("No processor is free for this yet")
            && out.2.contains("don't start it again"),
        "{out:?}"
    );
    out.2.split('`').nth(1).unwrap().to_string()
}

async fn stop(h: &Harness, request: Request) {
    h.engine.handle(request, None).await.unwrap();
}

#[tokio::test]
async fn a_call_waits_for_its_turn_and_that_is_no_time_of_the_commands() {
    // The command may take a second, and waits for more than two.
    let (h, id) = full(vec![
        bash(json!({"command": "echo one >> ran.txt; sleep 0.3; echo done", "timeout": 1})),
        text("Done."),
    ])
    .await;
    h.send(&id, "Run it").await;
    until("it says what it waits for", async || {
        h.info(&id).await.waiting.as_deref() == Some(WAITS)
    })
    .await;
    assert_eq!(runs(&h), 0);
    free(&h);
    h.settle(&id).await;
    assert_eq!(runs(&h), 1);
    assert_eq!(h.info(&id).await.waiting, None);
    let entries = h.entries(&id).await;
    let out = &tool_results(&entries)[0];
    assert!(
        out.2.contains("done") && out.2.contains("[exit 0"),
        "{out:?}"
    );
    let took = entries.iter().find_map(|e| match &e.body {
        EntryBody::ToolResult { details, .. } => details.as_ref()?["duration_ms"].as_u64(),
        _ => None,
    });
    assert!(took.is_some_and(|ms| ms < 1500), "{took:?} ms");
}

#[tokio::test]
async fn in_the_background_it_waits_as_a_job_and_starts_by_itself() {
    let (h, id) = full(vec![
        bash(json!({"command": "echo one >> ran.txt; echo up", "background": true})),
        text("It waits."),
    ])
    .await;
    h.send(&id, "Start it").await;
    h.settle(&id).await;
    let name = waiting_job(&h, &id).await;
    // The chat is idle, and still has something in the background.
    let info = h.info(&id).await;
    assert_eq!((info.status, info.waiting), (SessionStatus::Idle, None));
    assert_eq!(info.background_jobs, Some(1));
    h.mock.push(Reply::Tools(vec![
        job(json!({"action": "list"})),
        job(json!({"action": "output", "id": name})),
        job(json!({"action": "wait", "id": name, "timeout": 1})),
    ]));
    h.mock.push(text("Not yet."));
    h.send(&id, "And?").await;
    h.settle(&id).await;
    for out in &results(&h, &id).await[1..] {
        assert!(out.2.contains("waiting for a free processor"), "{out:?}");
        assert!(!out.1, "{out:?}");
    }
    assert_eq!(runs(&h), 0);

    free(&h);
    until("it runs", async || runs(&h) == 1).await;
    until("it has ended", async || {
        h.info(&id).await.background_jobs.unwrap_or(0) == 0
    })
    .await;
    h.mock.push(Reply::Tools(vec![job(
        json!({"action": "wait", "id": name}),
    )]));
    h.mock.push(text("It ran."));
    h.send(&id, "And now?").await;
    h.settle(&id).await;
    let out = results(&h, &id).await.pop().unwrap();
    assert!(out.2.contains("up") && out.2.contains("[exit 0"), "{out:?}");
    assert_eq!(runs(&h), 1);
}

#[tokio::test]
async fn one_that_is_killed_or_stopped_while_it_waits_never_starts() {
    for everything in [false, true] {
        let (h, id) = full(vec![
            bash(json!({"command": "echo one >> ran.txt", "background": true})),
            text("It waits."),
        ])
        .await;
        h.send(&id, "Start it").await;
        h.settle(&id).await;
        let name = waiting_job(&h, &id).await;
        if everything {
            let session_id = id.clone();
            stop(&h, Request::Abort { session_id }).await;
        } else {
            h.mock.push(Reply::Tools(vec![
                job(json!({"action": "kill", "id": name})),
                job(json!({"action": "list"})),
            ]));
            h.mock.push(text("Killed."));
            h.send(&id, "Forget it").await;
            h.settle(&id).await;
            let out = results(&h, &id).await;
            assert!(out[1].2.contains("It doesn't start any more"), "{out:?}");
            assert!(out[2].2.contains("No background jobs"), "{out:?}");
        }
        until("nothing is left", async || {
            h.info(&id).await.background_jobs.unwrap_or(0) == 0
        })
        .await;
        free(&h);
        a_while().await;
        assert_eq!(runs(&h), 0, "everything: {everything}");
    }
}

#[tokio::test]
async fn stop_ends_the_wait_of_a_call() {
    let (h, id) = full(vec![bash(json!({"command": "echo one >> ran.txt"}))]).await;
    h.send(&id, "Run it").await;
    until("it waits", async || h.info(&id).await.waiting.is_some()).await;
    let session_id = id.clone();
    stop(&h, Request::AbortTurn { session_id }).await;
    h.settle(&id).await;
    assert_eq!(h.info(&id).await.waiting, None);
    free(&h);
    a_while().await;
    assert_eq!(runs(&h), 0);
}

/// The user's word comes first: the agent reads it at once, and its command goes on waiting.
#[tokio::test]
async fn the_users_word_ends_the_wait_but_not_the_place_in_line() {
    for stopped in [false, true] {
        let (h, id) = full(vec![bash(json!({"command": "echo one >> ran.txt"}))]).await;
        h.send(&id, "Run it").await;
        until("it waits", async || h.info(&id).await.waiting.is_some()).await;
        h.mock.push(if stopped {
            Reply::Hang("I read it, and".into())
        } else {
            text("I read it.")
        });
        let steer = Request::Send {
            client_id: None,
            voice: None,
            session_id: id.clone(),
            content: vec![ContentPart::text("By the way")],
            delivery: Delivery::Steer,
            attachments: Vec::new(),
        };
        h.engine.handle(steer, None).await.unwrap();
        until("the agent has read it", async || {
            h.mock.agent_requests().len() == 2
        })
        .await;
        let asked = h.mock.agent_requests()[1].to_string();
        assert!(
            asked.contains("read and answer it first") && asked.contains("By the way"),
            "{asked}"
        );
        waiting_job(&h, &id).await;
        if stopped {
            // It belongs to the turn that asked for it: a Stop there ends it too.
            let session_id = id.clone();
            stop(&h, Request::AbortTurn { session_id }).await;
        }
        h.settle(&id).await;
        free(&h);
        a_while().await;
        assert_eq!(runs(&h), usize::from(!stopped));
    }
}

/// Minutes may pass before it starts, and the rules may be others then.
#[tokio::test]
async fn it_starts_by_what_the_chat_may_do_then() {
    let (h, id) = full(vec![
        bash(json!({"command": "echo one >> ran.txt", "background": true})),
        text("It waits."),
    ])
    .await;
    h.send(&id, "Start it").await;
    h.settle(&id).await;
    let name = waiting_job(&h, &id).await;
    let read_only = Request::UpdateSession {
        session_id: id.clone(),
        title: None,
        model: None,
        thinking: None,
        permission: Some(PermissionMode::ReadOnly),
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    };
    h.engine.handle(read_only, None).await.unwrap();
    free(&h);
    until("it is over", async || {
        h.info(&id).await.background_jobs.unwrap_or(0) == 0
    })
    .await;
    assert_eq!(runs(&h), 0);
    h.mock.push(Reply::Tools(vec![job(
        json!({"action": "output", "id": name}),
    )]));
    h.mock.push(text("It may not."));
    h.send(&id, "And?").await;
    h.settle(&id).await;
    let out = results(&h, &id).await.pop().unwrap();
    assert!(out.2.contains("[not started: "), "{out:?}");
}

/// Nor does it start if it would have to ask by then, and that is what it says: here the folder it deletes has come
/// meanwhile, and nothing about the chat is new.
#[tokio::test]
async fn one_that_would_have_to_ask_by_then_says_so() {
    let (h, id) = full(vec![
        bash(json!({"command": "rm -rf notes; echo one >> ran.txt", "background": true})),
        text("It waits."),
    ])
    .await;
    h.send(&id, "Start it").await;
    h.settle(&id).await;
    let name = waiting_job(&h, &id).await;
    std::fs::create_dir(h.work.join("notes")).unwrap();
    free(&h);
    until("it is over", async || {
        h.info(&id).await.background_jobs.unwrap_or(0) == 0
    })
    .await;
    assert_eq!(runs(&h), 0);
    assert!(h.work.join("notes").exists());
    h.mock.push(Reply::Tools(vec![job(
        json!({"action": "output", "id": name}),
    )]));
    h.mock.push(text("It has to ask."));
    h.send(&id, "And?").await;
    h.settle(&id).await;
    let out = results(&h, &id).await.pop().unwrap();
    assert!(
        out.2
            .contains("[not started: it needs the user's permission now"),
        "{out:?}"
    );
}

/// The same for one whose call waits with it: nothing that came meanwhile is deleted unasked.
#[tokio::test]
async fn one_that_waited_in_its_call_says_so_too() {
    let (h, id) = full(vec![
        bash(json!({"command": "rm -rf notes; echo one >> ran.txt"})),
        text("It has to ask."),
    ])
    .await;
    h.send(&id, "Start it").await;
    until("it waits", async || {
        h.info(&id).await.waiting.as_deref() == Some(WAITS)
    })
    .await;
    std::fs::create_dir(h.work.join("notes")).unwrap();
    free(&h);
    h.settle(&id).await;
    assert!(h.work.join("notes").exists());
    assert_eq!(runs(&h), 0);
    let out = results(&h, &id).await.pop().unwrap();
    assert!(
        out.2
            .contains("Not started: it needs the user's permission now"),
        "{out:?}"
    );
}

/// A helper's command waits like its chat's, and says so there.
#[tokio::test]
async fn a_helpers_command_waits_too() {
    let (h, id) = full(vec![
        Reply::Tools(vec![(
            "agent".into(),
            json!({"wait": true, "tasks": [{"name": "count", "prompt": "<COUNT>"}]}),
        )]),
        text("Seven, says the helper."),
    ])
    .await;
    h.mock
        .route("<COUNT>", bash(json!({"command": "echo one >> ran.txt"})));
    h.mock.route("<COUNT>", text("There are seven."));
    h.send(&id, "Have it counted").await;
    until("the helper says what it waits for", async || {
        let helpers = h.engine.store().children_of(&id).unwrap();
        match helpers.first() {
            Some(helper) => h.info(&helper.id).await.waiting.as_deref() == Some(WAITS),
            None => false,
        }
    })
    .await;
    assert_eq!(runs(&h), 0);
    free(&h);
    h.settle(&id).await;
    assert_eq!(runs(&h), 1);
    let out = results(&h, &id).await;
    assert!(out[0].2.contains("There are seven."), "{out:?}");
}
