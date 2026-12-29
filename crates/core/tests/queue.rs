//! The queue above the composer: messages waiting for a busy agent, and how
//! they reach it (after the turn or at its next step).

mod common;

use std::time::{Duration, Instant};

use common::*;
use serde_json::json;
use tessera_proto::*;
use tokio::sync::broadcast::Receiver;

fn user_texts(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::User {
                content,
                author: None,
            } => Some(plain_text(content)),
            _ => None,
        })
        .collect()
}

/// Every queue the session's clients were told about so far, in order.
fn queues(events: &mut Receiver<Event>, sid: &str) -> Vec<Vec<QueuedMessage>> {
    let mut out = Vec::new();
    while let Ok(e) = events.try_recv() {
        if let Event::QueueChanged { session_id, queued } = e
            && session_id == sid
        {
            out.push(queued);
        }
    }
    out
}

/// Wait until the user's messages in the transcript begin with `want`.
async fn wait_for_users<const N: usize>(h: &Harness, sid: &str, want: [&str; N]) {
    let start = Instant::now();
    loop {
        if user_texts(&h.entries(sid).await).starts_with(&want.map(String::from)) {
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "never saw {want:?}: {:?}",
            user_texts(&h.entries(sid).await)
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn queued_now(h: &Harness, sid: &str) -> Vec<QueuedMessage> {
    let v = h
        .engine
        .handle(
            Request::GetSession {
                session_id: sid.into(),
                since_seq: Some(u64::MAX),
            },
            None,
        )
        .await
        .unwrap();
    serde_json::from_value::<SessionSnapshot>(v).unwrap().queued
}

async fn send_as(h: &Harness, sid: &str, text: &str, delivery: Delivery) {
    h.engine
        .handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: sid.into(),
                content: vec![ContentPart::text(text)],
                delivery,
                attachments: Vec::new(),
            },
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn queue_actions_from_another_device_keep_their_message_after_positions_change() {
    for method in ["steer_queued", "interrupt_queued"] {
        let h = harness(
            vec![
                Reply::Hang("Still working".into()),
                Reply::Hang("Still working after handoff".into()),
            ],
            100_000,
        )
        .await;
        let s = h.session().await;
        let mut events = h.engine.subscribe();
        h.send(&s.id, "Start").await;
        wait_for_partial(&h, &s.id, &mut events).await;
        for text in ["First", "Send me", "Remove me", "Keep me"] {
            send_as(&h, &s.id, text, Delivery::FollowUp).await;
        }
        let shown = queued_now(&h, &s.id).await;
        assert_eq!(shown.len(), 4);
        // A second device removes the first card after the first device read its queue.
        let action = |method: &str, index: usize, use_id: bool| {
            let mut params = json!({ "session_id": s.id, "index": index });
            if use_id {
                params["id"] = json!(shown[index].edit_id.as_ref().unwrap());
            }
            serde_json::from_value(json!({ "method": method, "params": params })).unwrap()
        };
        h.engine
            .handle(action("dequeue", 0, false), Some("other-device"))
            .await
            .unwrap();
        h.engine
            .handle(action(method, 1, true), Some("first-device"))
            .await
            .unwrap();
        let steers = method == "steer_queued";
        // Both go into the turn that runs; neither stops it.
        assert!(
            queues(&mut events, &s.id).iter().any(|q| q
                .first()
                .is_some_and(|card| card.edit_id == shown[1].edit_id
                    && card.steer
                    && !card.interrupt))
        );
        if !steers {
            wait_for_users(&h, &s.id, ["Start", "Send me"]).await;
        }
        h.engine
            .handle(action("dequeue", 2, true), Some("first-device"))
            .await
            .unwrap();
        for method in ["dequeue", method] {
            let err = h
                .engine
                .handle(action(method, 0, true), Some("first-device"))
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::NotFound);
        }
        let now = queued_now(&h, &s.id).await;
        let keep = if steers {
            vec![&shown[1].edit_id, &shown[3].edit_id]
        } else {
            vec![&shown[3].edit_id]
        };
        assert_eq!(
            now.iter().map(|card| &card.edit_id).collect::<Vec<_>>(),
            keep
        );
        h.engine
            .handle(Request::Abort { session_id: s.id }, None)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_follow_up_leaves_the_queue_as_soon_as_it_is_delivered() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_millis(500), "first".into()),
            Reply::Slow(Duration::from_millis(1500), "second".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "one").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    send_as(&h, &s.id, "maybe something greek", Delivery::FollowUp).await;
    let told = queues(&mut events, &s.id);
    assert!(
        told.last().is_some_and(|q| q.len() == 1 && !q[0].steer),
        "{told:?}"
    );

    // The first reply ends and the follow-up starts the next one.
    wait_for_users(&h, &s.id, ["one", "maybe something greek"]).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Running);
    // Clients that only listen (no reload) drop its card too.
    let told = queues(&mut events, &s.id);
    assert_eq!(told.last(), Some(&Vec::new()), "{told:?}");
    assert!(queued_now(&h, &s.id).await.is_empty());
    h.settle(&s.id).await;
}

#[tokio::test]
async fn a_queued_message_comes_whole_for_editing_and_keeps_its_attachments() {
    use base64::Engine as _;
    let h = harness(
        vec![
            Reply::Slow(Duration::from_millis(600), "first".into()),
            Reply::Text("second".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "one").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let long = format!("{}\nand a second line", "a long message ".repeat(30));
    h.engine
        .handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: s.id.clone(),
                content: vec![ContentPart::text(&long)],
                delivery: Delivery::Auto,
                attachments: vec![Attachment {
                    name: "notes.txt".into(),
                    mime: "text/plain".into(),
                    data: base64::engine::general_purpose::STANDARD.encode(b"the file's text"),
                }],
            },
            None,
        )
        .await
        .unwrap();
    // The whole of what they typed (not a one-line preview), the file counted.
    let q = queued_now(&h, &s.id).await;
    assert_eq!(q.len(), 1, "{q:?}");
    assert_eq!(q[0].text, long.trim());
    assert_eq!(q[0].attachments, 1);

    // Editing replaces what they typed and keeps the file.
    h.engine
        .handle(
            Request::EditQueued {
                session_id: s.id.clone(),
                index: 0,
                text: "shorter now".into(),
                attachments: None,
            },
            None,
        )
        .await
        .unwrap();
    let q = queued_now(&h, &s.id).await;
    assert_eq!((q[0].text.as_str(), q[0].attachments), ("shorter now", 1));
    // Emptied, it is just the file; a message with nothing left can't be.
    h.engine
        .handle(
            Request::EditQueued {
                session_id: s.id.clone(),
                index: 0,
                text: "  ".into(),
                attachments: None,
            },
            None,
        )
        .await
        .unwrap();
    let q = queued_now(&h, &s.id).await;
    assert_eq!((q[0].text.as_str(), q[0].attachments), ("", 1));
    h.settle(&s.id).await;
    let users = user_texts(&h.entries(&s.id).await);
    assert!(
        users[1].starts_with("[Attached file: notes.txt"),
        "{users:?}"
    );
}

fn last_reply(entries: &[Entry]) -> String {
    entries
        .iter()
        .rev()
        .find_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<String>(),
            ),
            _ => None,
        })
        .unwrap_or_default()
}

