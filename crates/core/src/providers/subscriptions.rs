//! Passive account usage check, using the same endpoint as the open-source Codex CLI.
use super::*;
use std::time::Duration;

const CHECK_EVERY: Duration = Duration::from_secs(10 * 60);

const MAX_REPLY: usize = 1_048_576;

async fn usage_payload(mut reply: reqwest::Response) -> anyhow::Result<Option<serde_json::Value>> {
    llm::check_redirect(&reply)?;
    if !reply.status().is_success() || reply.content_length().is_some_and(|n| n > MAX_REPLY as u64)
    {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        if chunk.len() > MAX_REPLY - bytes.len() {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

impl Providers {
    /// Shared by Usage and the periodic check. Reserve before doing I/O,
    /// including failures, so multiple devices cannot cause a request storm.
    pub(crate) async fn recheck_chatgpt_plans(&self) {
        let configs = self.configs();
        futures::future::join_all(
            configs
                .iter()
                .filter(|c| {
                    c.kind == ProviderKind::OpenaiCodex
                        && matches!(self.auth.get(&c.id), Some(Credential::Oauth { .. }))
                })
                .map(|cfg| async move {
                    {
                        let mut checked = self.subscription_checked.lock();
                        if checked
                            .get(&cfg.id)
                            .is_some_and(|at| at.elapsed() < CHECK_EVERY)
                        {
                            return;
                        }
                        checked.insert(cfg.id.clone(), tokio::time::Instant::now());
                    }
                    // A failed check keeps the last known plan. Never log a response
                    // body, token or account identity.
                    let _ = tokio::time::timeout(
                        Duration::from_secs(8),
                        self.recheck_chatgpt_plan(cfg),
                    )
                    .await;
                }),
        )
        .await;
    }

    async fn recheck_chatgpt_plan(&self, cfg: &ProviderConfig) -> anyhow::Result<()> {
        if !codex_origin(&cfg.base_url) {
            return Ok(());
        }
        let (mut token, mut account) = self.auth.oauth_access(&self.http, &cfg.id).await?;
        let base = cfg.base_url.trim_end_matches('/');
        // Codex backend-client/src/client/rate_limit_resets.rs, rate_limit_status_url.
        let url = match base.strip_suffix("/backend-api/codex") {
            Some(origin) => format!("{origin}/backend-api/wham/usage"),
            None => format!("{base}/api/codex/usage"),
        };
        let get = |token: &str, account: Option<&str>| {
            let mut request = self.http.get(&url).bearer_auth(token).header(
                "user-agent",
                format!("tessera/{}", env!("CARGO_PKG_VERSION")),
            );
            if let Some(account) = account {
                request = request.header("chatgpt-account-id", account);
            }
            request.send()
        };
        let mut reply = get(&token, account.as_deref()).await?;
        // A plan change revokes the token before it expires: renew it, and
        // the check reports the new plan.
        if reply.status() == reqwest::StatusCode::UNAUTHORIZED
            && self
                .renew_rejected(cfg, &[("authorization".into(), format!("Bearer {token}"))])
                .await
            && let Some(Credential::Oauth {
                access, account_id, ..
            }) = self.auth.get(&cfg.id)
        {
            (token, account) = (access, account_id);
            reply = get(&token, account.as_deref()).await?;
        }
        let Some(payload) = usage_payload(reply).await? else {
            return Ok(());
        };
        // A logout, new sign-in or endpoint change while awaiting this reply
        // must not apply the previous account's plan or limits.
        if !matches!(self.auth.get(&cfg.id), Some(Credential::Oauth { access, account_id, .. }) if access == token && account_id == account)
            || !self
                .configs()
                .iter()
                .any(|c| c.id == cfg.id && c.base_url == cfg.base_url && c.kind == cfg.kind)
        {
            return Ok(());
        }
        if let Some(raw) = payload.get("plan_type").and_then(serde_json::Value::as_str)
            && let Some((plan, _)) = crate::pricing::standard_plan(cfg.kind, raw)
        {
            self.auth.observe_plan(&cfg.id, plan);
        }
        // A missing field is not a report. An explicit null clears old windows.
        if let Some(limits) = payload
            .get("rate_limit")
            .filter(|v| v.is_object() || v.is_null())
        {
            let now = crate::util::now_ms();
            let windows = ["primary_window", "secondary_window"]
                .iter()
                .filter_map(|key| {
                    let v = limits.get(key)?.as_object()?;
                    let minutes = v.get("limit_window_seconds")?.as_u64()? / 60;
                    if minutes == 0 {
                        return None;
                    }
                    let (window, label) = crate::limits::window_of_length(minutes);
                    Some(tessera_proto::PlanLimit {
                        window,
                        label,
                        used_percent: v
                            .get("used_percent")
                            .and_then(serde_json::Value::as_f64)
                            .filter(|p| p.is_finite() && *p >= 0.0),
                        status: None,
                        resets_at: v
                            .get("reset_at")
                            .and_then(serde_json::Value::as_u64)
                            .map(|s| s.saturating_mul(1000)),
                        updated_at: now,
                    })
                })
                .collect();
            self.limits
                .record(&cfg.id, windows, crate::limits::Report::All);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn an_alternate_address_is_not_used_for_chatgpt_sign_in() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().fallback({
            let calls = calls.clone();
            move || async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Json(json!({"plan_type":"plus"}))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut cfg = codex_preset();
        cfg.base_url = format!(
            "http://{}/backend-api/codex",
            listener.local_addr().unwrap()
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        auth.set(
            &cfg.id,
            Credential::Oauth {
                access: "only-a-fixture".into(),
                refresh: String::new(),
                expires: u64::MAX,
                account_id: Some("fixture-account".into()),
                email: None,
            },
        )
        .unwrap();
        let providers = Providers::new(reqwest::Client::new(), auth, std::slice::from_ref(&cfg));
        providers.recheck_chatgpt_plans().await;
        let Err(error) = providers.headers(&cfg, "chat").await else {
            panic!("the alternate address was accepted");
        };
        assert_eq!(error.kind, ErrorKind::Auth);
        assert!(error.to_string().contains("official address"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(providers.headers(&codex_preset(), "chat").await.is_ok());
        assert!(codex_origin("https://CHATGPT.com:443/a/different/path"));
        assert!(!codex_origin("http://chatgpt.com"));
        assert!(!codex_origin("https://chatgpt.com:8443"));
        assert!(!codex_origin("https://chatgpt.com.example.org"));
        server.abort();
    }

    #[tokio::test]
    async fn usage_reads_at_most_one_megabyte_without_a_length_header() {
        use axum::body::{Body, Bytes};
        let app = Router::new().route(
            "/{tail}",
            get(
                |axum::extract::Path(tail): axum::extract::Path<usize>| async move {
                    let start = Bytes::from_static(br#"{"plan_type":"plus"}"#);
                    let space = Bytes::from(vec![b' '; MAX_REPLY - start.len()]);
                    Body::from_stream(futures::stream::iter(
                        [start, space, Bytes::from(vec![b' '; tail])]
                            .into_iter()
                            .map(Ok::<_, std::io::Error>),
                    ))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = reqwest::Client::new();
        for extra in [0, 1] {
            let response = http.get(format!("{base}/{extra}")).send().await.unwrap();
            assert_eq!(response.content_length(), None);
            let result = usage_payload(response).await.unwrap();
            assert_eq!(result, (extra == 0).then(|| json!({"plan_type":"plus"})));
        }
        server.abort();
    }

    #[tokio::test]
    async fn checks_coalesce_are_throttled_even_on_failure_and_follow_plans() {
        let calls = Arc::new(AtomicUsize::new(0));
        let plan = Arc::new(Mutex::new("pro".to_string()));
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let app = Router::new().route(
            "/backend-api/wham/usage",
            get({
                let (calls, plan, fail) = (calls.clone(), plan.clone(), fail.clone());
                move || {
                    let (calls, plan, fail) = (calls.clone(), plan.clone(), fail.clone());
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        if fail.load(Ordering::SeqCst) {
                            return (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                        }
                        (
                            axum::http::StatusCode::OK,
                            Json(json!({"plan_type":plan.lock().clone()})),
                        )
                    }
                }
            }),
        );
        let (http, server) = test_https::codex(app).await;
        let mut cfg = codex_preset();
        cfg.discover = false;
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(AuthStore::load(dir.path().join("auth.json")).unwrap());
        auth.set(
            CODEX_PROVIDER,
            Credential::Oauth {
                access: "fixture-only".into(),
                refresh: String::new(),
                expires: u64::MAX,
                account_id: None,
                email: None,
            },
        )
        .unwrap();
        let sub = Arc::new(Mutex::new(crate::config::SubscriptionConfig::default()));
        auth.on_plan(Arc::new({
            let sub = sub.clone();
            move |_, plan| {
                crate::pricing::follow_plan(&mut sub.lock(), ProviderKind::OpenaiCodex, plan, 0);
            }
        }));
        let providers = Providers::new(http, auth.clone(), &[cfg]);
        futures::future::join_all((0..9).map(|_| providers.recheck_chatgpt_plans())).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(sub.lock().monthly_usd, Some(200.0));
        *plan.lock() = "plus".into();
        providers.recheck_chatgpt_plans().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let expire = || {
            providers.subscription_checked.lock().insert(
                CODEX_PROVIDER.into(),
                tokio::time::Instant::now() - CHECK_EVERY,
            );
        };
        expire();
        providers.recheck_chatgpt_plans().await;
        assert_eq!(sub.lock().monthly_usd, Some(20.0));
        assert_eq!(
            sub.lock().plan_changes[0],
            "ChatGPT plan changed from Pro 200 to Plus on 1970-01-01"
        );
        // A custom fee belongs to its plan: another plan brings its own price.
        sub.lock().monthly_usd = Some(12.0);
        *plan.lock() = "pro".into();
        expire();
        providers.recheck_chatgpt_plans().await;
        assert_eq!(sub.lock().monthly_usd, Some(200.0));
        assert_eq!(
            sub.lock().plan_changes[1],
            "ChatGPT plan changed from Plus to Pro 200 on 1970-01-01"
        );
        fail.store(true, Ordering::SeqCst);
        expire();
        providers.recheck_chatgpt_plans().await;
        providers.recheck_chatgpt_plans().await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            4,
            "failures have the same cooldown"
        );
        assert_eq!(sub.lock().plan.as_deref(), Some("Pro 200"));
        expire();
        auth.remove(CODEX_PROVIDER).unwrap();
        providers.recheck_chatgpt_plans().await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            4,
            "signed-out accounts are not queried"
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_plan_change_that_revokes_the_token_is_followed_without_a_new_sign_in() {
        use axum::routing::post;
        // ChatGPT after an upgrade: the old token is refused before its
        // expiry, a renewed one reports the new plan.
        let app = Router::new()
            .route(
                "/backend-api/wham/usage",
                get(|headers: axum::http::HeaderMap| async move {
                    if headers
                        .get("authorization")
                        .is_some_and(|v| v == "Bearer revoked")
                    {
                        (
                            axum::http::StatusCode::UNAUTHORIZED,
                            Json(json!({"error": {"message": "Your authentication token has expired. Please try refreshing it."}})),
                        )
                    } else {
                        (axum::http::StatusCode::OK, Json(json!({"plan_type": "plus"})))
                    }
                }),
            )
            .route(
                "/oauth/token",
                post(|| async { Json(json!({"access_token": "renewed", "refresh_token": "next"})) }),
            );
        let (http, server) = test_https::codex(app).await;
        let mut cfg = codex_preset();
        cfg.discover = false;
        let dir = tempfile::tempdir().unwrap();
        let auth = Arc::new(
            AuthStore::load(dir.path().join("auth.json"))
                .unwrap()
                .with_token_base("https://chatgpt.com"),
        );
        auth.set(
            CODEX_PROVIDER,
            Credential::Oauth {
                access: "revoked".into(),
                refresh: "current".into(),
                expires: u64::MAX,
                account_id: None,
                email: None,
            },
        )
        .unwrap();
        // The owner's Usage page: Free, with the $200 kept from Pro.
        let sub = Arc::new(Mutex::new(crate::config::SubscriptionConfig {
            plan: Some("Free".into()),
            detected_plan: Some("Free".into()),
            monthly_usd: Some(200.0),
            ..Default::default()
        }));
        auth.on_plan(Arc::new({
            let sub = sub.clone();
            move |_, plan| {
                crate::pricing::follow_plan(&mut sub.lock(), ProviderKind::OpenaiCodex, plan, 0);
            }
        }));
        let providers = Providers::new(http, auth.clone(), &[cfg]);
        providers.recheck_chatgpt_plans().await;
        assert_eq!(sub.lock().plan.as_deref(), Some("Plus"));
        assert_eq!(sub.lock().monthly_usd, Some(20.0));
        assert_eq!(
            sub.lock().plan_changes,
            ["ChatGPT plan changed from Free to Plus on 1970-01-01"]
        );
        assert!(matches!(
            auth.get(CODEX_PROVIDER),
            Some(Credential::Oauth { access, refresh, .. }) if access == "renewed" && refresh == "next"
        ));
        server.abort();
    }
}
