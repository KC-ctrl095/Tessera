//! Pricing in the usage stats: an Anthropic API key billed per token, a
//! ChatGPT and a Claude Code plan compared at API prices, prices from the
//! public catalog (a local stand-in), and prices and plans the user sets.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use crate::config::Paths;
use crate::store::{Store, UsageRecord};
use crate::{Engine, EngineOptions};
use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_proto::*;

#[derive(Default)]
struct Fake {
    /// (x-api-key, body) of each `/v1/messages` request.
    messages: Mutex<Vec<(Option<String>, Value)>>,
    catalog_hits: AtomicUsize,
    catalog_started: tokio::sync::Notify,
    repriced: std::sync::atomic::AtomicBool,
    responses: Mutex<Vec<Value>>,
}

/// A stand-in for the Anthropic API and the price catalog.
async fn fake_servers(
    catalog_gate: Option<Arc<tokio::sync::Notify>>,
) -> (reqwest::Client, Arc<Fake>, tokio::task::JoinHandle<()>) {
    let fake = Arc::new(Fake::default());
    let app = Router::new()
        .route(
            "/v1/models",
            get(|| async {
                axum::Json(json!({"data": [
                    {"id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "max_input_tokens": 1_000_000,
                     "max_tokens": 128_000, "capabilities": {"image_input": {"supported": true}}},
                    {"id": "claude-haiku-4-5", "display_name": "Claude Haiku 4.5", "max_input_tokens": 200_000,
                     "max_tokens": 64_000}
                ], "has_more": false}))
            }),
        )
        .route(
            "/v1/messages",
            post(
                |State(f): State<Arc<Fake>>, headers: HeaderMap, body: axum::Json<Value>| async move {
                    let key = headers
                        .get("x-api-key")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string);
                    f.messages.lock().push((key, body.0));
                    let events = [
                        json!({"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant",
                            "model": "claude-opus-5-5", "content": [], "usage": {"input_tokens": 1000,
                            "cache_read_input_tokens": 20_000, "cache_creation_input_tokens": 3000, "output_tokens": 1}}}),
                        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
                        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hello from Claude"}}),
                        json!({"type": "content_block_stop", "index": 0}),
                        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 500}}),
                        json!({"type": "message_stop"}),
                    ];
                    let mut body = String::new();
                    for e in events {
                        body.push_str(&format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()));
                    }
                    ([("content-type", "text/event-stream")], body)
                },
            ),
        )
        .route(
            "/v1/responses",
            post(|State(f): State<Arc<Fake>>, body: axum::Json<Value>| async move {
                let priority = body["service_tier"] == "priority";
                let nth = {
                    let mut requests = f.responses.lock();
                    requests.push(body.0);
                    requests.len()
                };
                let mut reply = json!({"status": "completed", "usage": {
                    "input_tokens": 1_500_000, "output_tokens": 100_000,
                    "input_tokens_details": {"cached_tokens": 500_000}
                }});
                // Confirm one priority request and downgrade the next.
                if priority {
                    reply["service_tier"] = json!(if nth == 2 { "priority" } else { "default" });
                }
                let delta = json!({"type":"response.output_text.delta", "delta":"Hello"});
                let done = json!({"type":"response.completed", "response":reply});
                ([("content-type", "text/event-stream")], format!("data: {delta}\n\ndata: {done}\n\n"))
            }),
        )
        .route(
            "/api.json",
            get(move |State(f): State<Arc<Fake>>, headers: HeaderMap| {
                let gate = catalog_gate.clone();
                async move {
                assert!(!headers.contains_key("authorization") && !headers.contains_key("x-api-key") && !headers.contains_key("cookie"));
                let n = f.catalog_hits.fetch_add(1, Ordering::SeqCst);
                f.catalog_started.notify_one();
                if let Some(gate) = gate.filter(|_| n == 0) {
                    gate.notified().await;
                }
                let input = if f.repriced.load(Ordering::SeqCst) { 3.0 } else { 2.0 };
                axum::Json(json!({
                    "openai": {"id": "openai", "models": {
                        "gpt-6.1-sol": {"id": "gpt-6.1-sol", "cost": {"input": input, "output": 10.0, "cache_read": 0.1}},
                        "gpt-6.2-astra": {
                            "cost": {"input": 8, "output": 40, "cache_read": 0.4, "cache_write": 10},
                            "experimental": {"modes": {"fast": {"cost": {"input": 16, "output": 80, "cache_read": 0.8, "cache_write": 20}, "provider": {"body":{"service_tier":"priority"}}}}}
                        }
                    }},
                    "reseller": {"models": {"gpt-6.1-sol": {"cost": {"input": 50.0, "output": 50.0}}}}
                }))
                }
            }),
        )
        .route(
            "/broken.json",
            get(|| async { (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "down") }),
        )
        .with_state(fake.clone());
    let (http, task) = crate::providers::test_https::at_hosts(
        app,
        &["api.anthropic.com", "api.openai.com", "list.example"],
    )
    .await;
    (http, fake, task)
}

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