/// Each reply's text, with how it ended.
fn replies(entries: &[Entry]) -> Vec<(String, StopReason)> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Assistant { stop, .. } => Some((last_reply(std::slice::from_ref(e)), *stop)),
            _ => None,
        })
        .collect()
}

/// Wait until the model has been asked `n` times.
async fn asked(h: &Harness, n: usize) -> Vec<serde_json::Value> {
    tokio::time::timeout(Duration::from_secs(10), async {
        while h.mock.agent_requests().len() < n {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("the model was not asked {n} times"));
    h.mock.agent_requests()
}

async fn interrupt_queued(h: &Harness, sid: &str, index: u32) {
    h.engine
        .handle(
            Request::InterruptQueued {
                session_id: sid.into(),
                index,
                id: None,
            },
            None,
        )
        .await
        .unwrap();
}

async fn steer_queued(h: &Harness, sid: &str, index: u32) {
    h.engine
        .handle(
            Request::SteerQueued {
                session_id: sid.into(),
                index,
                id: None,
            },
            None,
        )
        .await
        .unwrap();
}

async fn wait_for_partial(h: &Harness, sid: &str, events: &mut Receiver<Event>) {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::StreamDelta { session_id, .. } = events.recv().await.unwrap()
                && session_id == sid
            {
                break;
            }
        }
    })
    .await
    .expect("model streamed the first part of its reply");
    assert_eq!(h.mock.agent_requests().len(), 1);
}

