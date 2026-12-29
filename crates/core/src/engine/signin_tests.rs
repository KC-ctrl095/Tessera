//! ChatGPT's sign-in against a made-up OpenAI: everything it can answer, and
//! what must never leave the server.
use super::*;
use crate::providers::test_https;
use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use serde_json::json;
use std::collections::VecDeque;
use std::time::Duration;
use tessera_proto::SignIn;
use tessera_signin::PORTS;

/// A token as OpenAI writes them: only its middle part says something.
fn token(plan: &str, account: &str, serial: usize) -> String {
    use base64::Engine as _;
    let claims = json!({
        "exp": now_ms() / 1000 + 86_400,
        "email": "person@example.test",
        "serial": serial,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": account, "chatgpt_plan_type": plan,
        },
    });
    let body = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
    format!("made-up.{body}.sign")
}

#[derive(Default)]
struct Made {
    /// What the next questions "is the code typed in?" get; then `approved` decides.
    polls: VecDeque<(u16, Value)>,
    approved: bool,
    /// A code that ran out.
    over: Option<&'static str>,
    asked: usize,
    codes: usize,
    /// What the next token requests get; then a good answer.
    tokens: VecDeque<(u16, Value)>,
    forms: Vec<HashMap<String, String>>,
    account: Option<String>,
    /// What the model list answers instead of its models.
    models: Option<(u16, Value)>,
    /// The next token answers come only after this long.
    slow: Option<Duration>,
}

type OpenAi = Arc<Mutex<Made>>;

fn answer((status, body): (u16, Value)) -> (StatusCode, Json<Value>) {
    (StatusCode::from_u16(status).unwrap(), Json(body))
}

async fn openai() -> (OpenAi, reqwest::Client, tokio::task::JoinHandle<()>) {
    let made = OpenAi::default();
    let app = axum::Router::new()
        .route(
            "/api/accounts/deviceauth/usercode",
            post(|State(m): State<OpenAi>| async move {
                let mut m = m.lock();
                m.codes += 1;
                let n = m.codes;
                Json(json!({"user_code": format!("CODE-{n:04}"), "device_auth_id": format!("device-secret-{n}"), "interval": "1"}))
            }),
        )
        .route(
            "/api/accounts/deviceauth/token",
            post(|State(m): State<OpenAi>, Json(body): Json<Value>| async move {
                let mut m = m.lock();
                m.asked += 1;
                if m.over.is_some_and(|over| body["user_code"] == over) {
                    return answer((403, json!({"error": {"code": "deviceauth_user_code_expired"}})));
                }
                if let Some(next) = m.polls.pop_front() {
                    return answer(next);
                }
                // Only the newest code was typed in.
                let newest = body["user_code"] == json!(format!("CODE-{:04}", m.codes));
                if m.approved && newest {
                    return answer((200, json!({"authorization_code": "code-secret", "code_challenge": "c", "code_verifier": "verifier-secret"})));
                }
                answer((403, json!({"error": {"code": "deviceauth_authorization_unknown"}})))
            }),
        )
        .route(
            "/oauth/token",
            post(|State(m): State<OpenAi>, body: String| async move {
                let form = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
                let (next, slow) = {
                    let mut m = m.lock();
                    m.forms.push(form);
                    let n = m.forms.len();
                    let account = m.account.clone().unwrap_or_else(|| "account-1".into());
                    let good = (200, json!({
                        "access_token": token("plus", &account, n),
                        "id_token": token("plus", &account, n),
                        "refresh_token": format!("refresh-secret-{n}"),
                    }));
                    (m.tokens.pop_front().unwrap_or(good), m.slow)
                };
                if let Some(wait) = slow {
                    tokio::time::sleep(wait).await;
                }
                answer(next)
            }),
        )
        .route(
            "/backend-api/codex/models",
            get(|State(m): State<OpenAi>| async move {
                answer(m.lock().models.clone().unwrap_or((200, json!({"models": [
                    {"slug": "fixture-large", "context_window": 100_000},
                    {"slug": "fixture-small", "context_window": 50_000},
                ]}))))
            }),
        )
        .with_state(made.clone());
    let (http, task) = test_https::at_hosts(app, &["auth.openai.com", "chatgpt.com"]).await;
    (made, http, task)
}

