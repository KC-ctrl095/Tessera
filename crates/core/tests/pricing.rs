//! Public engine checks for price discovery and Usage.

use std::time::Duration;
use tessera_core::{
    Engine, EngineOptions,
    config::Paths,
    store::{Store, UsageRecord},
};
use tessera_proto::*;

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

#[tokio::test]
async fn without_the_catalog_unknown_prices_are_listed() {
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let hits = calls.clone();
    let app = axum::Router::new().fallback(move || {
        let hits = hits.clone();
        async move {
            hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            "{}"
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (catalog, url) in [
        ("true", format!("{url}/broken.json")),
        ("true", "http://127.0.0.1:9/api.json".to_string()),
        ("false", format!("{url}/api.json")),
    ] {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("config.toml"),
            format!("[pricing]\ncatalog = {catalog}\ncatalog_url = \"{url}\"\n"),
        )
        .unwrap();
        let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        {
            let store = Store::open(&dir.path().join("tessera.db")).unwrap();
            record(&store, "openai-codex/gpt-6.1-sol", 1000, 100, 0, None);
        }
        let started = std::time::Instant::now();
        let r = usage(&engine).await;
        assert!(started.elapsed() < Duration::from_secs(6));
        assert_eq!(r.unpriced, vec!["openai-codex/gpt-6.1-sol".to_string()]);
        assert!(r.total.api_cost_usd.is_none() && r.total.cost_usd.is_none());
        assert!(!dir.path().join("price-catalog.json").exists());
    }
    // Turned off: never asked.
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    server.abort();
}