#[tokio::test]
async fn legacy_auto_waits_until_after_the_current_turn() {
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let h = harness(
        vec![
            Reply::Gate("First part".into(), release.clone()),
            Reply::Text("I saw the update".into()),
            Reply::Text("Done with the follow-up".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "Start the work").await;
    wait_for_partial(&h, &s.id, &mut events).await;
    h.send(&s.id, "Older app follow-up").await;
    send_as(&h, &s.id, "Next step update", Delivery::Steer).await;
    let q = queued_now(&h, &s.id).await;
    assert_eq!(q.len(), 2);
    assert_eq!(q[1].text, "Older app follow-up");
    assert!(!q[1].steer && !q[1].interrupt);
    release.notify_one();
    h.settle(&s.id).await;
    let reqs = h.mock.agent_requests();
    assert_eq!(reqs.len(), 3);
    let next = reqs[1]["messages"].to_string();
    assert!(
        next.contains("Next step update") && !next.contains("Older app follow-up"),
        "{next}"
    );
    assert!(
        reqs[2]["messages"]
            .to_string()
            .contains("Older app follow-up")
    );
}

/// "Read now" (and the Send now of an older app, which stopped the turn):
/// the sentence it writes ends, what it had said stays, and the turn goes
/// on with this message alone.
#[tokio::test]
async fn read_now_ends_the_sentence_and_goes_on_with_only_that_message() {
    for queued in [false, true] {
        let h = harness(
            vec![
                Reply::Hang("Here is the partial reply".into()),
                Reply::Hang("Starting the next turn".into()),
            ],
            100_000,
        )
        .await;
        let s = h.session().await;
        let mut events = h.engine.subscribe();
        h.send(&s.id, "Start the work").await;
        wait_for_partial(&h, &s.id, &mut events).await;
        h.send(&s.id, "First waiting card").await;
        h.send(&s.id, "Second waiting card").await;
        if queued {
            h.send(&s.id, "Send this now").await;
            interrupt_queued(&h, &s.id, 2).await;
        } else {
            send_as(&h, &s.id, "Send this now", Delivery::Interrupt).await;
        }
        tokio::time::timeout(Duration::from_secs(8), async {
            while h.mock.agent_requests().len() < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("it was read at once");
        assert!(queues(&mut events, &s.id).iter().any(|rows| {
            rows.first()
                .is_some_and(|q| q.steer && !q.interrupt && q.text == "Send this now")
        }));
        let entries = h.entries(&s.id).await;
        assert_eq!(user_texts(&entries), ["Start the work", "Send this now"]);
        // It isn't the end of the turn, and says so.
        assert_eq!(
            replies(&entries),
            [("Here is the partial reply".to_string(), StopReason::ToolUse)]
        );
        assert_eq!(h.info(&s.id).await.status, SessionStatus::Running);
        let reqs = h.mock.agent_requests();
        let next = reqs[1]["messages"].to_string();
        let expected = [
            "Here is the partial reply",
            "[Mid-turn update]",
            "Send this now",
        ];
        assert!(
            expected
                .map(|x| next.find(x).expect(x))
                .windows(2)
                .all(|w| w[0] < w[1])
                && !next.contains("waiting card"),
            "{next}"
        );
        assert_eq!(
            queued_now(&h, &s.id)
                .await
                .iter()
                .map(|q| q.text.as_str())
                .collect::<Vec<_>>(),
            ["First waiting card", "Second waiting card"]
        );
        h.engine
            .handle(
                Request::AbortTurn {
                    session_id: s.id.clone(),
                },
                None,
            )
            .await
            .unwrap();
        h.settle(&s.id).await;
    }
}

/// What the user says while the model only thinks, or hasn't begun to
/// answer, is read within seconds: the thought gives way and the turn goes
/// on. A thought that is nearly done has its moment to end by itself.
#[tokio::test]
async fn a_thought_gives_way_to_the_users_message() {
    for (case, first) in [
        (
            "thinking",
            Reply::HangAfter(json!({"reasoning_content": "Let me work this out"})),
        ),
        (
            "no answer yet",
            Reply::Slow(Duration::from_secs(30), "never".into()),
        ),
    ] {
        let h = harness(vec![first, Reply::Text("I read it.".into())], 100_000).await;
        let s = h.session().await;
        h.send(&s.id, "Start").await;
        asked(&h, 1).await;
        let mut events = h.engine.subscribe();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let sent = Instant::now();
        send_as(&h, &s.id, "Use staging", Delivery::Steer).await;
        // A second one sent right after comes along.
        send_as(&h, &s.id, "And no benchmarks", Delivery::Steer).await;
        let next = asked(&h, 2).await[1]["messages"].to_string();
        let took = sent.elapsed();
        assert!(
            took > Duration::from_millis(1200) && took < Duration::from_secs(6),
            "{case}: {took:?}"
        );
        h.settle(&s.id).await;
        assert!(
            next.contains("[Mid-turn update]")
                && next.contains("Use staging")
                && next.contains("And no benchmarks")
                && !next.contains("work this out"),
            "{case}: {next}"
        );
        let entries = h.entries(&s.id).await;
        assert_eq!(
            user_texts(&entries),
            ["Start", "Use staging", "And no benchmarks"]
        );
        // Nothing was stopped, and nothing says so.
        assert_eq!(
            replies(&entries),
            [("I read it.".to_string(), StopReason::Stop)],
            "{case}"
        );
        assert!(
            !entries
                .iter()
                .any(|e| matches!(e.body, EntryBody::Notice { .. })),
            "{case}: {entries:?}"
        );
        assert!(queued_now(&h, &s.id).await.is_empty());
        assert_eq!(h.mock.agent_requests().len(), 2, "{case}");
        let mut idle = 0;
        while let Ok(e) = events.try_recv() {
            idle += usize::from(matches!(&e, Event::SessionUpdated { session }
                if session.id == s.id && session.status == SessionStatus::Idle));
        }
        assert!(idle <= 1, "{case}: one turn, idle only at its end");
    }
}

/// What it already writes is finished first, an answer and a call alike,
/// however long that takes. "Read now" is for not waiting: half a call is
/// dropped with it, and never run.
#[tokio::test]
async fn an_answer_or_a_call_is_finished_before_a_message_is_read() {
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let h = harness(
        vec![
            Reply::Gate("The first half".into(), release.clone()),
            Reply::Text("I read it.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "Start").await;
    wait_for_partial(&h, &s.id, &mut events).await;
    send_as(&h, &s.id, "Use staging", Delivery::Steer).await;
    // Longer than a thought is given.
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(h.mock.agent_requests().len(), 1, "the sentence was cut");
    assert_eq!(queued_now(&h, &s.id).await.len(), 1);
    release.notify_one();
    h.settle(&s.id).await;
    assert_eq!(
        replies(&h.entries(&s.id).await),
        [
            ("The first half".to_string(), StopReason::Stop),
            ("I read it.".to_string(), StopReason::Stop)
        ]
    );

    let half = json!({"tool_calls": [{"index": 0, "id": "call_half", "type": "function",
        "function": {"name": "bash", "arguments": "{\"command\": \"touch half-"}}]});
    let h = harness(
        vec![Reply::HangAfter(half), Reply::Text("I read it.".into())],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "Start").await;
    wait_for_partial(&h, &s.id, &mut events).await;
    send_as(&h, &s.id, "Use staging", Delivery::Steer).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(h.mock.agent_requests().len(), 1, "the call was cut");
    interrupt_queued(&h, &s.id, 0).await;
    asked(&h, 2).await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(
        replies(&entries),
        [("I read it.".to_string(), StopReason::Stop)]
    );
    assert!(tool_results(&entries).is_empty(), "{entries:?}");
    assert_eq!(user_texts(&entries), ["Start", "Use staging"]);
}

#[tokio::test]
async fn legacy_interrupt_starts_a_turn_when_idle() {
    let h = harness(vec![Reply::Text("ok".into())], 100_000).await;
    let s = h.session().await;
    send_as(&h, &s.id, "Start from idle", Delivery::Interrupt).await;
    h.settle(&s.id).await;
    assert_eq!(user_texts(&h.entries(&s.id).await), ["Start from idle"]);
    assert_eq!(last_reply(&h.entries(&s.id).await), "ok");
    assert!(queued_now(&h, &s.id).await.is_empty());
}

#[tokio::test]
async fn quick_updates_share_the_step_after_a_slow_tool() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command": "sleep 1; echo finished-tool"}),
            )]),
            Reply::Text("I read the updates.".into()),
            Reply::Text("Now the follow-up.".into()),
        ],
        100_000,
        "[security]\nsandbox = 'off'\ndefault_permission = 'auto'\n",
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "start").await;
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::ToolStarted {
                session_id, name, ..
            } = events.recv().await.unwrap()
                && session_id == s.id
                && name == "bash"
            {
                break;
            }
        }
    })
    .await
    .expect("slow tool started");
    send_as(&h, &s.id, "update one", Delivery::Steer).await;
    send_as(&h, &s.id, "update two", Delivery::Steer).await;
    send_as(&h, &s.id, "update three", Delivery::FollowUp).await;
    steer_queued(&h, &s.id, 2).await;
    send_as(&h, &s.id, "later", Delivery::FollowUp).await;
    let q = queued_now(&h, &s.id).await;
    assert_eq!(
        q.iter()
            .map(|m| (m.text.as_str(), m.steer, m.interrupt))
            .collect::<Vec<_>>(),
        [
            ("update one", true, false),
            ("update two", true, false),
            ("update three", true, false),
            ("later", false, false)
        ]
    );
    assert_eq!(user_texts(&h.entries(&s.id).await), ["start"]);
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let result = tool_results(&entries);
    assert_eq!(result.len(), 1);
    assert!(
        !result[0].1 && result[0].2.contains("finished-tool"),
        "{result:?}"
    );
    assert_eq!(
        user_texts(&entries),
        ["start", "update one", "update two", "update three", "later"]
    );
    assert!(!entries.iter().any(|e| matches!(
        e.body,
        EntryBody::Assistant {
            stop: StopReason::Aborted,
            ..
        }
    )));
    let reqs = h.mock.agent_requests();
    assert_eq!(reqs.len(), 3);
    let seen = reqs[1]["messages"].to_string();
    let expected = [
        "finished-tool",
        "[Mid-turn update]",
        "update one",
        "update two",
        "update three",
    ];
    assert!(
        expected
            .map(|x| seen.find(x).expect(x))
            .windows(2)
            .all(|w| w[0] < w[1]),
        "{seen}"
    );
    assert!(!seen.contains("\"later\""), "{seen}");
    assert!(queued_now(&h, &s.id).await.is_empty());
}