fn record(
    store: &Store,
    model: &str,
    input: u64,
    output: u64,
    cache_read: u64,
    api_cost: Option<f64>,
) {
    let model: ModelRef = model.parse().unwrap();
    let usage = Usage {
        input,
        output,
        cache_read,
        ..Default::default()
    };
    store
        .record_usage(&UsageRecord {
            session_id: None,
            model: &model,
            kind: "chat",
            usage: &usage,
            api_cost,
            fast: false,
        })
        .unwrap();
}

fn close(a: Option<f64>, b: f64) -> bool {
    a.is_some_and(|a| (a - b).abs() < 1e-9)
}

#[tokio::test]
async fn usage_is_priced_per_token_by_plan_and_from_the_catalog() {
    let (http, fake, _server) = fake_servers(None).await;
    let dir = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        r#"[agent]
review_interval = 0
[pricing]
catalog_url = "https://list.example/api.json"
[[provider]]
id = "local"
kind = "openai_chat"
base_url = "http://127.0.0.1:9/v1"
[[provider.models]]
id = "qwen"
"#,
    )
    .unwrap();
    let engine = Engine::open_with_clients(
        Paths::at(dir.path()),
        EngineOptions { scheduler: false },
        http.clone(),
        Some(http),
    )
    .await
    .unwrap();

    // An Anthropic API key: the model list comes with names, limits and vision.
    let info: ProviderInfo = call(
        &engine,
        Request::SaveProvider {
            spec: ProviderSpec {
                id: "anthropic".into(),
                name: "Anthropic".into(),
                kind: ProviderKind::Anthropic,
                base_url: "https://api.anthropic.com".into(),
                api_key: Some("test-key-not-real".into()),
                discover: true,
                models: Vec::new(),
            },
        },
    )
    .await;
    let opus = info
        .models
        .iter()
        .find(|m| m.id == "claude-opus-5-5")
        .unwrap();
    assert_eq!(opus.name, "Claude Opus 5.5");
    assert_eq!((opus.context_window, opus.max_output), (1_000_000, 128_000));
    assert!(opus.vision);
    assert_eq!(opus.facts.as_ref().unwrap().input_limit, Some(1_000_000));

    let s: SessionInfo = call(
        &engine,
        Request::CreateSession {
            cwd: Some(work.path().display().to_string()),
            model: Some("anthropic/claude-opus-5-5".parse().unwrap()),
            title: Some("Pricing".into()),
            bot_id: None,
            private: false,
            lean: false,
        },
    )
    .await;
    let _: Value = call(
        &engine,
        Request::Send {
            client_id: None,
            voice: None,
            session_id: s.id.clone(),
            content: vec![ContentPart::text("hi")],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::time::timeout(Duration::from_secs(20), engine.wait_idle(&s.id))
        .await
        .unwrap();
    // The key went along; the tools + system prefix and the conversation's end
    // are both marked for caching.
    let (key, body) = fake.messages.lock()[0].clone();
    assert_eq!(key.as_deref(), Some("test-key-not-real"));
    assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
    assert_eq!(body["cache_control"]["type"], "ephemeral");
    // Billed per token at Claude Opus 5.5's list price, cache included:
    // 1000 in × $4 + 500 out × $20 + 20k cache reads × $0.20 + 3000 writes × $5.
    let opus_cost = (1000.0 * 4.0 + 500.0 * 20.0 + 20_000.0 * 0.2 + 3000.0 * 5.0) / 1e6;
    let got: SessionSnapshot = call(
        &engine,
        Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        },
    )
    .await;
    assert!(
        close(got.info.usage.cost_usd, opus_cost),
        "{:?}",
        got.info.usage
    );

    // Requests through plans and a local server, as other engines record them.
    {
        let store = Store::open(&dir.path().join("tessera.db")).unwrap();
        record(
            &store,
            "openai-codex/gpt-6.1-sol",
            1_000_000,
            100_000,
            2_000_000,
            None,
        );
        // Claude Code reports its own API-equivalent cost.
        record(
            &store,
            "claude-code/claude-sonnet-5-5",
            100_000,
            10_000,
            0,
            Some(0.75),
        );
        record(&store, "local/qwen", 5000, 500, 0, None);
        record(&store, "anthropic/claude-opus-9-9", 10, 10, 0, None);
    }

    // The ChatGPT model's price isn't built in: the catalog has it.
    let r = usage(&engine).await;
    assert!((1..=2).contains(&fake.catalog_hits.load(Ordering::SeqCst)));
    assert!(dir.path().join("price-catalog.json").exists());
    let model = |r: &UsageReport, id: &str| {
        r.by_model
            .iter()
            .find(|m| format!("{}/{}", m.provider, m.model) == id)
            .cloned()
            .unwrap()
    };
    let codex = model(&r, "openai-codex/gpt-6.1-sol");
    let codex_api = 1.0 * 2.0 + 0.1 * 10.0 + 2.0 * 0.1;
    assert_eq!(codex.billing, Some(Billing::Subscription));
    assert_eq!(codex.price_source, Some(PriceSource::Catalog));
    assert!(codex.totals.cost_usd.is_none() && close(codex.totals.api_cost_usd, codex_api));
    let claude = model(&r, "anthropic/claude-opus-5-5");
    assert_eq!(
        (claude.billing, claude.price_source),
        (Some(Billing::Api), Some(PriceSource::Builtin))
    );
    assert!(
        close(claude.totals.cost_usd, opus_cost) && close(claude.totals.api_cost_usd, opus_cost)
    );
    let local = model(&r, "local/qwen");
    assert_eq!(local.billing, Some(Billing::Local));
    assert!(local.totals.api_cost_usd.is_none() && local.price.is_none());
    // Only what is billed per token is in `cost_usd`; the API view has it all.
    assert!(close(r.total.cost_usd, opus_cost));
    assert!(close(r.total.api_cost_usd, opus_cost + codex_api + 0.75));
    // An unknown model is reported, not guessed; local servers never are.
    assert_eq!(r.unpriced, vec!["anthropic/claude-opus-9-9".to_string()]);
    let plans: Vec<(&str, u64, Option<f64>)> = r
        .subscriptions
        .iter()
        .map(|s| (s.provider.as_str(), s.requests, s.api_cost_usd))
        .collect();
    assert_eq!(plans.len(), 2, "{plans:?}");
    assert!(
        plans
            .iter()
            .any(|p| p.0 == "openai-codex" && p.1 == 1 && close(p.2, codex_api))
    );
    assert!(
        plans
            .iter()
            .any(|p| p.0 == "claude-code" && p.1 == 1 && close(p.2, 0.75))
    );
    // Fetched at most daily.
    let _ = usage(&engine).await;
    assert!((1..=2).contains(&fake.catalog_hits.load(Ordering::SeqCst)));

    // The user's plan: its fee over the period against the API price.
    let _: Value = call(
        &engine,
        Request::SetSubscription {
            provider: "openai-codex".into(),
            plan: Some("  ChatGPT   Pro ".into()),
            monthly_usd: Some(200.0),
        },
    )
    .await;
    let r = usage(&engine).await;
    let plan = r
        .subscriptions
        .iter()
        .find(|s| s.provider == "openai-codex")
        .unwrap();
    assert_eq!(plan.plan.as_deref(), Some("ChatGPT Pro"));
    assert_eq!(plan.label, "ChatGPT (subscription)");
    // The fee counts from the first recorded request (moments ago here), not
    // from the start of the 30-day range.
    assert_eq!(plan.monthly_usd, Some(200.0));
    assert!(
        plan.period_usd.is_some_and(|p| (0.0..0.01).contains(&p)),
        "{plan:?}"
    );
    let saved = std::fs::read_to_string(dir.path().join("config.toml")).unwrap();
    assert!(
        saved.contains("[pricing.subscriptions.openai-codex]"),
        "{saved}"
    );

    // A price you set also replaces the provider estimate for the same tokens.
    let set = |provider: &str, model: &str, price: Option<Price>| Request::SetModelPrice {
        provider: provider.into(),
        model: model.into(),
        price,
    };
    let one = Price {
        input: 1.0,
        output: 1.0,
        ..Default::default()
    };
    let _: Value = call(&engine, set("openai-codex", "gpt-6.1-sol", Some(one))).await;
    let _: Value = call(&engine, set("claude-code", "claude-sonnet-5-5", Some(one))).await;
    let r = usage(&engine).await;
    let codex = model(&r, "openai-codex/gpt-6.1-sol");
    assert_eq!(codex.price_source, Some(PriceSource::Custom));
    // Cache reads cost the input price when not given.
    assert!(close(codex.totals.api_cost_usd, 1.0 + 0.1 + 2.0));
    assert!(close(
        model(&r, "claude-code/claude-sonnet-5-5")
            .totals
            .api_cost_usd,
        0.11
    ));
    let _: Value = call(&engine, set("claude-code", "claude-sonnet-5-5", None)).await;
    assert!(close(
        model(&usage(&engine).await, "claude-code/claude-sonnet-5-5")
            .totals
            .api_cost_usd,
        0.75,
    ));
    fake.repriced.store(true, Ordering::SeqCst);
    engine.0.catalog.expire_for_test();
    assert!(engine.0.refresh_catalog(false).await);
    let codex = model(&usage(&engine).await, "openai-codex/gpt-6.1-sol");
    assert_eq!(codex.price, Some(one));
    let _: Value = call(&engine, set("openai-codex", "gpt-6.1-sol", None)).await;
    let codex = model(&usage(&engine).await, "openai-codex/gpt-6.1-sol");
    assert_eq!(codex.price_source, Some(PriceSource::Catalog));
    assert_eq!(codex.price.unwrap().input, 3.0);

    // Clearing a plan; nonsense is refused.
    let _: Value = call(
        &engine,
        Request::SetSubscription {
            provider: "openai-codex".into(),
            plan: None,
            monthly_usd: None,
        },
    )
    .await;
    let r = usage(&engine).await;
    let plan = r
        .subscriptions
        .iter()
        .find(|s| s.provider == "openai-codex")
        .unwrap();
    assert!(plan.plan.is_none() && plan.period_usd.is_none());
    for bad in [
        Request::SetSubscription {
            provider: "nope".into(),
            plan: Some("x".into()),
            monthly_usd: None,
        },
        Request::SetSubscription {
            provider: "openai-codex".into(),
            plan: None,
            monthly_usd: Some(-5.0),
        },
        set(
            "openai-codex",
            "gpt-6.1-sol",
            Some(Price { input: -1.0, ..one }),
        ),
        set("", "m", Some(one)),
    ] {
        let e = engine.handle(bad.clone(), None).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BadRequest, "{bad:?}");
    }
}