async fn open(dir: &tempfile::TempDir, http: &reqwest::Client) -> Engine {
    let config = dir.path().join("config.toml");
    if !config.exists() {
        std::fs::write(
            &config,
            "[security]\nsandbox = \"off\"\n[pricing]\ncatalog = false\n[lsp]\nenabled = false\n[[provider]]\nid = \"openai-codex\"\nname = \"ChatGPT (subscription)\"\nkind = \"openai_codex\"\nbase_url = \"https://chatgpt.com/backend-api/codex\"\ndiscover = true\n",
        )
        .unwrap();
    }
    Engine::open_with_http(
        Paths::at(dir.path()),
        EngineOptions { scheduler: false },
        http.clone(),
    )
    .await
    .unwrap()
}

async fn ask(e: &Engine, req: Request) -> Value {
    e.handle(req, None).await.unwrap()
}

/// Whether ChatGPT is signed in within `secs`.
async fn signed_in(e: &Engine, secs: u64) -> bool {
    for _ in 0..secs * 20 {
        if e.0.auth.get(CODEX_PROVIDER).is_some() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn failures(events: &mut broadcast::Receiver<Event>) -> Vec<String> {
    let mut said = Vec::new();
    while let Ok(e) = events.try_recv() {
        if let Event::Notice {
            level: NoticeLevel::Error,
            message,
            ..
        } = e
        {
            said.push(message);
        }
    }
    said
}

fn old_start() -> Request {
    Request::StartOauth {
        provider: CODEX_PROVIDER.into(),
    }
}

// ---- what was wrong before, seen through the messages older apps send ----

#[tokio::test]
async fn an_attempt_given_up_says_nothing_later() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let mut events = e.subscribe();
    ask(&e, old_start()).await;
    // The first one ran out at OpenAI; meanwhile a second one was begun.
    made.lock().over = Some("CODE-0001");
    ask(&e, old_start()).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    made.lock().approved = true;
    assert!(signed_in(&e, 10).await, "the second attempt goes on");
    assert_eq!(failures(&mut events), Vec::<String>::new());
}

#[tokio::test]
async fn trouble_on_the_way_does_not_end_the_wait_for_the_code() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    made.lock().polls = VecDeque::from([
        (502, json!("Bad gateway")),
        (403, json!({})),
        (500, json!({"error": "again"})),
    ]);
    made.lock().approved = true;
    let mut events = e.subscribe();
    ask(&e, old_start()).await;
    assert!(signed_in(&e, 40).await);
    assert_eq!(failures(&mut events), Vec::<String>::new());
}

#[tokio::test]
async fn a_restart_of_the_server_goes_on_with_the_attempt() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    ask(&e, old_start()).await;
    drop(e);
    let e = open(&dir, &http).await;
    made.lock().approved = true;
    assert!(signed_in(&e, 15).await);
}

// ---- a sign-in that ends later ----

fn login(refresh: &str, expires: u64) -> Credential {
    Credential::Oauth {
        access: format!("access-of-{refresh}"),
        refresh: refresh.into(),
        expires,
        account_id: Some("account-1".into()),
        email: None,
    }
}

fn refresh_of(e: &Engine) -> Option<String> {
    match e.0.auth.get(CODEX_PROVIDER) {
        Some(Credential::Oauth { refresh, .. }) => Some(refresh),
        _ => None,
    }
}

#[tokio::test]
async fn every_way_openai_says_it_is_over_ends_the_sign_in_and_nothing_else_does() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    for (status, body, over) in [
        (
            400,
            json!({"error": {"code": "refresh_token_reused"}}),
            true,
        ),
        (
            400,
            json!({"error": {"code": "refresh_token_expired"}}),
            true,
        ),
        (
            403,
            json!({"error": {"code": "refresh_token_invalidated"}}),
            true,
        ),
        (400, json!({"error": "invalid_grant"}), true),
        (401, json!({}), true),
        (400, json!({"error": "invalid_request"}), false),
        (429, json!({}), false),
        (503, json!({}), false),
    ] {
        e.0.auth.set(CODEX_PROVIDER, login("held", 1)).unwrap();
        // (A server's trouble is asked about once more.)
        made.lock().tokens = VecDeque::from([(status, body.clone()), (status, body.clone())]);
        assert!(e.0.auth.oauth_access(&http, CODEX_PROVIDER).await.is_err());
        assert_eq!(refresh_of(&e).is_none(), over, "{status} {body}");
    }
}

