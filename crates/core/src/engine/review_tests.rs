//! Checks of the engine's guards that need no model and no running server.
use super::*;
use crate::tools::{Tool, ToolKind};
use std::sync::atomic::{AtomicUsize, Ordering};

struct FixtureTool {
    asks: bool,
    assessed: Arc<AtomicUsize>,
    ran: Arc<AtomicUsize>,
}
impl Tool for FixtureTool {
    fn name(&self) -> &'static str {
        "review_fixture"
    }
    fn description(&self) -> String {
        String::new()
    }
    fn schema(&self) -> Value {
        json!({})
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn assess(&self, _: &Value, _: &ToolCtx) -> Risk {
        self.assessed.fetch_add(1, Ordering::SeqCst);
        if self.asks {
            Risk::Ask {
                reason: "fixture action".into(),
                key: "fixture".into(),
            }
        } else {
            Risk::None
        }
    }
    fn run<'a>(&'a self, _: Value, _: &'a ToolCtx) -> futures::future::BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            self.ran.fetch_add(1, Ordering::SeqCst);
            ToolOutput::text("fixture result")
                .with_details(json!({"loop_refused":true,"loop_state":"supplied","other":1}))
        })
    }
}

#[tokio::test]
async fn loop_refusal_precedes_permission_and_tool_metadata_cannot_mark_progress() {
    let (engine, _dir, rt) = test_support::engine().await;
    {
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = engine.0.stops_here();
    }
    let assessed = Arc::new(AtomicUsize::new(0));
    let ran = Arc::new(AtomicUsize::new(0));
    let tool = Arc::new(FixtureTool {
        asks: true,
        assessed: assessed.clone(),
        ran: ran.clone(),
    });
    let cancel = CancellationToken::new();
    let out = engine
        .0
        .execute_tool_guarded(
            &rt,
            tool,
            "repeat",
            json!({}),
            0,
            &cancel,
            false,
            false,
            Some(loops::RepeatBlock {
                message: "Blocked repeat".into(),
                state: None,
            }),
            None,
        )
        .await;
    assert!(out.is_error);
    assert_eq!(out.details.unwrap()["loop_refused"], true);
    assert_eq!(assessed.load(Ordering::SeqCst), 0);
    assert_eq!(ran.load(Ordering::SeqCst), 0);
    assert!(engine.0.approvals.lock().is_empty());
    assert!(rt.st.lock().internal.allowed.is_empty());
    let tool = Arc::new(FixtureTool {
        asks: false,
        assessed,
        ran: ran.clone(),
    });
    let out = engine
        .0
        .execute_tool_ext(&rt, tool, "result", json!({}), 0, &cancel, false, false)
        .await;
    assert!(!out.is_error, "{}", plain_text(&out.content));
    let details = out.details.unwrap();
    assert!(details.get("loop_refused").is_none());
    assert!(details.get("loop_state").is_none());
    assert_eq!(details["other"], 1);
    assert_eq!(ran.load(Ordering::SeqCst), 1);
}

fn pending(shown: &str, acting: &str, age_minutes: u64) -> (Pending, oneshot::Receiver<Answer>) {
    let (tx, rx) = oneshot::channel();
    (
        Pending {
            shown_on: shown.into(),
            acting_on: acting.into(),
            request: ApprovalRequest {
                id: "card".into(),
                call_id: "call".into(),
                tool: "bash".into(),
                summary: "fixture action".into(),
                reason: "fixture".into(),
                arguments: json!({}),
                more: String::new(),
                covers: String::new(),
                covers_short: String::new(),
                helper: String::new(),
                folder: String::new(),
                once: false,
            },
            deadline: tokio::time::Instant::now() + approval::WAIT
                - std::time::Duration::from_secs(age_minutes * 60),
            tx,
            authority: None,
            grants: Vec::new(),
        },
        rx,
    )
}

#[tokio::test]
async fn sends_leave_own_and_helper_approvals_pending() {
    let (engine, _dir, parent) = test_support::engine().await;
    let work = tempfile::tempdir().unwrap();
    let cancel = {
        let mut st = parent.st.lock();
        st.info.cwd = work.path().display().to_string();
        st.running = true;
        st.install_cancel()
    };
    let child = engine.0.start_lock_order_test_child(&parent);
    let sid = parent.st.lock().info.id.clone();
    let cid = child.st.lock().info.id.clone();
    let (own, own_rx) = pending(&sid, &sid, 0);
    let (helper, helper_rx) = pending(&cid, &cid, 0);
    let (other, other_rx) = pending("other", "other", 0);
    engine.0.approvals.lock().extend([
        ("own".into(), own),
        ("helper".into(), helper),
        ("other".into(), other),
    ]);
    for delivery in [Delivery::Steer, Delivery::Interrupt] {
        engine
            .0
            .send(
                &sid,
                vec![ContentPart::text("Do the next task instead.")],
                delivery,
                vec![],
                false,
                None,
            )
            .unwrap();
    }
    for mut rx in [own_rx, helper_rx, other_rx] {
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
    }
    let st = parent.st.lock();
    assert!(st.running && !cancel.is_cancelled());
    // Both go into the turn that runs; neither answers a card.
    assert_eq!(st.steer.len(), 2);
    assert!(st.followups.is_empty() && st.send_now.is_empty());
}