/// A reply may hold several calls, one after the other. A message sent during
/// the first reaches the agent as fast as in a reply with one: the command
/// goes on as a job, what comes after it isn't started, and the model is
/// asked again. (Before, the second command held the message to its end.)
#[tokio::test]
async fn a_message_during_the_first_call_of_a_reply_does_not_wait_for_the_others() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![
                ("bash".into(), json!({"command": "sleep 20; echo first"})),
                (
                    "bash".into(),
                    json!({"command": "touch second-ran; sleep 20"}),
                ),
                ("read".into(), json!({"path": "notes.md"})),
            ]),
            Reply::Text("Staging it is.".into()),
        ],
        100_000,
        "[security]\nsandbox = 'off'\ndefault_permission = 'auto'\n",
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "deploy it").await;
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::ToolStarted { session_id, .. } = events.recv().await.unwrap()
                && session_id == s.id
            {
                break;
            }
        }
    })
    .await
    .expect("the first command started");
    let said = Instant::now();
    h.steer(&s.id, "use staging").await;
    tokio::time::timeout(Duration::from_secs(10), h.settle(&s.id))
        .await
        .expect("the message waited for the other calls");
    assert!(said.elapsed() < Duration::from_secs(8), "{said:?}");
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert_eq!(results.len(), 3, "every call has its result: {results:?}");
    assert!(
        !results[0].1 && results[0].2.contains("continues as background job"),
        "{results:?}"
    );
    let not_run = "Not executed: the user sent a message before this call began.";
    for (_, is_error, text) in &results[1..] {
        assert!(*is_error && text.starts_with(not_run), "{results:?}");
    }
    assert!(!h.work.join("second-ran").exists(), "it was not started");
    // The clock of the work begins again with the message, in the lists as on
    // the line under it.
    let wrote = entries
        .iter()
        .rfind(|e| matches!(&e.body, EntryBody::User { author: None, .. }));
    let mut since = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let Event::SessionUpdated { session } = event {
            since.extend(session.now.since);
        }
    }
    let wrote = wrote.expect("the message is in the chat").ts;
    assert!(since.contains(&wrote), "{wrote}: {since:?}");
    // The chat shows them as not run, not as failed.
    for e in &entries {
        if let EntryBody::ToolResult {
            is_error: true,
            details,
            ..
        } = &e.body
        {
            assert_eq!(
                *details,
                Some(json!({"stopped": true, "not_run": true})),
                "{e:?}"
            );
        }
    }
    let asked = h.mock.agent_requests();
    assert_eq!(asked.len(), 2);
    let next = asked[1]["messages"].to_string();
    assert!(
        next.rfind("Not executed: ").unwrap() < next.find("use staging").unwrap(),
        "{next}"
    );
    assert_eq!(last_reply(&entries), "Staging it is.");
}