#[tokio::test]
async fn stop_while_a_token_is_renewed_does_not_lose_the_new_one() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    e.0.auth.set(CODEX_PROVIDER, login("held", 1)).unwrap();
    made.lock().slow = Some(Duration::from_millis(600));
    // The person presses Stop: the turn's request is dropped on its way.
    let asked = e.0.auth.oauth_access(&http, CODEX_PROVIDER);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), asked)
            .await
            .is_err()
    );
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(refresh_of(&e).as_deref(), Some("refresh-secret-1"));
}

#[tokio::test]
async fn a_new_sign_in_is_not_undone_by_a_renewal_that_was_on_its_way() {
    for refused in [false, true] {
        let (made, http, _task) = openai().await;
        let dir = tempfile::tempdir().unwrap();
        let e = open(&dir, &http).await;
        e.0.auth.set(CODEX_PROVIDER, login("held", 1)).unwrap();
        made.lock().slow = Some(Duration::from_millis(500));
        if refused {
            made.lock().tokens = VecDeque::from([(401, json!({}))]);
        }
        let (_, ()) = tokio::join!(e.0.auth.oauth_access(&http, CODEX_PROVIDER), async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            e.0.auth
                .set(CODEX_PROVIDER, login("newer", u64::MAX))
                .unwrap();
        });
        assert_eq!(refresh_of(&e).as_deref(), Some("newer"), "{refused}");
    }
}

// ---- the browser way, and the code beside it ----

fn start(way: &str) -> Request {
    Request::StartSignIn {
        provider: CODEX_PROVIDER.into(),
        way: way.into(),
        port: (way == "browser").then_some(1455),
        here: false,
        id: None,
    }
}

#[tokio::test]
async fn openais_trouble_at_the_last_step_does_not_end_the_sign_in() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let s = sign_in(&e, start("browser"), None).await;
    made.lock().tokens = VecDeque::from([(502, json!("Bad gateway")), (503, json!({}))]);
    let state = asks(&s)["state"].clone();
    let now = sign_in(
        &e,
        back(&s, format!("code=code-secret&state={state}")),
        None,
    )
    .await;
    assert_eq!(now.state, "signed_in", "{:?}", now.message);
    assert_eq!(made.lock().forms.len(), 3);
}

async fn sign_in(e: &Engine, req: Request, device: Option<&str>) -> SignIn {
    serde_json::from_value(e.handle(req, device).await.unwrap()).unwrap()
}

async fn see(e: &Engine, s: &SignIn, device: Option<&str>) -> SignIn {
    sign_in(e, Request::GetSignIn { id: s.id.clone() }, device).await
}

fn back(s: &SignIn, answer: String) -> Request {
    Request::AnswerSignIn {
        id: s.id.clone(),
        answer,
    }
}

fn asks(s: &SignIn) -> HashMap<String, String> {
    let url = url::Url::parse(s.url.as_deref().expect("a page to open")).unwrap();
    assert_eq!(
        url.origin().ascii_serialization(),
        "https://auth.openai.com"
    );
    assert_eq!(url.path(), "/oauth/authorize");
    url.query_pairs().into_owned().collect()
}

