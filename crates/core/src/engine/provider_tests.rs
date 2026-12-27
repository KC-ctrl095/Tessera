use super::*;
use crate::providers::test_https;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

async fn call<T: serde::de::DeserializeOwned>(engine: &Engine, req: Request) -> T {
    serde_json::from_value(engine.handle(req, None).await.unwrap()).unwrap()
}

async fn usage(engine: &Engine) -> UsageReport {
    call(
        engine,
        Request::GetUsage {
            from: None,
            to: None,
            utc_offsets: Vec::new(),
            days_from: None,
        },
    )
    .await
}

async fn send_and_settle(engine: &Engine, id: &str, text: &str) {
    engine
        .handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: id.into(),
                content: vec![ContentPart::text(text)],
                delivery: Delivery::Auto,
                attachments: vec![],
            },
            None,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(20), engine.wait_idle(id))
        .await
        .unwrap();
}

/// Terminal provider failures preserve partial text but cannot report success.
#[tokio::test]
async fn provider_error_stops_end_the_engine_as_unsuccessful() {
    use tessera_proto::{NoticeLevel, StopReason, UserNotification};
    const ERROR_SENTINEL: &str = "provider-error-sentinel-never-display-97a1";
    for protocol in ["anthropic", "openai_responses", "openai_codex"] {
        for reason in [
            "missing",
            "null",
            "number",
            "unknown",
            "failed",
            "cancelled",
            "repetition",
        ] {
            for with_call in [false, true] {
                let text = if reason == "repetition" {
                    format!(
                        "Partial answer from the provider.\n\n{}",
                        "The configuration file is missing the entry for the linker path. "
                            .repeat(30)
                    )
                } else {
                    "Partial answer from the provider.".into()
                };
                // Provider metadata is not a user-facing failure notice.
                let mut terminal = json!({"error":{"message":ERROR_SENTINEL}});
                if reason != "missing" {
                    terminal[if protocol == "anthropic" {
                        "stop_reason"
                    } else {
                        "status"
                    }] = match reason {
                        "null" => serde_json::Value::Null,
                        "number" => json!(42),
                        "repetition" => json!("failed"),
                        _ => json!(reason),
                    };
                }
                let events = if protocol == "anthropic" {
                    let mut events = vec![
                        json!({"type":"content_block_start", "index":0, "content_block":{"type":"text"}}),
                        json!({"type":"content_block_delta", "index":0, "delta":{"type":"text_delta", "text":text}}),
                    ];
                    if with_call {
                        events.extend([
                            json!({"type":"content_block_start", "index":1, "content_block":{"type":"tool_use", "id":"c1", "name":"write"}}),
                            json!({"type":"content_block_delta", "index":1, "delta":{"type":"input_json_delta", "partial_json":json!({"path":"should-not-exist.txt", "content":"unconfirmed"}).to_string()}}),
                        ]);
                    }
                    events.extend([
                        json!({"type":"message_delta", "delta":terminal}),
                        json!({"type":"message_stop"}),
                    ]);
                    events
                } else {
                    let mut events = vec![
                        json!({"type":"response.output_item.added", "item":{"id":"text1", "type":"message"}}),
                        json!({"type":"response.output_text.delta", "item_id":"text1", "delta":text}),
                    ];
                    if with_call {
                        events.extend([
                            json!({"type":"response.output_item.added", "item":{"id":"tool1", "type":"function_call", "call_id":"c1", "name":"write"}}),
                            json!({"type":"response.function_call_arguments.delta", "item_id":"tool1", "delta":json!({"path":"should-not-exist.txt", "content":"unconfirmed"}).to_string()}),
                        ]);
                    }
                    events.push(json!({"type":"response.done", "response":terminal}));
                    events
                };
                let body: String = events.iter().map(|v| format!("data: {v}\n\n")).collect();
                let outgoing =
                    std::sync::Arc::new(parking_lot::Mutex::new(Vec::<serde_json::Value>::new()));
                let received = outgoing.clone();
                let app = axum::Router::new().route(
                    if protocol == "anthropic" {
                        "/v1/messages"
                    } else {
                        "/v1/responses"
                    },
                    axum::routing::post(
                        move |axum::Json(request): axum::Json<serde_json::Value>| {
                            let body = body.clone();
                            let received = received.clone();
                            async move {
                                received.lock().push(request);
                                ([("content-type", "text/event-stream")], body)
                            }
                        },
                    ),
                );
                let (root, http, server) = if protocol == "openai_codex" {
                    let (http, server) = test_https::codex(app).await;
                    ("https://chatgpt.com".to_string(), Some(http), server)
                } else {
                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let root = format!("http://{}", listener.local_addr().unwrap());
                    let server =
                        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                    (root, None, server)
                };
                let dir = tempfile::tempdir().unwrap();
                let work = tempfile::tempdir().unwrap();
                let config_path = dir.path().join("config.toml");
                let base = if protocol == "anthropic" {
                    root
                } else {
                    format!("{root}/v1")
                };
                let config = format!(
                    r#"default_model = "mock/m"
[agent]
review_interval = 0
notify_after_minutes = 0.0000001
[pricing]
catalog = false
[tuning."*"]
small = "off"
check = false
[[provider]]
id = "mock"
kind = "{protocol}"
base_url = "{base}"
headers = {{x-fixture = "noncredential"}}
discover = false
parallel = 4
[[provider.models]]
id = "m"
context_window = 100000
max_output = 2000
reasoning = true
"#
                );
                std::fs::write(config_path, config).unwrap();
                if protocol == "openai_codex" {
                    AuthStore::load(Paths::at(dir.path()).auth_file())
                        .unwrap()
                        .set(
                            "mock",
                            Credential::Oauth {
                                access: "fixture-access-not-real".into(),
                                refresh: "fixture-refresh-not-real".into(),
                                expires: u64::MAX,
                                account_id: None,
                                email: None,
                            },
                        )
                        .unwrap();
                }
                let paths = Paths::at(dir.path());
                let opts = EngineOptions { scheduler: false };
                let engine = match http {
                    Some(http) => Engine::open_with_http(paths, opts, http).await,
                    None => Engine::open(paths, opts).await,
                }
                .unwrap();
                let session: SessionInfo = serde_json::from_value(
                    engine
                        .handle(
                            Request::CreateSession {
                                cwd: Some(work.path().display().to_string()),
                                model: None,
                                title: Some("Provider failure fixture".into()),
                                bot_id: None,
                                private: false,
                                lean: false,
                            },
                            None,
                        )
                        .await
                        .unwrap(),
                )
                .unwrap();
                let mut events = engine.subscribe();
                send_and_settle(&engine, &session.id, "answer and make the file").await;
                let context = format!("{protocol} {reason} call={with_call}");
                let snapshot: SessionSnapshot = call(
                    &engine,
                    Request::GetSession {
                        session_id: session.id.clone(),
                        since_seq: None,
                    },
                )
                .await;
                assert_eq!(snapshot.info.status, SessionStatus::Error, "{context}");
                let entries = snapshot.entries;
                assert!(entries.iter().any(|e| matches!(&e.body, EntryBody::Assistant {content, stop:StopReason::Error, error:Some(error),..}
                    if error == "The model did not finish its reply successfully. Partial text was kept. Send a message to try again."
                    && content.iter().any(|p| matches!(p, AssistantPart::Text{text:received} if received == &text)))), "{context}: {entries:?}");
                assert!(entries.iter().any(|e| matches!(&e.body, EntryBody::Notice {level:NoticeLevel::Error,text,..}
                    if text == "The model did not finish its reply successfully. Partial text was kept. Send a message to try again.")), "{context}");
                assert!(!entries.iter().any(|e| matches!(&e.body, EntryBody::User {author:Some(a), content} if a == "harness" && plain_text(content).starts_with("[Repetition]"))), "{context}: must not nudge a failed reply");
                assert!(
                    !serde_json::to_string(&entries)
                        .unwrap()
                        .contains(ERROR_SENTINEL),
                    "{context}: provider error metadata was disclosed"
                );
                assert!(
                    !work.path().join("should-not-exist.txt").exists(),
                    "{context}"
                );
                if with_call {
                    assert!(
                        entries.iter().any(|e| matches!(&e.body, EntryBody::ToolResult { is_error: true, content, .. } if plain_text(content).contains("Not executed"))),
                        "{context}"
                    );
                }
                let notices: Vec<UserNotification> = serde_json::from_value(
                    engine
                        .handle(Request::ListNotifications, None)
                        .await
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(notices.len(), 1, "{context}: {notices:?}");
                assert_eq!(notices[0].title, "Stopped by an error", "{context}");
                assert!(
                    !serde_json::to_string(&notices)
                        .unwrap()
                        .contains(ERROR_SENTINEL),
                    "{context}: provider error metadata reached a notification"
                );
                while let Ok(event) = events.try_recv() {
                    assert!(
                        !serde_json::to_string(&event)
                            .unwrap()
                            .contains(ERROR_SENTINEL),
                        "{context}: provider error metadata reached a client event"
                    );
                    if let Event::Notification { notification } = event {
                        assert_ne!(notification.title, "Finished", "{context}");
                    }
                }
                send_and_settle(&engine, &session.id, "sentinel follow-up fixture").await;
                {
                    let requests = outgoing.lock();
                    assert!(
                        requests
                            .iter()
                            .any(|r| r.to_string().contains("sentinel follow-up fixture")),
                        "{context}: follow-up was not dispatched"
                    );
                    assert!(
                        !serde_json::to_string(&*requests)
                            .unwrap()
                            .contains(ERROR_SENTINEL),
                        "{context}: error metadata leaked into the complete next model request"
                    );
                }
                engine.shutdown().await;
                server.abort();
            }
        }
    }
}

/// A fresh account usage reply must override a still-valid token's older plan.
#[tokio::test]
async fn usage_recheck_follows_upgrade_and_downgrade_and_preserves_a_custom_fee() {
    let plan = Arc::new(Mutex::new("plus".to_string()));
    let hits = Arc::new(AtomicUsize::new(0));
    let app = axum::Router::new().route(
        "/backend-api/wham/usage",
        axum::routing::get({
            let (plan, hits) = (plan.clone(), hits.clone());
            move || {
                let (plan, hits) = (plan.clone(), hits.clone());
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    axum::Json(json!({"plan_type":plan.lock().clone(), "rate_limit":{
                        "secondary_window":{"limit_window_seconds":604800, "used_percent":100,
                            "reset_at":4_000_000_000u64}
                    }, "credits":{"has_credits":true,"unlimited":false,"balance":"100.00"}}))
                }
            }
        }),
    );
    let (http, server) = test_https::codex(app).await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        r#"
[pricing]
catalog = false
[[provider]]
id = "openai-codex"
kind = "openai_codex"
base_url = "https://chatgpt.com/backend-api/codex"
discover = false
"#,
    )
    .unwrap();
    std::fs::write(
        dir.path().join("auth.json"),
        json!({"providers":{"openai-codex":{
            "type":"oauth", "access":"fixture-valid-access", "refresh":"fixture-refresh",
            "expires":u64::MAX
        }}})
        .to_string(),
    )
    .unwrap();
    let engine = Engine::open_with_http(
        Paths::at(dir.path()),
        EngineOptions { scheduler: false },
        http,
    )
    .await
    .unwrap();
    async fn wait_plan(engine: &Engine, want: &str) -> SubscriptionInfo {
        for _ in 0..500 {
            let r = usage(engine).await;
            if let Some(sub) = r
                .subscriptions
                .into_iter()
                .find(|s| s.plan.as_deref() == Some(want))
            {
                return sub;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("account plan was not rechecked");
    }
    async fn expire() {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(600)).await;
        tokio::time::resume();
    }
    let first = wait_plan(&engine, "Plus").await;
    assert_eq!(first.monthly_usd, Some(20.0));
    assert_eq!(first.limits.len(), 1);
    assert_eq!(first.limits[0].window, "weekly");
    assert!(!engine.0.account_full(CODEX_PROVIDER, "gpt-5.5"));
    let credits = &serde_json::to_value(&first).unwrap()["credits"];
    assert_eq!(credits["status"], "available");
    assert_eq!(credits["balance"], "100.00");
    *plan.lock() = "pro".into();
    assert_eq!(
        usage(&engine).await.subscriptions[0].plan.as_deref(),
        Some("Plus")
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "Usage is throttled while the token is valid"
    );
    expire().await;
    let upgraded = wait_plan(&engine, "Pro 200").await;
    assert_eq!(upgraded.monthly_usd, Some(200.0));
    assert!(upgraded.plan_changes[0].contains("from Plus to Pro 200 on"));
    *plan.lock() = "plus".into();
    expire().await;
    let downgraded = wait_plan(&engine, "Plus").await;
    assert_eq!(downgraded.monthly_usd, Some(20.0));
    assert!(downgraded.plan_changes[1].contains("from Pro 200 to Plus on"));
    let _: Value = call(
        &engine,
        Request::SetSubscription {
            provider: "openai-codex".into(),
            plan: Some("Plus".into()),
            monthly_usd: Some(12.0),
        },
    )
    .await;
    *plan.lock() = "pro".into();
    expire().await;
    // A fee chosen for Plus says nothing about Pro: the new plan's list price.
    let custom = wait_plan(&engine, "Pro 200").await;
    assert_eq!(custom.monthly_usd, Some(200.0));
    assert_eq!(custom.plan_changes.len(), 3);
    assert_eq!(hits.load(Ordering::SeqCst), 4);
    let saved = std::fs::read_to_string(dir.path().join("config.toml")).unwrap();
    assert!(!saved.contains("fixture-valid-access"));
    assert!(!saved.contains("fixture-refresh"));
    server.abort();
}