/// The public price list has no Mythos 5.2 row of Anthropic's own: Usage
/// still prices it, fast mode at its own rate, instead of leaving it out.
#[tokio::test]
async fn mythos_5_2_is_priced_in_usage_without_a_catalog_row() {
    let (http, _fake, _server) = fake_servers(None).await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        r#"[agent]
review_interval = 0
[pricing]
catalog_url = "https://list.example/api.json"
[[provider]]
id = "anthropic"
kind = "anthropic"
base_url = "https://api.anthropic.com"
discover = false
headers = { x-api-key = "fake-key" }
[[provider.models]]
id = "claude-mythos-5-2"
"#,
    )
    .unwrap();
    let engine = Engine::open_with_clients(
        Paths::at(dir.path()),
        EngineOptions { scheduler: false },
        http.clone(),
        Some(http),
    )
    .await
    .unwrap();
    {
        let store = Store::open(&dir.path().join("tessera.db")).unwrap();
        let model: ModelRef = "anthropic/claude-mythos-5-2".parse().unwrap();
        for fast in [false, true] {
            store
                .record_usage(&UsageRecord {
                    session_id: None,
                    model: &model,
                    kind: "chat",
                    fast,
                    usage: &Usage {
                        input: 1_000_000,
                        output: 100_000,
                        cache_read: 2_000_000,
                        ..Default::default()
                    },
                    api_cost: None,
                })
                .unwrap();
        }
    }
    let r = usage(&engine).await;
    assert!(r.unpriced.is_empty(), "{:?}", r.unpriced);
    let row = r
        .by_model
        .iter()
        .find(|m| m.model == "claude-mythos-5-2")
        .unwrap();
    assert_eq!(
        (row.billing, row.price_source),
        (Some(Billing::Api), Some(PriceSource::Builtin))
    );
    let price = row.price.unwrap();
    assert_eq!((price.input, price.output), (8.0, 40.0));
    // 1M in at $8, 100k out at $40, 2M cache reads at $0.20; fast costs twice that.
    let normal = 8.0 + 4.0 + 0.4;
    assert!(close(row.totals.cost_usd, normal * 3.0), "{:?}", row.totals);
    let tiers = r.by_model_tier.unwrap();
    let fast = tiers.iter().find(|m| m.fast == Some(true)).unwrap();
    assert!(
        close(fast.totals.cost_usd, normal * 2.0),
        "{:?}",
        fast.totals
    );
    assert!(fast.fast_price_fallback.is_none());
    assert_eq!(r.total.cost_fast_price_fallback, None);
}