/// Until it is no longer `state`, 15 seconds at most.
async fn after(e: &Engine, s: &SignIn, state: &str) -> SignIn {
    for _ in 0..300 {
        let now = see(e, s, None).await;
        if now.state != state {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("still {state}");
}

/// All that was logged while `work` ran on this thread.
async fn logged<T>(work: impl Future<Output = T>) -> (T, String) {
    #[derive(Clone, Default)]
    struct Kept(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Kept {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let kept = Kept::default();
    let to = kept.clone();
    let _second = super::test_support::second_listener();
    let sub = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_writer(move || to.clone())
        .finish();
    let guard = tracing::subscriber::set_default(sub);
    let out = work.await;
    drop(guard);
    let text = String::from_utf8(kept.0.lock().clone()).unwrap();
    (out, text)
}

#[tokio::test]
async fn the_page_leads_back_and_nothing_secret_leaves_the_server() {
    let ((), log) = logged(async {
        let (made, http, _task) = openai().await;
        let dir = tempfile::tempdir().unwrap();
        let e = open(&dir, &http).await;
        let mut events = e.subscribe();
        let phone = paired(&e, "phone");
        let phone = Some(phone.as_str());
        let s = sign_in(&e, start("browser"), phone).await;
        assert_eq!((s.state.as_str(), s.code.as_ref()), ("waiting", None));
        assert!(s.left_ms > 14 * 60_000);
        let asked = asks(&s);
        // As OpenAI's own program asks, under our own name.
        for (name, value) in [
            ("response_type", "code"),
            ("redirect_uri", "http://127.0.0.1:1455/auth/callback"),
            ("code_challenge_method", "S256"),
            ("codex_cli_simplified_flow", "true"),
            ("id_token_add_organizations", "true"),
            ("originator", "tessera"),
        ] {
            assert_eq!(asked[name], value, "{name}");
        }
        assert!(asked["scope"].contains("offline_access") && asked["state"].len() >= 43);
        assert!(!asked.contains_key("prompt"));

        // Another program or page of that computer calls the address.
        for wrong in [
            "",
            "code=stolen",
            "code=stolen&state=",
            "code=stolen&state=guess",
            "error=access_denied&state=guess",
            "error=access_denied",
        ] {
            assert!(
                e.handle(back(&s, wrong.into()), phone).await.is_err(),
                "{wrong}"
            );
        }
        assert_eq!(see(&e, &s, phone).await.state, "waiting");
        // Nobody but the device that began it is told of it or can answer it.
        let mine = format!(
            "code=code-secret&state={}.onboarding_entrypoint=life_sciences",
            asked["state"]
        );
        for other in [None, Some("tablet")] {
            assert_eq!(see(&e, &s, other).await.state, "gone");
            assert_eq!(
                sign_in(&e, back(&s, mine.clone()), other).await.state,
                "gone"
            );
        }
        assert!(made.lock().forms.is_empty(), "nothing was exchanged yet");

        // The whole address, as someone pastes it.
        let whole = format!("  http://127.0.0.1:1455/auth/callback?{mine}#x \n");
        let done = sign_in(&e, back(&s, whole), phone).await;
        assert_eq!(done.state, "signed_in", "{done:?}");
        assert_eq!(done.account.as_deref(), Some("person@example.test"));
        assert_eq!(done.plan.as_deref(), Some("Plus"));
        assert_eq!(done.url, None);
        let form = made.lock().forms[0].clone();
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(form["code"], "code-secret");
        assert_eq!(form["redirect_uri"], asked["redirect_uri"]);
        use base64::Engine as _;
        use sha2::Digest as _;
        let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(sha2::Sha256::digest(form["code_verifier"].as_bytes()));
        assert_eq!(challenge, asked["code_challenge"]);
        assert!(form["code_verifier"].len() >= 43);

        // The page is loaded again: the code isn't used twice.
        assert_eq!(sign_in(&e, back(&s, mine), phone).await.state, "signed_in");
        assert_eq!(made.lock().forms.len(), 1);
        // Ready to answer: this account's models, and one of them chosen.
        let infos = e.0.providers.infos();
        let p = infos.iter().find(|p| p.id == CODEX_PROVIDER).unwrap();
        assert_eq!(p.models[0].id, "fixture-large");
        assert_eq!(p.account.as_deref(), Some("person@example.test"));
        assert_eq!(
            e.0.config.read().default_model.as_deref(),
            Some("openai-codex/fixture-large")
        );
        let mut told = String::new();
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, Event::Notice { .. }), "{event:?}");
            told += &serde_json::to_string(&event).unwrap();
        }
        assert!(told.contains("providers_changed"));
        let seen = format!(
            "{told}{done:?}{s:?}{}",
            serde_json::to_string(&infos).unwrap()
        );
        for secret in [
            "refresh-secret",
            "code-secret",
            "made-up.",
            form["code_verifier"].as_str(),
        ] {
            assert!(!seen.contains(secret), "{secret}");
        }
        // Nothing of it is kept once it is done.
        assert!(e.0.auth.pending_sign_ins().is_empty());
        tracing::info!("the end");
    })
    .await;
    assert!(log.contains("the end"));
    for secret in [
        "refresh-secret",
        "code-secret",
        "made-up.",
        "verifier-secret",
        "device-secret",
    ] {
        assert!(!log.contains(secret), "{secret} in the log");
    }
}

#[tokio::test]
async fn what_went_wrong_is_said_where_it_was_begun() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let mut events = e.subscribe();
    for (answer, tokens, why) in [
        (
            "error=access_denied&error_description=The+user+said+no",
            None,
            "cancelled",
        ),
        (
            "error=access_denied&error_description=missing_codex_entitlement",
            None,
            "no_access",
        ),
        ("error=server_error", None, "refused"),
        ("nothing=else", None, "refused"),
        // What OpenAI repeats of the code is not repeated here.
        (
            "code=code-secret",
            Some((
                400,
                json!({"error": "invalid_grant", "error_description": "code-secret is spent"}),
            )),
            "refused",
        ),
        ("code=code-secret", Some((503, json!({}))), "offline"),
    ] {
        let s = sign_in(&e, start("browser"), None).await;
        // (Trouble of OpenAI's own is asked about three times.)
        let times = tokens
            .as_ref()
            .map_or(0, |(s, _)| if *s < 500 { 1 } else { 3 });
        made.lock()
            .tokens
            .extend(std::iter::repeat_n(tokens, times).flatten());
        let state = asks(&s)["state"].clone();
        let (now, log) = logged(sign_in(
            &e,
            back(&s, format!("{answer}&state={state}")),
            None,
        ))
        .await;
        assert_eq!(
            (now.state.as_str(), now.why.as_deref()),
            ("failed", Some(why))
        );
        assert!(
            now.message
                .is_some_and(|m| m.ends_with(['.', '?']) && !m.contains("HTTP"))
        );
        assert!(!log.contains("code-secret"), "{log}");
        // It stands there until the person has seen it.
        assert_eq!(see(&e, &s, None).await.state, "failed");
    }
    assert_eq!(failures(&mut events), Vec::<String>::new());
    assert!(e.0.auth.get(CODEX_PROVIDER).is_none());
}

