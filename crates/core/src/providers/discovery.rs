//! One catalog request per account at a time, with a shared cooldown for all callers.
use super::*;
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Attempt {
    at: Option<Instant>,
    scope: Vec<u8>,
    errors: Vec<(String, LlmError)>,
}

impl Providers {
    #[cfg(test)]
    pub(crate) async fn discovery_test_gate(&self, id: &str) {
        let gate = self.discovery.lock().get(id).cloned().unwrap();
        gate.lock().await.at = None;
        assert!(self.discover(Some(id)).await.is_empty());
    }

    /// Read inventories without changing local server presets. Calls share a
    /// cooldown, including failures.
    pub async fn discover(&self, only: Option<&str>) -> Vec<(String, LlmError)> {
        self.discover_with(only, Duration::ZERO, false).await
    }

    /// Only an explicit user refresh may reread an idle router's presets.
    pub async fn discover_refresh(&self, only: Option<&str>) -> Vec<(String, LlmError)> {
        self.discover_with(only, Duration::ZERO, true).await
    }

    /// Background inventory check every few hours (including empty lists).
    pub async fn discover_stale(&self) -> Vec<(String, LlmError)> {
        self.discover_recent(None, Duration::from_secs(3 * 60 * 60))
            .await
    }

    pub(super) async fn discover_recent(
        &self,
        only: Option<&str>,
        age: Duration,
    ) -> Vec<(String, LlmError)> {
        self.discover_with(only, age, false).await
    }

    async fn discover_with(
        &self,
        only: Option<&str>,
        age: Duration,
        reload: bool,
    ) -> Vec<(String, LlmError)> {
        let ids: Vec<_> = self
            .configs()
            .into_iter()
            .filter(|c| {
                c.discover
                    && c.kind != ProviderKind::ClaudeCode
                    && only.is_none_or(|id| c.id == id)
                    && self.authenticated(c)
            })
            .map(|c| c.id)
            .collect();
        let results = futures::future::join_all(ids.iter().map(|id| async move {
            let Some(cfg) = self.configs().into_iter().find(|c| c.id == *id) else {
                return Vec::new();
            };
            let key = if own_server(&cfg) {
                format!("local:{}", server_address(&cfg.base_url))
            } else {
                id.clone()
            };
            let gate = self.discovery.lock().entry(key).or_default().clone();
            let mut attempt = gate.lock().await;
            // Only a digest is retained, never credentials. A new sign-in or
            // endpoint needs its own catalog; an old response cannot grant access.
            let scope = serde_json::to_vec(&(&cfg, self.auth.get(id)))
                .map(|v| Sha256::digest(v).to_vec())
                .unwrap_or_default();
            let gap = if own_server(&cfg) {
                age.max(Duration::from_secs(5))
            } else if !attempt.errors.is_empty() {
                Duration::from_secs(60)
            } else {
                age.max(Duration::from_secs(60))
            };
            if (attempt.scope == scope || own_server(&cfg))
                && attempt.at.is_some_and(|at| at.elapsed() < gap)
            {
                return attempt.errors.clone();
            }
            attempt.scope = scope;
            attempt.at = Some(Instant::now());
            attempt.errors = self.discover_now(Some(id), reload).await;
            // If credentials changed while awaiting the catalog, the next
            // caller must fetch for the new account rather than cache this one.
            attempt.errors.clone()
        }))
        .await;
        results.into_iter().flatten().collect()
    }
}

impl Providers {
    pub(crate) fn claude_check_due(&self, key: &str, gap: Duration) -> bool {
        !self
            .claude_checked
            .lock()
            .get(key)
            .is_some_and(|at| at.elapsed() < gap)
    }

    pub(crate) fn record_claude_check(&self, key: &str) {
        self.claude_checked
            .lock()
            .insert(key.into(), Instant::now());
    }