#[tokio::test]
async fn applied_fast_mode_is_recorded_and_priced_in_every_total() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let (http, fake, _server) = fake_servers(Some(gate.clone())).await;
    let dir = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        r#"[agent]
review_interval = 0
[pricing]
catalog_url = "https://list.example/api.json"
[[provider]]
id = "fixture"
kind = "openai_responses"
base_url = "https://api.openai.com/v1"
discover = false
headers = { authorization = "Bearer fake-key" }
[[provider.models]]
context_window = 2000000
id = "gpt-6.2-astra"
"#,
    )
    .unwrap();
    // A fresh but incomplete snapshot makes the unknown-model wake, not
    // the daily refresh, start the download.
    std::fs::write(
        dir.path().join("price-catalog.json"),
        json!({"fetched_at": crate::util::now_ms(), "providers": {}, "url": "https://list.example/api.json"}).to_string(),
    ).unwrap();
    let engine = Engine::open_with_clients(
        Paths::at(dir.path()),
        EngineOptions { scheduler: false },
        http.clone(),
        Some(http),
    )
    .await
    .unwrap();
    // Hold the fake catalog until after the first response is recorded.
    // The Usage report must reprice that row when the catalog arrives.
    let chat: SessionInfo = call(
        &engine,
        Request::CreateSession {
            cwd: Some(work.path().display().to_string()),
            model: Some("fixture/gpt-6.2-astra".parse().unwrap()),
            title: Some("Fast usage".into()),
            bot_id: None,
            private: false,
            lean: false,
        },
    )
    .await;
    let mut events = engine.subscribe();
    for i in 0..3 {
        if i == 1 {
            let _: SessionInfo = call(
                &engine,
                Request::UpdateSession {
                    session_id: chat.id.clone(),
                    title: None,
                    model: None,
                    thinking: None,
                    permission: None,
                    pinned: None,
                    archived: None,
                    cwd: None,
                    members: None,
                    fast: Some(true),
                    subagents: None,
                },
            )
            .await;
        }
        let _: Value = call(
            &engine,
            Request::Send {
                session_id: chat.id.clone(),
                client_id: None,
                voice: None,
                content: vec![ContentPart::text("hello")],
                attachments: vec![],
                delivery: Delivery::Auto,
            },
        )
        .await;
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if matches!(events.recv().await.unwrap(), Event::StreamEnded { session_id } if session_id == chat.id) {
                    break;
                }
            }
            engine.wait_idle(&chat.id).await;
        })
        .await
        .expect("the fixture response finished");
        if i == 0 {
            let before = engine.0.usage_report(None, None, &[], "").unwrap();
            assert_eq!(
                (before.total.requests, before.total.api_cost_usd),
                (1, None)
            );
            tokio::time::timeout(Duration::from_secs(5), fake.catalog_started.notified())
                .await
                .expect("the background refresh has the download lock");
            let report = usage(&engine);
            tokio::pin!(report);
            // The first poll builds the unpriced report and waits on the
            // shared download. The background caller wins, not this one.
            assert!(futures::poll!(&mut report).is_pending());
            gate.notify_one();
            let r = report.await;
            assert!(r.by_model_tier.is_none());
            assert!(close(r.total.api_cost_usd, 12.2), "{r:?}");
            assert_eq!(fake.catalog_hits.load(Ordering::SeqCst), 1);
        }
    }
    {
        let requests = fake.responses.lock();
        assert_eq!(requests.len(), 3, "{requests:?}");
        assert!(requests[0].get("service_tier").is_none());
        assert_eq!(requests[1]["service_tier"], "priority");
        assert_eq!(requests[2]["service_tier"], "priority");
    }
    let r = usage(&engine).await;
    let rows = r.by_model_tier.as_ref().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].fast, None);
    assert_eq!(rows[0].totals.requests, 2);
    assert!(close(rows[0].totals.cost_usd, 24.4));
    assert_eq!(rows[1].fast, Some(true));
    assert_eq!(rows[1].totals.requests, 1);
    assert!(close(rows[1].totals.cost_usd, 24.4));
    assert_eq!(rows[1].price, Some(Price::new(16.0, 80.0, 0.8, 20.0)));
    assert_eq!(rows[1].price_source, Some(PriceSource::Catalog));
    assert!(r.by_model.len() == 1 && r.by_model[0].totals.requests == 3);
    assert_eq!(r.total.api_fast_price_fallback, None);
    assert_eq!(r.total.cost_fast_price_fallback, None);
    assert!(close(r.total.api_cost_usd, 48.8));
    assert!(close(r.by_kind[0].totals.api_cost_usd, 48.8));
    assert!(close(
        Some(
            r.by_day
                .iter()
                .map(|d| d.totals.api_cost_usd.unwrap())
                .sum()
        ),
        48.8
    ));
    assert!(r.by_day.iter().all(|d| d.models.len() == 1));
    let snap: SessionSnapshot = call(
        &engine,
        Request::GetSession {
            session_id: chat.id.clone(),
            since_seq: None,
        },
    )
    .await;
    // The chat's counter does not retroactively price the first response.
    assert!(close(snap.info.usage.cost_usd, 36.6));

    let _: Value = call(
        &engine,
        Request::SetSubscription {
            provider: "fixture".into(),
            plan: Some("Test".into()),
            monthly_usd: Some(20.0),
        },
    )
    .await;
    let plan = usage(&engine).await;
    assert!(close(
        plan.subscriptions
            .iter()
            .find(|s| s.provider == "fixture")
            .unwrap()
            .api_cost_usd,
        48.8
    ));
    assert!(plan.total.cost_usd.is_none());

    let price = Price {
        input: 2.0,
        output: 3.0,
        ..Default::default()
    };
    let _: Value = call(
        &engine,
        Request::SetModelPrice {
            provider: "fixture".into(),
            model: "gpt-6.2-astra".into(),
            price: Some(price),
        },
    )
    .await;
    let r = usage(&engine).await;
    for row in r.by_model_tier.unwrap() {
        assert_eq!(row.price, Some(price));
        assert_eq!(row.price_source, Some(PriceSource::Custom));
        assert!(row.fast_price_fallback.is_none());
        assert!(close(
            row.totals.api_cost_usd,
            row.totals.requests as f64 * 3.3
        ));
    }

    // A different model: the normal rate is known but no fast rate exists.
    let store = Store::open(&dir.path().join("tessera.db")).unwrap();
    let model = "openai-codex/gpt-6.1-sol".parse().unwrap();
    store
        .record_usage(&UsageRecord {
            session_id: None,
            model: &model,
            kind: "compaction",
            fast: true,
            usage: &Usage {
                input: 1_000_000,
                output: 100_000,
                ..Default::default()
            },
            api_cost: None,
        })
        .unwrap();
    let r = usage(&engine).await;
    let fallback = r
        .by_model_tier
        .unwrap()
        .into_iter()
        .find(|m| m.model == "gpt-6.1-sol")
        .unwrap();
    assert_eq!(fallback.fast_price_fallback, Some(true));
    assert!(close(fallback.totals.api_cost_usd, 3.0));
    assert_eq!(r.total.api_fast_price_fallback, Some(true));
    assert_eq!(r.total.cost_fast_price_fallback, None);
    assert_eq!(
        r.by_model
            .iter()
            .find(|m| m.model == "gpt-6.1-sol")
            .unwrap()
            .totals
            .api_fast_price_fallback,
        Some(true)
    );
    assert_eq!(
        r.by_kind
            .iter()
            .find(|k| k.kind == "compaction")
            .unwrap()
            .totals
            .api_fast_price_fallback,
        Some(true)
    );
    assert!(
        r.by_day
            .iter()
            .any(|d| d.totals.api_fast_price_fallback == Some(true))
    );
    assert_eq!(
        r.subscriptions
            .iter()
            .find(|s| s.provider == "openai-codex")
            .unwrap()
            .api_fast_price_fallback,
        Some(true)
    );
}