#[tokio::test]
async fn an_account_without_access_is_told_so_and_undoes_nothing() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    made.lock().models = Some((403, json!({"error": {"message": "Not enabled"}})));
    for before in [None, Some(login("works", u64::MAX))] {
        if let Some(cred) = &before {
            e.0.auth.set(CODEX_PROVIDER, cred.clone()).unwrap();
        }
        let s = sign_in(&e, start("browser"), None).await;
        let answer = format!("code=c&state={}", asks(&s)["state"]);
        let now = sign_in(&e, back(&s, answer), None).await;
        assert_eq!(
            (now.state.as_str(), now.why.as_deref()),
            ("failed", Some("no_access"))
        );
        assert_eq!(refresh_of(&e).as_deref(), before.map(|_| "works"));
        // The browser would go on with that account by itself: next time OpenAI asks which one.
        assert!(!asks(&s).contains_key("prompt"));
        let again = sign_in(&e, start("browser"), None).await;
        assert_eq!(asks(&again)["prompt"], "select_account");
        let end = Request::CancelSignIn { id: again.id };
        e.handle(end, None).await.unwrap();
    }
}

#[tokio::test]
async fn only_openais_own_words_name_the_reason_an_account_is_turned_away() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    for (status, error, why, words) in [
        (
            403,
            json!({"message": "No"}),
            "no_access",
            "OpenAI turned it away",
        ),
        (
            403,
            json!({"code": "missing_codex_entitlement"}),
            "no_access",
            "An administrator",
        ),
        (
            403,
            json!({"type": "usage_not_included", "message": "Upgrade"}),
            "no_plan",
            "It takes Plus or a higher plan",
        ),
        (
            429,
            json!({"type": "usage_not_included"}),
            "no_plan",
            "It takes Plus or a higher plan",
        ),
    ] {
        made.lock().models = Some((status, json!({"error": error})));
        let s = sign_in(&e, start("browser"), None).await;
        let answer = format!("code=c&state={}", asks(&s)["state"]);
        let now = sign_in(&e, back(&s, answer), None).await;
        assert_eq!(now.why.as_deref(), Some(why), "{error}");
        assert!(now.message.unwrap().contains(words), "{error}");
        assert!(e.0.auth.get(CODEX_PROVIDER).is_none());
    }
    // Too many questions at once is no verdict on the account.
    made.lock().models = Some((429, json!({"error": {"type": "rate_limit"}})));
    let s = sign_in(&e, start("browser"), None).await;
    let answer = format!("code=c&state={}", asks(&s)["state"]);
    assert_eq!(sign_in(&e, back(&s, answer), None).await.state, "signed_in");
}

