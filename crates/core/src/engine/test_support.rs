use super::*;

pub(super) async fn engine() -> (Engine, tempfile::TempDir, Arc<Rt>) {
    let dir = tempfile::tempdir().unwrap();
    let (engine, rt) = engine_in(dir.path()).await;
    (engine, dir, rt)
}

/// The same with everything of its own in `home`.
pub(super) async fn engine_in(home: &Path) -> (Engine, Arc<Rt>) {
    // This fixture tests explicit Auto actor authority. Choose Off deliberately
    // rather than depending on the test kernel's sandbox capabilities. Sandbox
    // and fallback tests opt back into Auto/Strict themselves.
    std::fs::write(home.join("config.toml"),
        "default_model = \"fixture/model\"\n[security]\nsandbox = \"off\"\n[lsp]\nenabled = false\n[[provider]]\nid = \"fixture\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:1/v1\"\ndiscover = false\n[[provider.models]]\nid = \"model\"\n").unwrap();
    let engine = Engine::open(Paths::at(home), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let rt = engine
        .0
        .create_session(
            Some(home.display().to_string()),
            None,
            Some("Fixture".into()),
            SessionKind::Chat,
            None,
            Some(PermissionMode::Auto),
            None,
        )
        .unwrap();
    (engine, rt)
}

/// For a test that listens to the log. As long as there is one listener,
/// `tracing` asks only the thread that comes to a line first whether anybody
/// wants it: another test's says no, for good. With a second one, which hears
/// nothing, all are asked.
pub(super) fn second_listener() -> tracing::Dispatch {
    tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default())
}

/// A throwaway read-only tool context. No provider requests or user data.
pub(crate) async fn read_only_ctx() -> (ToolCtx, tempfile::TempDir) {
    read_ctx(None, true).await
}

pub(crate) async fn read_ctx(saved: Option<&str>, patterns: bool) -> (ToolCtx, tempfile::TempDir) {
    let (engine, dir, rt) = engine().await;
    if let Some(value) = saved {
        engine.0.auth.set_secret("FIXTURE_SECRET", value).unwrap();
    }
    engine.0.config.write().security.redact_patterns = patterns;
    let session_id = rt.st.lock().info.id.clone();
    let ctx = ToolCtx {
        session_id,
        call_id: "fixture-call".into(),
        seq: 0,
        cwd: dir.path().to_path_buf(),
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), true)),
        progress: Arc::new(|_| {}),
        depth: 1,
        cleared: None,
        admission: crate::tools::admission::ActionAdmission::denied(),
    };
    (ctx, dir)
}

/// A person's own chat that may write in its folder, `project`, with the
/// command sandbox on as it is installed.
pub(crate) async fn sandboxed_ctx(project: &Path) -> (ToolCtx, tempfile::TempDir) {
    let (engine, dir, rt) = engine().await;
    engine.0.config.write().security.sandbox = crate::config::SandboxMode::Auto;
    let ctx = ToolCtx {
        session_id: rt.st.lock().info.id.clone(),
        call_id: "fixture-call".into(),
        seq: 0,
        cwd: project.to_path_buf(),
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission: Default::default(),
    };
    (ctx, dir)
}

/// A person's own chat in the middle of a turn, and a way to say something
/// to its working agent (what a message sent from the app does).
pub(crate) async fn listening_ctx() -> (ToolCtx, tempfile::TempDir, impl Fn(&str)) {
    let (engine, dir, rt) = engine().await;
    rt.st.lock().running = true;
    let ctx = ToolCtx {
        session_id: rt.st.lock().info.id.clone(),
        call_id: "listening-call".into(),
        seq: 0,
        cwd: dir.path().to_path_buf(),
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission: Default::default(),
    };
    (ctx, dir, move |text: &str| {
        let mut st = rt.st.lock();
        let said = Waiting::user(vec![ContentPart::text(text)], StopMarks::default());
        assert!(admit_message(&mut st, said, Delivery::Steer).is_none());
    })
}