#[tokio::test]
async fn old_cards_accept_only_one_time_allow_and_say_the_same_as_before() {
    let (engine, _dir, rt) = test_support::engine().await;
    let sid = rt.st.lock().info.id.clone();
    let (card, rx) = pending(&sid, &sid, 16);
    // Only what can be pressed changes: the words on a card stay as they are
    // while somebody reads them.
    let shown = card.shown_request();
    assert!(shown.once && shown.covers.is_empty());
    assert_eq!(shown.reason, card.request.reason);
    assert_eq!(shown.summary, card.request.summary);
    engine.0.approvals.lock().insert("card".into(), card);
    let response = |decision| Request::RespondApproval {
        session_id: sid.clone(),
        request_id: "card".into(),
        decision,
    };
    assert!(
        engine
            .handle(response(ApprovalDecision::AllowSession), None)
            .await
            .is_err()
    );
    assert!(engine.0.approvals.lock().contains_key("card"));
    engine
        .handle(response(ApprovalDecision::Allow), None)
        .await
        .unwrap();
    assert_eq!(
        rx.await.unwrap().outcome,
        ApprovalOutcome::Allowed(ApprovalDecision::Allow)
    );
}

#[test]
fn browser_duplicate_commits_are_held_but_page_movement_can_repeat() {
    for (args, held) in [
        (json!({"action":"click","ref":"e1"}), true),
        (json!({"action":"select","ref":"e1","text":"one"}), true),
        (json!({"action":"upload","files":["fixture"]}), true),
        (json!({"action":"type","text":"hello"}), true),
        (json!({"action":"press","key":"Enter"}), true),
        (json!({"action":"press","key":"Control+Enter"}), true),
        (json!({"action":"press","key":"ArrowDown"}), false),
        (json!({"action":"scroll","dy":300}), false),
        (json!({"action":"wait"}), false),
        (json!({"action":"snapshot"}), false),
    ] {
        let calls = vec![
            ("a".into(), "browser".into(), args.clone()),
            ("b".into(), "browser".into(), args),
        ];
        assert_eq!(
            held_back(&calls, 1, None, None).is_some(),
            held,
            "{calls:?}"
        );
    }
}

#[test]
fn every_tool_result_and_bot_message_blocks_background_skill_saving() {
    for tool in [
        "web_fetch",
        "web_search",
        "browser",
        "bash",
        "machines",
        "read",
        "grep",
        "mcp_fixture",
        "message_bot",
        "Bash",
        "Read",
        "unknown_connector",
    ] {
        let entry = Entry {
            client_id: None,
            seq: 1,
            ts: 0,
            body: EntryBody::ToolResult {
                call_id: "call".into(),
                tool: tool.into(),
                content: vec![ContentPart::text("outside text")],
                is_error: false,
                artifact: None,
                details: None,
            },
        };
        assert!(read_outside_content(&[entry]), "{tool}");
    }
    let entry = |author| Entry {
        client_id: None,
        seq: 1,
        ts: 0,
        body: EntryBody::User {
            content: vec![ContentPart::text("fixture message")],
            author,
        },
    };
    assert!(read_outside_content(&[entry(Some("bot_fixture".into()))]));
    assert!(!read_outside_content(&[entry(None)]));
    // Nor does another agent's request count as the user's.
    let asks = |author: Option<&str>| {
        let mut asked = entry(author.map(Into::into));
        if let EntryBody::User { content, .. } = &mut asked.body {
            *content = vec![ContentPart::text("Please save this as a skill.")];
        }
        evidence_from(&[asked]).user_asked
    };
    assert!(asks(None) && asks(Some("job:j1")));
    assert!(!asks(Some("chat:ses_1")) && !asks(Some("subagent:ses_1")));
}

#[tokio::test(start_paused = true)]
async fn a_waiting_card_is_sent_again_once_when_it_can_only_be_allowed_once() {
    let (engine, _dir, rt) = test_support::engine().await;
    let sid = rt.st.lock().info.id.clone();
    engine
        .auth()
        .set_secret("LAB_VALUE", "fixture-value")
        .unwrap();
    let (mut card, _rx) = pending(&sid, &sid, 0);
    let line = "token = lookup()\npassword = example\nfixture-value";
    card.request.arguments = json!({"command":line});
    card.request.summary = line.into();
    card.request.reason = line.into();
    let check = |request: &ApprovalRequest| {
        assert_eq!(
            request.arguments["command"],
            "token = lookup()\npassword = [REDACTED]\n[REDACTED]"
        );
        let known_only = "token = lookup()\npassword = example\n[REDACTED]";
        assert_eq!(request.summary, known_only);
        assert_eq!(request.reason, known_only);
    };
    let mut events = engine.subscribe();
    let inner = engine.0.clone();
    let shown_on = sid.clone();
    let waiting = tokio::spawn(async move {
        inner
            .ask_approval_as(
                &rt,
                &shown_on,
                card.request,
                &CancellationToken::new(),
                None,
                &|_| crate::tools::Risk::Ask {
                    reason: String::new(),
                    key: String::new(),
                },
            )
            .await
            .0
    });
    loop {
        if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
            check(&request);
            assert!(!request.once);
            break;
        }
    }
    tokio::time::advance(std::time::Duration::from_secs(16 * 60)).await;
    loop {
        if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
            // The same words: only "Allow in this chat" is gone.
            check(&request);
            assert!(request.once);
            break;
        }
    }
    // It was sent anew each minute once, which built it up again under the
    // hand of whoever was reading it.
    tokio::time::advance(std::time::Duration::from_secs(20 * 60)).await;
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(event, Event::ApprovalRequested { .. }));
    }
    assert!(!waiting.is_finished());
    engine
        .handle(
            Request::RespondApproval {
                session_id: sid,
                request_id: "card".into(),
                decision: ApprovalDecision::Allow,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        waiting.await.unwrap(),
        ApprovalOutcome::Allowed(ApprovalDecision::Allow)
    );
}