#[tokio::test]
async fn the_code_beside_the_page_and_the_first_of_both_counts() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let s = sign_in(&e, start("browser"), None).await;
    let more = |id: &str| Request::StartSignIn {
        provider: CODEX_PROVIDER.into(),
        way: "code".into(),
        port: None,
        here: false,
        id: Some(id.into()),
    };
    let with = sign_in(&e, more(&s.id), None).await;
    assert_eq!((&with.id, &with.url), (&s.id, &s.url), "the same attempt");
    assert_eq!(with.code.as_deref(), Some("CODE-0001"));
    assert_eq!(
        with.code_url.as_deref(),
        Some("https://auth.openai.com/codex/device")
    );
    // OpenAI asks for patience, then says that this code is over (its own
    // words, as its server answers).
    made.lock().polls = VecDeque::from([
        (400, json!({"error": "slow_down"})),
        (
            403,
            json!({"error": {"code": "deviceauth_user_code_expired"}}),
        ),
    ]);
    let begun = std::time::Instant::now();
    let over = after(&e, &s, "waiting").await;
    assert_eq!(over.why.as_deref(), Some("expired"));
    assert!(
        begun.elapsed() >= Duration::from_secs(10),
        "it waited longer"
    );
    // Another code with one press, and it is typed in.
    let again = sign_in(&e, more(&s.id), None).await;
    assert_eq!(again.code.as_deref(), Some("CODE-0002"));
    made.lock().approved = true;
    let done = after(&e, &again, "waiting").await;
    let done = if done.state == "finishing" {
        after(&e, &again, "finishing").await
    } else {
        done
    };
    assert_eq!(done.state, "signed_in");
    let form = made.lock().forms[0].clone();
    assert_eq!(form["code_verifier"], "verifier-secret");
    assert_eq!(
        form["redirect_uri"],
        "https://auth.openai.com/deviceauth/callback"
    );
}

#[tokio::test]
async fn one_attempt_per_account_and_closing_it_ends_it() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let (phone, tablet) = (paired(&e, "phone"), paired(&e, "tablet"));
    let (phone, tablet) = (Some(phone.as_str()), Some(tablet.as_str()));
    let first = sign_in(&e, start("browser"), phone).await;
    let second = sign_in(&e, start("browser"), tablet).await;
    assert_ne!(asks(&first)["state"], asks(&second)["state"]);
    let over = see(&e, &first, phone).await;
    assert_eq!(
        (over.state.as_str(), over.why.as_deref()),
        ("gone", Some("replaced"))
    );
    // Another device can't end it; the one that began it can.
    let end = |s: &SignIn| Request::CancelSignIn { id: s.id.clone() };
    e.handle(end(&second), phone).await.unwrap();
    assert_eq!(see(&e, &second, tablet).await.state, "waiting");
    e.handle(end(&second), tablet).await.unwrap();
    assert_eq!(see(&e, &second, tablet).await.state, "gone");
    assert!(e.0.auth.pending_sign_ins().is_empty());
    // Closed: OpenAI isn't asked any more.
    let s = sign_in(&e, start("code"), None).await;
    e.handle(end(&s), None).await.unwrap();
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(made.lock().asked, 0);
    // Closed while the last step ran: that login is not taken.
    let s = sign_in(&e, start("browser"), None).await;
    made.lock().slow = Some(Duration::from_millis(400));
    let answer = format!("code=c&state={}", asks(&s)["state"]);
    let (now, ()) = tokio::join!(sign_in(&e, back(&s, answer), None), async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        e.handle(end(&s), None).await.unwrap();
    });
    assert_eq!(now.state, "gone");
    assert!(e.0.auth.get(CODEX_PROVIDER).is_none());
}