/// A chat that asks first, at work on "deploy it": its model calls `touch
/// approved` once the gate opens. What it saw of its approvals comes with it.
async fn deploys() -> (
    Harness,
    SessionInfo,
    std::sync::Arc<tokio::sync::Notify>,
    Receiver<Event>,
) {
    let call = std::sync::Arc::new(tokio::sync::Notify::new());
    let h = harness(
        vec![
            Reply::GatedTools(
                vec![("bash".into(), json!({"command": "touch approved"}))],
                call.clone(),
            ),
            Reply::Text("Staging it is.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let asks =
        json!({"method": "update_session", "params": {"session_id": s.id, "permission": "ask"}});
    h.engine
        .handle(serde_json::from_value(asks).unwrap(), None)
        .await
        .unwrap();
    let events = h.engine.subscribe();
    h.send(&s.id, "deploy it").await;
    (h, s, call, events)
}

async fn the_approval(events: &mut Receiver<Event>) -> ApprovalRequest {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
                return request;
            }
        }
    })
    .await
    .expect("the approval")
}

/// How the approvals ended, and that no other one opened.
fn answers(events: &mut Receiver<Event>) -> Vec<ApprovalDecision> {
    let mut answers = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            Event::ApprovalRequested { request, .. } => panic!("another one: {request:?}"),
            Event::ApprovalResolved { decision, .. } => answers.push(decision),
            _ => {}
        }
    }
    answers
}

