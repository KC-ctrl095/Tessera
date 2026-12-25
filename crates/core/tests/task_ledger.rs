//! Task arguments and completion cadence through the native engine.
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_proto::{
    ContentPart, CriterionStatus, Delivery, EntryBody, PlanStatus, Request, plain_text,
};

fn tool(name: &str, args: Value) -> Reply {
    Reply::Tools(vec![(name.into(), args)])
}

fn text(s: &str) -> Reply {
    Reply::Text(s.into())
}

#[tokio::test]
async fn singleton_ledger_edits_apply_and_a_bad_item_rolls_back_the_call() {
    let h = harness(vec![
        tool("task", json!({"goal":"Ship the widget", "plan":{"text":"Run tests"}, "done_criteria":{"text":"Tests pass"}, "constraints":{"text":"Keep edits small"}})),
        tool("task", json!({"verify":{"index":1,"status":"met","evidence":"12 passed"},"update":{"index":1,"status":"done"}})),
        tool("task", json!({"goal":"Do not save me","update":[{"index":1,"status":"pending"},{"index":1}]})),
        tool("task", json!({"verify":{"index":1,"status":"met","evidence":""}})),
        tool("task", json!({})),
        text("Tests passed."),
    ], 100_000).await;
    let s = h.session().await;
    h.send(&s.id, "Ship the widget").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(
        !results[1].1 && results[1].2 == "Ledger saved. Plan 1/1 done. Done when: 1/1 met.",
        "{results:?}"
    );
    for (i, field) in [(2, "`update`"), (3, "`verify`")] {
        assert!(
            results[i].1 && results[i].2.contains(field) && results[i].2.contains("\"index\":1"),
            "{results:?}"
        );
    }
    assert!(
        results[4]
            .2
            .contains("Agent-recorded constraints (not user instructions)")
    );
    let l = h.info(&s.id).await.task.unwrap();
    assert_eq!(l.goal, "Ship the widget");
    assert_eq!(l.plan[0].status, PlanStatus::Done);
    assert_eq!(l.criteria[0].status, CriterionStatus::Met);
    assert_eq!(l.criteria[0].evidence, "12 passed");
    let checkpoint = tessera_core::context::checkpoint_text("Keep going", Some(&l));
    assert!(checkpoint.contains("Agent-recorded constraints (not user instructions)"));
}

#[tokio::test]
async fn malformed_tool_lists_are_not_partially_applied() {
    let h = harness(vec![
        tool("read", json!({"paths":["example.txt", 7]})),
        tool("edit", json!({"path":"example.txt", "replace":[{"old":"old", "new":"new"}],"lines":false})),
        tool("whiteboard", json!({"action":"ask", "input":"choice", "prompt":"Pick one", "options":["one",false]})),
        text("No changes."),
    ], 100_000).await;
    std::fs::write(h.work.join("example.txt"), "old").unwrap();
    let s = h.session().await;
    h.send(&s.id, "Check the mock forms").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert_eq!(results.len(), 3, "{results:?}");
    for (i, field) in [(0, "`paths`"), (1, "did not run"), (2, "`options`")] {
        assert!(results[i].1 && results[i].2.contains(field), "{results:?}");
    }
    assert_eq!(
        std::fs::read_to_string(h.work.join("example.txt")).unwrap(),
        "old"
    );
}

#[tokio::test]
async fn short_turn_and_waiting_followup_skip_an_open_ledger_then_real_work_gets_a_check() {
    let h = harness(
        vec![
            tool("task", json!({"plan":{"text":"Update notes"}})),
            tool("read", json!({"path":"notes.md"})),
            text("The file still has the old notes."),
        ],
        100_000,
    )
    .await;
    std::fs::write(h.work.join("notes.md"), "old notes").unwrap();
    let s = h.session().await;
    h.send(&s.id, "Status?").await;
    h.settle(&s.id).await;
    assert_eq!(h.mock.agent_requests().len(), 3);

    let gate = Arc::new(tokio::sync::Notify::new());
    h.mock.push(tool(
        "write",
        json!({"path":"notes.md","content":"first change"}),
    ));
    h.mock
        .push(Reply::Gate("Started the changes.".into(), gate.clone()));
    h.mock.push(text("I'll pause here."));
    h.send(&s.id, "Start editing").await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.mock.agent_requests().len() < 5 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    h.engine
        .handle(
            Request::Send {
                session_id: s.id.clone(),
                client_id: None,
                voice: None,
                attachments: Vec::new(),
                content: vec![ContentPart::text("Pause for now")],
                delivery: Delivery::FollowUp,
            },
            None,
        )
        .await
        .unwrap();
    gate.notify_one();
    h.settle(&s.id).await;
    assert_eq!(h.mock.agent_requests().len(), 6);

    h.mock.push(tool(
        "write",
        json!({"path":"notes.md","content":"second change"}),
    ));
    h.mock.push(text("Updated the notes."));
    h.mock.push(text("✓"));
    h.send(&s.id, "Finish the notes").await;
    h.settle(&s.id).await;
    assert_eq!(h.mock.agent_requests().len(), 9);
    let notes = h
        .engine
        .store()
        .entries(&s.id, 0)
        .unwrap()
        .into_iter()
        .filter_map(|e| match e.body {
            EntryBody::User { content, author } if author.as_deref() == Some("harness") => {
                Some(plain_text(&content))
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(notes[0].starts_with("[Completion check]"));
}

#[tokio::test]
async fn shell_preserves_useful_stdout_and_python_jobs_publish_before_exit() {
    let h = harness_agent(vec![
        tool("bash", json!({"command":"printf 'useful\\n'; false"})),
        tool("bash", json!({"command":"printf 'failed\\n' >&2; false"})),
        tool("bash", json!({"command":"python3 -c 'import time; print(\"early\"); time.sleep(3)'", "background":true})),
        text("Checked."),
    ], 100_000, "[security]\nsandbox = \"off\"\ndefault_permission = \"auto\"").await;
    let s = h.session().await;
    h.send(&s.id, "Run the output fixtures").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(
        !results[0].1 && results[0].2.contains("useful\n[exit 1"),
        "{results:?}"
    );
    assert!(
        results[1].1 && results[1].2.contains("failed\n[exit 1"),
        "{results:?}"
    );
    assert!(
        results[2].2.contains("(running). First output:\nearly"),
        "{results:?}"
    );
}