#[tokio::test]
async fn codes_switched_off_or_no_network_are_said_at_once() {
    let app = axum::Router::new();
    let (http, task) = test_https::at_hosts(app, &["auth.openai.com", "chatgpt.com"]).await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let s = sign_in(&e, start("code"), None).await;
    assert_eq!(
        (s.state.as_str(), s.why.as_deref()),
        ("failed", Some("no_codes"))
    );
    task.abort();
    let _ = task.await;
    let s = sign_in(&e, start("code"), None).await;
    assert_eq!(s.why.as_deref(), Some("offline"));
}

// ---- a device that is gone takes its sign-in with it ----

/// A device that is let in; its id.
fn paired(e: &Engine, name: &str) -> String {
    e.store().add_device(name).unwrap().0
}

/// Somebody types the code of the device that is gone in now, with their own
/// account. Nothing comes of it: `held` is still the login.
async fn typed_in_too_late(made: &OpenAi, e: &Engine, held: Option<&str>) {
    made.lock().approved = true;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(refresh_of(e).as_deref(), held);
    assert!(made.lock().forms.is_empty(), "the code was never used");
    assert!(e.0.auth.pending_sign_ins().is_empty());
}

#[tokio::test]
async fn a_removed_device_takes_its_sign_in_with_it() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    e.0.auth
        .set(CODEX_PROVIDER, login("held", u64::MAX))
        .unwrap();
    let phone = paired(&e, "phone");
    let s = sign_in(&e, start("code"), Some(&phone)).await;
    // Another device goes: this one is not touched.
    let tablet = paired(&e, "tablet");
    ask(&e, Request::RevokeDevice { id: tablet }).await;
    assert_eq!(see(&e, &s, Some(&phone)).await.state, "waiting");
    ask(&e, Request::RevokeDevice { id: phone }).await;
    typed_in_too_late(&made, &e, Some("held")).await;
}

#[tokio::test]
async fn a_device_removed_just_then_begins_none() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    // Its question was still on the way.
    let phone = paired(&e, "phone");
    ask(&e, Request::RevokeDevice { id: phone.clone() }).await;
    for req in [start("code"), old_start()] {
        e.handle(req, Some(&phone)).await.unwrap();
    }
    typed_in_too_late(&made, &e, None).await;
}

#[tokio::test]
async fn a_browser_whose_access_is_taken_back_takes_its_sign_in_with_it() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    e.0.config.write().server.web_access = true;
    let browser = e.store().add_browser("browser", b"key").unwrap().0;
    sign_in(&e, start("code"), Some(&browser)).await;
    let off = Request::SetWebAccess {
        on: false,
        token: None,
    };
    ask(&e, off).await;
    typed_in_too_late(&made, &e, None).await;
}

#[tokio::test]
async fn signing_out_of_chatgpt_ends_a_sign_in_that_waits() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let phone = paired(&e, "phone");
    sign_in(&e, start("code"), Some(&phone)).await;
    let out = Request::Logout {
        provider: CODEX_PROVIDER.into(),
    };
    ask(&e, out).await;
    typed_in_too_late(&made, &e, None).await;
}

#[tokio::test]
async fn a_restart_picks_up_no_sign_in_of_a_device_that_is_gone() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    for browser in [false, true] {
        let e = open(&dir, &http).await;
        e.0.config.write().server.web_access = true;
        let id = if browser {
            e.store().add_browser("browser", b"key").unwrap().0
        } else {
            paired(&e, "phone")
        };
        sign_in(&e, start("code"), Some(&id)).await;
        // Both happened while Tessera wasn't running (the config file says
        // that no browser is let in).
        if !browser {
            e.store().revoke_device(&id).unwrap();
        }
        assert_eq!(e.0.auth.pending_sign_ins().len(), 1);
        drop(e);
        let e = open(&dir, &http).await;
        assert!(!e.0.config.read().server.web_access);
        typed_in_too_late(&made, &e, None).await;
        made.lock().approved = false;
    }
}