const WROTE: &str = "Not done yet: the user wrote in the chat instead of answering. Read their message \
    first. What they asked for before still stands unless it says otherwise: then make this call again.";

/// Writing in the chat instead of pressing a button answers an approval too,
/// and never with a yes: its card closes, nothing of it runs, and the agent
/// reads the message at once. (Before, the message lay under the card, for
/// up to an hour.)
#[tokio::test]
async fn a_message_closes_the_approval_and_nothing_of_it_runs() {
    let (h, s, call, mut events) = deploys().await;
    call.notify_one();
    the_approval(&mut events).await;
    h.steer(&s.id, "no, use staging").await;
    tokio::time::timeout(Duration::from_secs(10), h.settle(&s.id))
        .await
        .expect("the message waited for the approval");
    assert_eq!(answers(&mut events), [ApprovalDecision::Deny]);
    assert!(!h.work.join("approved").exists(), "it ran");
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert_eq!(results.len(), 1, "{results:?}");
    assert!(results[0].1 && results[0].2 == WROTE, "{results:?}");
    assert_eq!(user_texts(&entries), ["deploy it", "no, use staging"]);
    assert_eq!(last_reply(&entries), "Staging it is.");
    assert_eq!(h.mock.agent_requests().len(), 2);
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Idle);
}

/// One sent before the card opened says nothing about it, and what was asked
/// for is not lost for it: the card opens and stays, and the message is read
/// with what comes of the call. "Read now" reads it at once: that closes the
/// card like a new message. (Before, the call was refused unseen.)
#[tokio::test]
async fn a_message_sent_before_an_approval_opened_does_not_answer_it() {
    for read_now in [false, true] {
        let (h, s, call, mut events) = deploys().await;
        // It is asked without the message, which comes while it answers.
        while h.mock.agent_requests().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        h.steer(&s.id, "and remember plum").await;
        call.notify_one();
        let request = the_approval(&mut events).await;
        // Longer than a card takes to notice a message.
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(answers(&mut events), [], "closed for an earlier message");
        assert!(
            !h.work.join("approved").exists(),
            "a message allows nothing"
        );
        if read_now {
            interrupt_queued(&h, &s.id, 0).await;
        } else {
            h.engine
                .handle(
                    Request::RespondApproval {
                        session_id: s.id.clone(),
                        request_id: request.id,
                        decision: ApprovalDecision::Allow,
                    },
                    None,
                )
                .await
                .unwrap();
        }
        h.settle(&s.id).await;
        let answer = if read_now {
            ApprovalDecision::Deny
        } else {
            ApprovalDecision::Allow
        };
        assert_eq!(answers(&mut events), [answer]);
        assert_eq!(h.work.join("approved").exists(), !read_now);
        let entries = h.entries(&s.id).await;
        let results = tool_results(&entries);
        assert_eq!(results.len(), 1, "{results:?}");
        assert_eq!(results[0].1, read_now, "{results:?}");
        assert_eq!(results[0].2 == WROTE, read_now, "{results:?}");
        assert_eq!(user_texts(&entries), ["deploy it", "and remember plum"]);
        // Read with the result, in the very next request.
        let asked = h.mock.agent_requests();
        assert_eq!(asked.len(), 2);
        let next = asked[1]["messages"].to_string();
        assert!(
            next.rfind("\"tool\"").unwrap() < next.find("and remember plum").unwrap(),
            "{next}"
        );
        assert_eq!(h.info(&s.id).await.status, SessionStatus::Idle);
    }
}