#[tokio::test]
async fn failed_model_listing_logs_status_and_kind_but_not_the_response() {
    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let log = Log::default();
    let writer = log.clone();
    let _second = super::test_support::second_listener();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _subscriber = tracing::subscriber::set_default(subscriber);
    const MARKER: &str = "inventory-response-marker";
    let app = axum::Router::new().route(
        "/models",
        axum::routing::get(|| async { (axum::http::StatusCode::SERVICE_UNAVAILABLE, MARKER) }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (engine, _dir, _) = test_support::engine().await;
    engine.0.providers.upsert(ProviderConfig {
        id: "listing-fixture".into(),
        name: "Listing fixture".into(),
        kind: ProviderKind::OpenaiChat,
        base_url: url,
        discover: true,
        models: vec![],
        headers: Default::default(),
        reasoning_replay: Default::default(),
        parallel: None,
    });
    engine
        .handle(Request::ListProviders { refresh: true }, None)
        .await
        .unwrap();
    let text = String::from_utf8(log.0.lock().clone()).unwrap();
    assert!(!text.contains(MARKER), "{text}");
    let line = text
        .lines()
        .find(|line| line.contains("listing-fixture"))
        .expect("listing failure was logged");
    assert!(
        line.contains("status=503") && line.contains("category=\"transient\""),
        "{line}"
    );
    server.abort();
}