    /// Reserve the attempt before awaiting the CLI so concurrent Usage
    /// requests cannot all start it.
    pub(crate) fn claim_claude_check(&self, key: &str, gap: Duration) -> bool {
        let mut checked = self.claude_checked.lock();
        if checked.get(key).is_some_and(|at| at.elapsed() < gap) {
            return false;
        }
        checked.insert(key.into(), Instant::now());
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn cfg(kind: ProviderKind, base_url: String) -> ProviderConfig {
        ProviderConfig {
            id: "fixture".into(),
            name: String::new(),
            kind,
            base_url,
            discover: true,
            models: Vec::new(),
            headers: Default::default(),
            reasoning_replay: Default::default(),
            parallel: None,
        }
    }

    #[test]
    fn claude_subscription_attempts_are_reserved_per_account_for_ten_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        let providers = Providers::new(reqwest::Client::new(), auth, &[]);
        let gap = Duration::from_secs(600);
        assert!(providers.claim_claude_check("one", gap));
        for _ in 0..9 {
            assert!(!providers.claim_claude_check("one", gap));
        }
        assert!(providers.claim_claude_check("two", gap));
        providers
            .claude_checked
            .lock()
            .insert("one".into(), Instant::now() - gap);
        assert!(providers.claim_claude_check("one", gap));
        assert!(!providers.claim_claude_check("two", gap));
    }