/// While an approval is open it is the person's turn. The result says for how
/// long, and the running turn's clock is told meanwhile: the apps take both
/// off the time it worked.
#[tokio::test]
async fn the_time_an_approval_was_open_is_told_apart_from_the_work() {
    let h = harness(
        vec![
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command": "sleep 0.3; echo built"}),
            )]),
            Reply::Text("Built.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let asks =
        json!({"method": "update_session", "params": {"session_id": s.id, "permission": "ask"}});
    h.engine
        .handle(serde_json::from_value(asks).unwrap(), None)
        .await
        .unwrap();
    let mut events = h.engine.subscribe();
    h.send(&s.id, "build it").await;
    let request = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
                break request;
            }
        }
    })
    .await
    .expect("the approval");
    tokio::time::sleep(Duration::from_millis(1300)).await;
    h.engine
        .handle(
            Request::RespondApproval {
                session_id: s.id.clone(),
                request_id: request.id,
                decision: ApprovalDecision::Allow,
            },
            None,
        )
        .await
        .unwrap();
    h.settle(&s.id).await;
    let mut clocks = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let Event::SessionUpdated { session } = event {
            clocks.push((session.status, session.waited_ms, session.now.since));
        }
    }
    let waited = |ms: u64| (1300..5000).contains(&ms);
    assert!(
        clocks
            .iter()
            .any(|(status, ms, _)| *status == SessionStatus::Running && waited(*ms)),
        "{clocks:?}"
    );
    // One clock: what the lists count from has moved by the same time, to the
    // end of the turn.
    let began = h.entries(&s.id).await[0].ts;
    let answered = clocks.iter().rposition(|(_, ms, _)| *ms > 0).unwrap();
    for (_, ms, since) in &clocks[..=answered] {
        let apart = since.expect("the chat works") - (began + ms);
        assert!(apart < 300, "{apart} ms: {clocks:?}");
    }
    assert_eq!(
        h.info(&s.id).await.waited_ms,
        0,
        "over: the next one counts anew"
    );
    let details = h
        .entries(&s.id)
        .await
        .into_iter()
        .find_map(|e| match e.body {
            EntryBody::ToolResult { details, .. } => details,
            _ => None,
        })
        .unwrap();
    assert!(
        waited(details["waited_ms"].as_u64().unwrap_or_default()),
        "{details}"
    );
    assert!(details["duration_ms"].as_u64().unwrap() < 1300, "{details}");
}

/// The "current direction" note speaks for the user's own words only.
/// What else reached the step (here a goal note; a helper's report or a
/// wake the same way) comes before it, never under the user's authority.
#[tokio::test]
async fn the_mid_turn_note_covers_only_the_users_own_words() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command": "sleep 1; echo finished-tool"}),
            )]),
            Reply::Text("I read the update.".into()),
        ],
        100_000,
        "[security]\nsandbox = 'off'\ndefault_permission = 'auto'\n",
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "start").await;
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Event::ToolStarted { session_id, .. } = events.recv().await.unwrap()
                && session_id == s.id
            {
                break;
            }
        }
    })
    .await
    .expect("slow tool started");
    h.engine
        .handle(
            Request::SetGoal {
                session_id: s.id.clone(),
                goal: "Ship the release".into(),
                start: false,
                client_id: None,
            },
            None,
        )
        .await
        .unwrap();
    send_as(&h, &s.id, "update one", Delivery::Steer).await;
    h.settle(&s.id).await;
    let reqs = h.mock.agent_requests();
    let seen = reqs[1]["messages"].to_string();
    let expected = [
        "finished-tool",
        "[The user set the goal",
        "[Mid-turn update]",
        "update one",
    ];
    assert!(
        expected
            .map(|x| seen.find(x).expect(x))
            .windows(2)
            .all(|w| w[0] < w[1]),
        "{seen}"
    );
    assert_eq!(seen.matches("[Mid-turn update]").count(), 1, "{seen}");
}