#[tokio::test]
async fn new_model_is_described_and_priced_before_usage_is_opened() {
    use crate::auth::{AuthStore, Credential};
    const ID: &str = "fixture-sunrise";
    const URL: &str = "https://list.example/api.json";
    let inventory = Arc::new(Mutex::new(
        json!([{"slug": ID, "display_name": "Sunrise", "context_window": 345_678,
        "input_modalities": ["text", "image"], "supported_reasoning_levels": ["low", "high"], "default_reasoning_level": "high"}]),
    ));
    let requests = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/backend-api/codex/models", get({ let inventory = inventory.clone(); move || {
            let models = inventory.lock().clone(); async move { axum::Json(json!({"models": models})) }
        }}))
        .route("/api.json", get({ let requests = requests.clone(); move |headers: HeaderMap, uri: axum::http::Uri| {
            requests.fetch_add(1, Ordering::SeqCst);
            async move {
                assert!(uri.query().is_none());
                assert!(!headers.contains_key("authorization") && !headers.contains_key("chatgpt-account-id"));
                assert_eq!(headers["if-none-match"], "\"old\"");
                axum::Json(json!({"openai":{"models":{ (ID):{
                    "limit":{"context": 456_789, "input": 300_000, "output": 32_000},
                    "modalities":{"input":["text"], "output":["text"]}, "reasoning":true,
                    "cost":{"input":3,"output":12,"cache_read":0.3},
                    "experimental":{"modes":{"fast":{"cost":{"input":6,"output":24},"provider":{"body":{"service_tier":"priority"}}}}}
                }}}}))
            }
        }}));
    let (http, server) =
        crate::providers::test_https::at_hosts(app, &["chatgpt.com", "list.example"]).await;
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::at(dir.path());
    paths.ensure().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        format!("default_model = \"openai-codex/{ID}\"\n[pricing]\ncatalog_url = \"{URL}\"\n[[provider]]\nid = \"openai-codex\"\nkind = \"openai_codex\"\nbase_url = \"{}\"\ndiscover = true\n", crate::auth::CODEX_BASE_URL),
    )
    .unwrap();
    let auth = AuthStore::load(paths.auth_file()).unwrap();
    auth.set(
        "openai-codex",
        Credential::Oauth {
            access: "fixture".into(),
            refresh: String::new(),
            expires: u64::MAX,
            account_id: Some("fixture-account".into()),
            email: None,
        },
    )
    .unwrap();
    std::fs::write(
        dir.path().join("price-catalog.json"),
        json!({
            "fetched_at": crate::util::now_ms(), "providers":{}, "url":URL, "etag":"\"old\""
        })
        .to_string(),
    )
    .unwrap();
    let engine = Engine::open_with_clients(
        paths,
        EngineOptions { scheduler: false },
        http.clone(),
        Some(http),
    )
    .await
    .unwrap();
    let mut events = engine.subscribe();
    let models = || async {
        let list: Vec<ProviderInfo> =
            call(&engine, Request::ListProviders { refresh: false }).await;
        list.into_iter()
            .find(|p| p.id == "openai-codex")
            .unwrap()
            .models
    };
    let first = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(model) = models().await.into_iter().find(|m| {
                m.id == ID
                    && m.fast
                    && m.facts.as_ref().is_some_and(|f| {
                        f.sources
                            .get("fast")
                            .is_some_and(|o| o.source == FactSource::Catalog)
                            && f.fast_price.is_some()
                    })
            }) {
                break model;
            }
            let _ = events.recv().await;
        }
    })
    .await
    .expect("the listing schedules a same-day catalog download and tells open clients");
    assert_eq!(first.context_window, 345_678);
    assert_eq!(first.max_output, 32_000);
    assert!(
        first.vision,
        "provider modalities beat the catalog's text-only flag"
    );
    assert_eq!(first.default_thinking, ThinkingLevel::High);
    let facts = first.facts.unwrap();
    assert_eq!(facts.catalog_context, Some(456_789));
    assert_eq!(facts.efforts.unwrap(), ["low", "high"]);
    assert_eq!(facts.sources["context_window"].source, FactSource::Provider);
    assert_eq!(facts.sources["fast"].source, FactSource::Catalog);
    assert_eq!(facts.fast_price.unwrap().output, 24.0);
    let work = tempfile::tempdir().unwrap();
    let chat: SessionInfo = call(
        &engine,
        Request::CreateSession {
            cwd: Some(work.path().display().to_string()),
            model: None,
            title: Some("Sunrise history".into()),
            bot_id: None,
            private: false,
            lean: false,
        },
    )
    .await;
    let store = Store::open(&dir.path().join("tessera.db")).unwrap();
    record(
        &store,
        &format!("openai-codex/{ID}"),
        1_000_000,
        100_000,
        0,
        None,
    );
    let report = usage(&engine).await;
    assert!(close(report.total.api_cost_usd, 4.2));
    assert_eq!(requests.load(Ordering::SeqCst), 1);

    *inventory.lock() = json!([{"slug":ID, "supports_fast_mode":false}, {"slug":"sunrise-next"}]);
    engine.0.providers.discovery_test_gate("openai-codex").await;
    let priority = models().await;
    assert!(
        !priority[0].fast,
        "explicit account false beats the catalog's fast entry"
    );
    assert_eq!(
        priority[0].facts.as_ref().unwrap().sources["fast"].source,
        FactSource::Provider
    );
    assert!(priority[1].fast);
    assert_eq!(
        priority[1].facts.as_ref().unwrap().sources["fast"].source,
        FactSource::Builtin
    );
    *inventory.lock() = json!([{"slug":"sunrise-next"}]);
    engine.0.providers.discovery_test_gate("openai-codex").await;
    let roles: ModelRoles = call(&engine, Request::GetModelRoles).await;
    let default = &roles.roles[0];
    assert!(default.retired);
    assert_eq!(default.replacement.as_ref().unwrap().model, "sunrise-next");
    assert_eq!(default.resolved.as_ref().unwrap().model, ID);
    let old: SessionSnapshot = call(
        &engine,
        Request::GetSession {
            session_id: chat.id,
            since_seq: None,
        },
    )
    .await;
    assert_eq!(old.info.model.model, ID);
    server.abort();
}