    #[tokio::test]
    async fn cloud_catalog_refreshes_coalesce_and_failures_have_a_cooldown() {
        let calls = Arc::new(AtomicUsize::new(0));
        let fail = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route("/models", get({ let calls = calls.clone(); let fail = fail.clone(); move || {
            let calls = calls.clone(); let fail = fail.clone(); async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                if fail.load(Ordering::SeqCst) > 0 { (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":"Try later"}))) }
                else { (axum::http::StatusCode::OK, Json(json!({"models":[{"slug":"new-release","context_window":100000}]}))) }
            }
        }}));
        let (http, task) = test_https::codex(app).await;
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        let sign_in = |value: &str| {
            auth.set(
                "fixture",
                Credential::Oauth {
                    access: value.into(),
                    refresh: String::new(),
                    expires: u64::MAX,
                    account_id: None,
                    email: None,
                },
            )
            .unwrap()
        };
        sign_in("fixture-one");
        let mut config = cfg(ProviderKind::OpenaiCodex, "https://chatgpt.com".into());
        config.models = codex_preset().models;
        config.models.push(ModelConfig {
            id: "manual-choice".into(),
            name: None,
            context_window: None,
            max_output: None,
            reasoning: None,
            vision: None,
            price: None,
            fast: None,
        });
        let providers = Providers::new(http, auth.clone(), &[config]);
        let results =
            futures::future::join_all((0..9).map(|_| providers.discover(Some("fixture")))).await;
        assert!(results.iter().all(Vec::is_empty));
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "nine callers share one catalog request"
        );
        assert_eq!(providers.infos()[0].models[0].id, "new-release");
        let ids: Vec<_> = providers.infos()[0]
            .models
            .iter()
            .map(|m| m.id.clone())
            .collect();
        assert_eq!(
            ids,
            ["new-release"],
            "a complete inventory decides availability, not edits"
        );
        for _ in 0..9 {
            providers
                .discover_recent(Some("fixture"), Duration::from_secs(900))
                .await;
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "Daybreak steps reuse current access"
        );
        sign_in("fixture-two");
        providers.discover(Some("fixture")).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "new sign-in gets its own catalog"
        );
        let gate = providers.discovery.lock()["fixture"].clone();
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(61));
        fail.store(1, Ordering::SeqCst);
        assert!(!providers.discover(Some("fixture")).await.is_empty());
        assert!(!providers.discover(Some("fixture")).await.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 3, "failures are cached too");
        fail.store(0, Ordering::SeqCst);
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(61));
        assert!(
            providers
                .discover_recent(Some("fixture"), Duration::from_secs(900))
                .await
                .is_empty()
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            4,
            "failed Daybreak checks retry after one minute, not fifteen"
        );
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(3 * 60 * 60 + 1));
        assert!(providers.discover_stale().await.is_empty());
        providers.discover_stale().await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            5,
            "periodic discovery only revisits stale inventories"
        );
        auth.remove("fixture").unwrap();
        providers.discover_stale().await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            5,
            "signed-out accounts aren't queried"
        );
        task.abort();
    }

    #[tokio::test]
    async fn anthropic_refresh_reads_all_pages() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route("/v1/models", get({ let calls = calls.clone(); move |axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move { Json(if q.contains_key("after_id") {
                json!({"data":[{"id":"claude-older","display_name":"Older"}], "has_more":false})
            } else {
                json!({"data":[{"id":"claude-new-release","display_name":"New"}], "has_more":true, "last_id":"claude-new-release"})
            }) }
        }}));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        auth.set(
            "fixture",
            Credential::ApiKey {
                key: "fixture".into(),
            },
        )
        .unwrap();
        let providers = Providers::new(
            reqwest::Client::new(),
            auth,
            &[cfg(ProviderKind::Anthropic, url)],
        );
        assert!(providers.discover(Some("fixture")).await.is_empty());
        assert_eq!(providers.infos()[0].models.len(), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        task.abort();
    }

    #[tokio::test]
    async fn local_refresh_reloads_router_inventory_without_touching_sleeping_models() {
        let inventory = Arc::new(Mutex::new(
            json!({"data":[{"id":"old","owned_by":"llamacpp","status":{"value":"unloaded"}}]}),
        ));
        let reloads = Arc::new(AtomicUsize::new(0));
        let props = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/v1/models",
                get({
                    let inventory = inventory.clone();
                    move || {
                        let v = inventory.lock().clone();
                        async move { Json(v) }
                    }
                }),
            )
            .route(
                "/models",
                get({
                    let reloads = reloads.clone();
                    move || {
                        reloads.fetch_add(1, Ordering::SeqCst);
                        async { Json(json!({})) }
                    }
                }),
            )
            .route(
                "/props",
                get({
                    let props = props.clone();
                    move || {
                        props.fetch_add(1, Ordering::SeqCst);
                        async { Json(json!({})) }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        let providers = Providers::new(
            reqwest::Client::new(),
            auth,
            &[cfg(ProviderKind::OpenaiChat, url)],
        );
        providers.discover(Some("fixture")).await;
        assert_eq!(
            reloads.load(Ordering::SeqCst),
            0,
            "ordinary discovery never reloads presets"
        );
        let key = format!("local:{}", server_address(&providers.configs()[0].base_url));
        let gate = providers.discovery.lock()[&key].clone();
        providers.discover_refresh(Some("fixture")).await;
        assert_eq!(
            reloads.load(Ordering::SeqCst),
            0,
            "refresh has a minimum interval too"
        );
        assert_eq!(providers.infos()[0].models[0].id, "old");
        *inventory.lock() =
            json!({"data":[{"id":"new","owned_by":"llamacpp","status":{"value":"unloaded"}}]});
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(6));
        providers.discover_refresh(Some("fixture")).await;
        assert_eq!(providers.infos()[0].models[0].id, "new");
        *inventory.lock() = json!({"data":[]});
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(6));
        providers.discover_refresh(Some("fixture")).await;
        assert!(
            providers.infos()[0].models.is_empty(),
            "empty successful lists clear removed models"
        );
        assert_eq!(reloads.load(Ordering::SeqCst), 2);
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(6));
        providers.discover_refresh(Some("fixture")).await;
        assert_eq!(
            reloads.load(Ordering::SeqCst),
            3,
            "an empty router still remembers how to discover presets"
        );
        *inventory.lock() =
            json!({"data":[{"id":"starting","owned_by":"llamacpp","status":{"value":"loading"}}]});
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(6));
        providers.discover_refresh(Some("fixture")).await;
        assert_eq!(
            reloads.load(Ordering::SeqCst),
            3,
            "never preset-reload active or unknown instances"
        );
        *inventory.lock() = json!({"unexpected":"not a model list"});
        gate.lock().await.at = Some(Instant::now() - Duration::from_secs(6));
        assert!(!providers.discover_refresh(Some("fixture")).await.is_empty());
        assert_eq!(
            providers.infos()[0].models[0].id,
            "starting",
            "invalid responses retain the last good list"
        );
        assert_eq!(
            props.load(Ordering::SeqCst),
            0,
            "sleeping models are never requested"
        );
        task.abort();
    }
}