/// `listening_ctx` with its engine and chat, and the tool's token a child
/// of the turn's own, so a test can press the chat's Stop on its turn.
pub(crate) async fn listening_turn() -> (Engine, tempfile::TempDir, ToolCtx, impl Fn(&str)) {
    let (engine, dir, rt) = engine().await;
    let turn = {
        let mut st = rt.st.lock();
        st.running = true;
        st.install_cancel()
    };
    let ctx = ToolCtx {
        session_id: rt.st.lock().info.id.clone(),
        call_id: "listening-turn".into(),
        seq: 0,
        cwd: dir.path().to_path_buf(),
        cancel: turn.child_token(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission: Default::default(),
    };
    (engine, dir, ctx, move |text: &str| {
        let mut st = rt.st.lock();
        let said = Waiting::user(vec![ContentPart::text(text)], StopMarks::default());
        assert!(admit_message(&mut st, said, Delivery::Steer).is_none());
    })
}

/// The model of `ctx`'s chat is asked again, as after every reply with calls.
pub(crate) fn asked_again(engine: &Engine, ctx: &ToolCtx) {
    let rt = engine.0.rt(&ctx.session_id).unwrap();
    rt.st.lock().asked_again();
}

/// Switch the speaker just as a channel does between completed turns.
pub(crate) async fn channel_job_ctx() -> (ToolCtx, tempfile::TempDir, impl Fn(Option<&str>)) {
    let (engine, dir, rt) = engine().await;
    rt.st.lock().info.kind = SessionKind::Channel;
    let ctx = ToolCtx {
        session_id: rt.st.lock().info.id.clone(),
        call_id: "channel-job".into(),
        seq: 0,
        cwd: dir.path().to_path_buf(),
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission: Default::default(),
    };
    (ctx, dir, move |bot: Option<&str>| {
        rt.st.lock().speaker = bot.map(str::to_string)
    })
}

/// A synthetic child that has acquired its slot, without running a model.
/// Creation leaves its budget absent while queued; action tests must model
/// the subsequent admission stage rather than bypass production checks.
pub(super) fn admit_helper(rt: &Rt) {
    {
        let mut st = rt.st.lock();
        st.internal.subagent.as_mut().unwrap().queued = false;
        st.info.helper_queued = false;
    }
    admit_helper_budget(rt);
}

pub(super) fn admit_helper_budget(rt: &Rt) {
    let mut st = rt.st.lock();
    st.budget = Some(Budget {
        max_steps: 20,
        base: st.info.steps,
        used: 0,
        calls: Default::default(),
        soft_deadline: None,
        warning: Default::default(),
        wrapped: false,
        closed: false,
    });
}

#[tokio::test]
async fn claude_compact_claims_idle_before_dismissing_approvals() {
    let (engine, dir, rt) = engine().await;
    let mut provider = engine
        .0
        .providers
        .configs()
        .into_iter()
        .find(|p| p.id == "fixture")
        .unwrap();
    provider.kind = ProviderKind::ClaudeCode;
    provider.base_url = dir.path().join("unused-claude").display().to_string();
    engine.0.providers.upsert(provider);
    let session_id = rt.st.lock().info.id.clone();
    let runtime = tokio::runtime::Handle::current();
    let compact = {
        // Hold the approval map until Compact gets to dismissal. On the old
        // path the second rt lookup has happened, but no turn is reserved.
        let approvals = engine.0.approvals.lock();
        let engine = engine.clone();
        let compact = tokio::task::spawn_blocking(move || {
            runtime.block_on(engine.handle(
                Request::Compact {
                    session_id,
                    instructions: None,
                },
                None,
            ))
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let mut st = rt.st.lock();
            if let Some(cancel) = &st.cancel {
                assert!(st.running);
                cancel.cancel();
                break;
            }
            if Arc::strong_count(&rt) >= 4 {
                // Another input wins admission while Compact cannot proceed.
                st.running = true;
                break;
            }
            assert!(!compact.is_finished() && std::time::Instant::now() < deadline);
            drop(st);
            std::thread::yield_now();
        }
        drop(approvals);
        compact
    };
    let reply = compact.await.unwrap();
    assert!(
        rt.st.lock().followups.is_empty(),
        "Compact must not queue behind another turn"
    );
    reply.unwrap();
}

#[tokio::test]
async fn automatic_fallback_caps_existing_actors_but_explicit_off_does_not() {
    if crate::sandbox::support().complete() {
        eprintln!(
            "SKIP automatic_fallback_caps_existing_actors_but_explicit_off_does_not: full sandbox available"
        );
        return;
    }
    let (engine, _dir, rt) = engine().await;
    let ctx = ToolCtx {
        session_id: rt.st.lock().info.id.clone(),
        call_id: "fallback-fixture".into(),
        seq: 0,
        cwd: std::env::temp_dir(),
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission: crate::tools::admission::ActionAdmission::denied(),
    };
    assert_eq!(ctx.host.permission(&ctx.session_id), PermissionMode::Auto);
    assert!(!ctx.host.unconfined_commands_ask());
    engine.0.config.write().security.sandbox = crate::config::SandboxMode::Auto;
    assert_eq!(ctx.host.permission(&ctx.session_id), PermissionMode::Ask);
    assert!(ctx.host.unconfined_commands_ask());
    let args = json!({"command":"printf fixture"});
    let risk = crate::tools::permission_risk(
        &crate::tools::bash::Bash,
        &args,
        &ctx,
        ctx.host.permission(&ctx.session_id),
    );
    assert!(matches!(risk, crate::tools::Risk::Ask { .. }), "{risk:?}");
    let out = crate::tools::Tool::run(&crate::tools::bash::Bash, args, &ctx).await;
    assert!(out.is_error && tessera_proto::plain_text(&out.content).contains("needs approval"));
    rt.st.lock().info.permission = PermissionMode::ReadOnly;
    assert_eq!(
        ctx.host.permission(&ctx.session_id),
        PermissionMode::ReadOnly
    );
    rt.st.lock().info.permission = PermissionMode::Auto;
    engine.0.config.write().security.sandbox = crate::config::SandboxMode::Off;
    assert_eq!(ctx.host.permission(&ctx.session_id), PermissionMode::Auto);
    assert!(!ctx.host.unconfined_commands_ask());
}
