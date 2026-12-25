//! Fail the journal itself, without a provider or a subprocess.
use super::*;
use crate::tools::{Tool, ToolKind};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Default)]
struct CountedAction(AtomicUsize);

impl Tool for CountedAction {
    fn name(&self) -> &'static str {
        "counted_action"
    }
    fn description(&self) -> String {
        String::new()
    }
    fn schema(&self) -> Value {
        json!({})
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Write
    }
    fn run<'a>(&'a self, _: Value, _: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            self.0.fetch_add(1, Ordering::Relaxed);
            ToolOutput::text("Action completed")
        })
    }
}

#[tokio::test]
async fn journal_faults_block_dispatch_and_never_turn_into_nonexecution_claims() {
    let (engine, dir, rt) = test_support::engine().await;
    let inner = &engine.0;
    let id = {
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = inner.stops_here();
        st.budget = Some(Budget {
            max_steps: 2,
            base: st.info.steps,
            used: 0,
            calls: Default::default(),
            soft_deadline: None,
            warning: Default::default(),
            wrapped: false,
            closed: false,
        });
        st.info.id.clone()
    };
    let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
    db.execute_batch("CREATE TRIGGER fail_start BEFORE INSERT ON tool_runs BEGIN SELECT RAISE(ABORT, 'fixture'); END;").unwrap();
    let action = Arc::new(CountedAction::default());
    let cancel = CancellationToken::new();
    for _ in 0..3 {
        let blocked = inner
            .execute_tool(&rt, action.clone(), "no-start", json!({}), 0, &cancel)
            .await;
        assert!(blocked.is_error);
        assert!(plain_text(&blocked.content).contains("Check the actual state"));
        assert_eq!(rt.st.lock().budget.as_ref().unwrap().used, 0);
    }
    assert_eq!(action.0.load(Ordering::Relaxed), 0);
    assert!(!inner.store.tool_was_started(&id, "no-start").unwrap());

    let workspace = tempfile::tempdir().unwrap();
    rt.st.lock().info.cwd = workspace.path().display().to_string();
    std::fs::write(workspace.path().join("widget.txt"), "fixture text").unwrap();
    let read = inner
        .execute_tool(
            &rt,
            Arc::new(crate::tools::files::Read),
            "read",
            json!({"path":"widget.txt"}),
            0,
            &cancel,
        )
        .await;
    assert!(!read.is_error, "{}", plain_text(&read.content));
    assert!(plain_text(&read.content).contains("fixture text"));
    assert_eq!(rt.st.lock().budget.as_ref().unwrap().used, 1);

    db.execute_batch("DROP TRIGGER fail_start; CREATE TRIGGER fail_finish BEFORE UPDATE ON tool_runs BEGIN SELECT RAISE(ABORT, 'fixture'); END;").unwrap();
    let completed = inner
        .execute_tool(&rt, action.clone(), "no-finish", json!({}), 0, &cancel)
        .await;
    assert!(!completed.is_error);
    assert_eq!(rt.st.lock().budget.as_ref().unwrap().used, 2);
    assert_eq!(action.0.load(Ordering::Relaxed), 1);
    assert_eq!(
        inner.store.tool_run_state(&id, "no-finish").unwrap(),
        Some(crate::store::ToolRun::Started)
    );

    let pending = |call_id: &str| EntryBody::Assistant {
        content: vec![AssistantPart::ToolCall {
            id: call_id.into(),
            name: action.name().into(),
            arguments: json!({}),
        }],
        model: rt.st.lock().info.model.clone(),
        usage: Usage::default(),
        stop: StopReason::ToolUse,
        error: None,
        author: None,
    };
    let recover = |call_id, started| {
        // Simulate restart before the result is persisted.
        inner.append(&rt, pending(call_id)).unwrap();
        let trace = inner.recovery_trace(&rt);
        assert!(trace.contains("UNCERTAIN") && !trace.contains("not run"));
        inner.recover_interrupted(&rt);
        let entries = inner.store.entries(&id, 0).unwrap();
        let EntryBody::ToolResult {
            details: Some(details),
            content,
            is_error,
            ..
        } = &entries.last().unwrap().body
        else {
            panic!("missing recovered tool result")
        };
        assert!(*is_error);
        assert_eq!(details["started"], started);
        let text = plain_text(content);
        assert!(
            text.contains("Check the actual state") && !text.contains("Not executed"),
            "{text}"
        );
    };
    recover("no-start", Value::Null);
    recover("no-finish", json!(true));
    db.execute_batch("ALTER TABLE tool_runs RENAME TO offline_tool_runs;")
        .unwrap();
    assert!(inner.store.tool_was_started(&id, "lookup-failed").is_err());
    recover("lookup-failed", Value::Null);
    println!(
        "start fault: consequential dispatches 1 -> 0, reads 1 -> 1; missing or unreadable journal entries called not executed 2 -> 0"
    );
}