#[tokio::test]
async fn send_now_on_an_idle_chat_starts_a_turn_with_that_message() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_secs(30), "never".into()),
            Reply::Text("ok".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "one").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    h.send(&s.id, "two").await;
    h.engine
        .handle(
            Request::Abort {
                session_id: s.id.clone(),
            },
            None,
        )
        .await
        .unwrap();
    h.settle(&s.id).await;
    // Stop keeps the queue.
    assert_eq!(queued_now(&h, &s.id).await.len(), 1);
    interrupt_queued(&h, &s.id, 0).await;
    wait_for_users(&h, &s.id, ["one", "two"]).await;
    h.settle(&s.id).await;
    assert_eq!(last_reply(&h.entries(&s.id).await), "ok");
    assert!(queued_now(&h, &s.id).await.is_empty());
}

/// Somebody speaks while the agent works and presses Stop to be heard.
/// What they said for now starts the next turn at once, in order, as that
/// turn's own messages; nothing else has to be sent. (Before, Stop parked
/// both as cards and the chat went idle.) What was queued for after the
/// turn stays a card.
#[tokio::test]
async fn stop_hands_the_turn_to_what_the_user_said_for_now() {
    let h = harness(
        vec![
            // (A thought would give way to them by itself.)
            Reply::Hang("Still writing".into()),
            Reply::Slow(Duration::from_secs(30), "never either".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "one").await;
    wait_for_partial(&h, &s.id, &mut events).await;
    send_as(&h, &s.id, "two", Delivery::Steer).await;
    send_as(&h, &s.id, "steer it", Delivery::FollowUp).await;
    send_as(&h, &s.id, "for later", Delivery::FollowUp).await;
    let mut events = h.engine.subscribe();
    steer_queued(&h, &s.id, 1).await;
    // Both updates are still waiting for the end of the long reply.
    let mut accepted = None;
    while let Ok(event) = events.try_recv() {
        if let Event::QueueChanged { session_id, queued } = event
            && session_id == s.id
        {
            accepted = Some(queued);
        }
    }
    assert!(accepted.unwrap()[0].steer);
    let stop = || {
        h.engine.handle(
            Request::Abort {
                session_id: s.id.clone(),
            },
            None,
        )
    };
    stop().await.unwrap();
    // The next turn is under way with both, without another message.
    wait_for_users(&h, &s.id, ["one", "two", "steer it"]).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Running);
    let q = queued_now(&h, &s.id).await;
    let shown: Vec<_> = q
        .iter()
        .map(|m| (m.text.as_str(), m.steer, m.interrupt))
        .collect();
    assert_eq!(shown, [("for later", false, false)]);
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.mock.agent_requests().len() < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the turn for the user's words asked the model");
    let next = h.mock.agent_requests()[1]["messages"].to_string();
    assert!(
        next.find("\"two\"").unwrap() < next.find("\"steer it\"").unwrap(),
        "{next}"
    );
    assert!(
        !next.contains("[Mid-turn update]") && !next.contains("for later"),
        "they open the turn; nothing is an aside: {next}"
    );
    // That turn is an ordinary one: Stop stops it, and the card stays.
    stop().await.unwrap();
    h.settle(&s.id).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Idle);
    assert_eq!(
        user_texts(&h.entries(&s.id).await),
        ["one", "two", "steer it"]
    );
    assert_eq!(queued_now(&h, &s.id).await.len(), 1);
}

#[tokio::test]
async fn messages_sent_while_it_compacts_run_once_it_is_done() {
    // Enough history for a checkpoint.
    let big = |c: char| {
        Reply::Tools(vec![(
            "bash".into(),
            json!({"command": format!("python3 -c 'print(\"{c}\" * 20000)'")}),
        )])
    };
    let h = harness_agent(
        vec![
            big('a'),
            Reply::Text("one done".into()),
            big('b'),
            Reply::Text("two done".into()),
            Reply::Text("three done".into()),
        ],
        100_000,
        "[security]\nsandbox = 'off'\ndefault_permission = 'auto'\n",
    )
    .await;
    h.mock
        .state
        .summary_delay_ms
        .store(800, std::sync::atomic::Ordering::Relaxed);
    let s = h.session().await;
    h.send(&s.id, "one").await;
    h.settle(&s.id).await;
    h.send(&s.id, "two").await;
    h.settle(&s.id).await;
    h.engine
        .handle(
            Request::Compact {
                session_id: s.id.clone(),
                instructions: None,
            },
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Compacting);
    h.send(&s.id, "three").await;
    assert_eq!(queued_now(&h, &s.id).await.len(), 1);
    wait_for_users(&h, &s.id, ["one", "two", "three"]).await;
    h.settle(&s.id).await;
    assert_eq!(last_reply(&h.entries(&s.id).await), "three done");
    assert!(queued_now(&h, &s.id).await.is_empty());
}
