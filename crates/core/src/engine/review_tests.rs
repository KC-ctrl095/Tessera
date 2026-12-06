//! Server review regressions without model or production access.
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
                once: false,
            },
            deadline: tokio::time::Instant::now() + approval::WAIT
                - std::time::Duration::from_secs(age_minutes * 60),
            tx,
            authority: None,
        },
        rx,
    )
}

#[tokio::test]
async fn new_user_message_dismisses_own_and_helper_cards_without_declining() {
    let (engine, _dir, parent) = test_support::engine().await;
    let work = tempfile::tempdir().unwrap();
    {
        let mut st = parent.st.lock();
        st.info.cwd = work.path().display().to_string();
        st.running = true;
    }
    let child = engine.0.start_lock_order_test_child(&parent);
    let sid = parent.st.lock().info.id.clone();
    let cid = child.st.lock().info.id.clone();
    let (own, own_rx) = pending(&sid, &sid, 0);
    let (helper, helper_rx) = pending(&cid, &cid, 0);
    let (other, mut other_rx) = pending("other", "other", 0);
    engine.0.approvals.lock().extend([
        ("own".into(), own),
        ("helper".into(), helper),
        ("other".into(), other),
    ]);
    engine
        .0
        .send(
            &sid,
            vec![ContentPart::text("Do the next task instead.")],
            Delivery::Auto,
            vec![],
            false,
        )
        .unwrap();
    assert_eq!(own_rx.await.unwrap().outcome, ApprovalOutcome::Dismissed);
    assert_eq!(helper_rx.await.unwrap().outcome, ApprovalOutcome::Dismissed);
    assert!(matches!(
        other_rx.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    assert!(parent.st.lock().running);
}

#[tokio::test]
async fn old_cards_show_age_and_accept_only_one_time_allow() {
    let (engine, _dir, rt) = test_support::engine().await;
    let sid = rt.st.lock().info.id.clone();
    let (card, rx) = pending(&sid, &sid, 16);
    assert!(card.shown_request().once);
    assert!(card.shown_request().reason.contains("16 minutes"));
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
        seq: 1,
        ts: 0,
        body: EntryBody::User {
            content: vec![ContentPart::text("fixture message")],
            author,
        },
    };
    assert!(read_outside_content(&[entry(Some("bot_fixture".into()))]));
    assert!(!read_outside_content(&[entry(None)]));
}

#[tokio::test(start_paused = true)]
async fn waiting_cards_publish_age_updates_without_ending_the_wait() {
    let (engine, _dir, rt) = test_support::engine().await;
    let sid = rt.st.lock().info.id.clone();
    let (card, _rx) = pending(&sid, &sid, 0);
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
            )
            .await
    });
    loop {
        if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
            assert!(!request.once);
            // A fresh card doesn't talk about its age.
            assert!(!request.reason.contains("Waiting for"));
            break;
        }
    }
    tokio::time::advance(std::time::Duration::from_secs(16 * 60)).await;
    loop {
        if let Event::ApprovalRequested { request, .. } = events.recv().await.unwrap() {
            assert!(request.once);
            assert!(
                request
                    .reason
                    .starts_with("Waiting for 16 minutes, so it can only be allowed once.")
            );
            break;
        }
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