#[tokio::test]
async fn a_restart_goes_on_with_the_page_that_is_open() {
    let (_made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let phone = paired(&e, "phone");
    let phone = Some(phone.as_str());
    let s = sign_in(&e, start("browser"), phone).await;
    drop(e);
    let e = open(&dir, &http).await;
    let again = see(&e, &s, phone).await;
    assert_eq!((again.state.as_str(), &again.url), ("waiting", &s.url));
    let answer = format!("code=c&state={}", asks(&s)["state"]);
    assert_eq!(
        sign_in(&e, back(&s, answer), phone).await.state,
        "signed_in"
    );
}

#[tokio::test]
async fn a_browser_on_the_servers_own_computer_comes_back_to_the_server() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    let here = || Request::StartSignIn {
        provider: CODEX_PROVIDER.into(),
        way: "browser".into(),
        port: None,
        here: true,
        id: None,
    };
    let get = |url: String| async move {
        let r = reqwest::Client::new().get(url).send().await?;
        Ok::<_, reqwest::Error>((r.status().as_u16(), r.text().await?))
    };
    let s = sign_in(&e, here(), None).await;
    let asked = asks(&s);
    let at = asked["redirect_uri"].clone();
    let (status, _) = get(format!("{at}?code=stolen&state=guess")).await.unwrap();
    assert_eq!(status, 400);
    assert_eq!(see(&e, &s, None).await.state, "waiting");
    let (status, page) = get(format!("{at}?code=c&state={}", asked["state"]))
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert!(
        page.contains("Signed in. You can go back to Tessera."),
        "{page}"
    );
    assert_eq!(see(&e, &s, None).await.state, "signed_in");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(get(at.clone()).await.is_err(), "nothing listens any more");
    // Closed in Tessera: the port is free too.
    let s = sign_in(&e, here(), None).await;
    let at = asks(&s)["redirect_uri"].clone();
    e.handle(Request::CancelSignIn { id: s.id.clone() }, None)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(get(at).await.is_err());
    // Both ports in other hands: it goes on by code, without a word.
    let mut held = Vec::new();
    for port in PORTS {
        held.extend(tokio::net::TcpListener::bind(("127.0.0.1", port)).await);
    }
    let s = sign_in(&e, here(), None).await;
    assert_eq!(s.url, None);
    assert!(s.code.is_some());
    assert_eq!(made.lock().forms.len(), 1);
}

#[tokio::test]
async fn a_second_account_is_asked_for_and_the_same_one_again_is_noticed() {
    let (made, http, _task) = openai().await;
    let dir = tempfile::tempdir().unwrap();
    let e = open(&dir, &http).await;
    e.0.auth
        .set(CODEX_PROVIDER, login("first", u64::MAX))
        .unwrap();
    let work: ProviderInfo = serde_json::from_value(
        ask(
            &e,
            Request::AddAccount {
                kind: ProviderKind::OpenaiCodex,
                name: "Work".into(),
            },
        )
        .await,
    )
    .unwrap();
    for (account, same) in [("account-1", true), ("account-2", false)] {
        made.lock().account = Some(account.into());
        let req = Request::StartSignIn {
            provider: work.id.clone(),
            way: "browser".into(),
            port: Some(1457),
            here: false,
            id: None,
        };
        let s = sign_in(&e, req, None).await;
        let asked = asks(&s);
        assert_eq!(asked["prompt"], "select_account");
        assert_eq!(asked["redirect_uri"], "http://127.0.0.1:1457/auth/callback");
        let now = sign_in(
            &e,
            back(&s, format!("code=c&state={}", asked["state"])),
            None,
        )
        .await;
        assert_eq!(
            (now.state.as_str(), now.same_as.is_some()),
            ("signed_in", same)
        );
        assert_eq!(
            refresh_of(&e).as_deref(),
            Some("first"),
            "the usual one is left alone"
        );
    }
}
