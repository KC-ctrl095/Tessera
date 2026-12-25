//! A visual drawn in the chat, end to end on a throwaway server: a fake model
//! (OpenAI-style, over HTTP) calls `whiteboard show` with a chart; the result
//! says it is drawn in the chat; the board's page, asked for inline with the
//! app's colours, comes with the no-network policy and the size reporter.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

const CHART: &str = "<div id=c></div><script src=\"/board-lib/chart.js\"></script><script>chart('#c',{type:'bar',labels:['A','B'],series:[{name:'x',values:[1,2]}]})</script>";

/// One streamed chat completion: a `whiteboard` call first, then a short answer.
fn completion(n: usize, html: &str) -> Vec<Value> {
    if n == 0 {
        let args = json!({"action": "show", "title": "Two bars", "html": html}).to_string();
        vec![
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_v1","type":"function","function":{"name":"whiteboard","arguments":args}}]},"finish_reason":null}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
        ]
    } else {
        vec![
            json!({"choices":[{"delta":{"content":"Here they are."},"finish_reason":null}]}),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}),
        ]
    }
}

struct Fixture {
    engine: Engine,
    addr: std::net::SocketAddr,
    session: String,
    calls: Arc<AtomicUsize>,
    _home: tempfile::TempDir,
}

/// A server whose model shows `html` when the user writes something.
async fn start(html: String) -> Fixture {
    let home = tempfile::tempdir().unwrap();
    let model = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let model_addr = model.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(move || {
                let chunks = completion(seen.fetch_add(1, Ordering::SeqCst), &html);
                async move {
                    let mut events: Vec<Result<_, std::convert::Infallible>> = chunks
                        .into_iter()
                        .map(|c| Ok(axum::response::sse::Event::default().data(c.to_string())))
                        .collect();
                    events.push(Ok(axum::response::sse::Event::default().data("[DONE]")));
                    axum::response::Sse::new(futures::stream::iter(events))
                }
            }),
        );
        axum::serve(model, app).await.unwrap();
    });
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            "default_model = \"fixture/m\"\n[agent]\nreview_interval = 0\npermission = \"auto\"\n[tuning.\"*\"]\nsmall = \"off\"\ncheck = false\n[[provider]]\nid = \"fixture\"\nkind = \"openai_chat\"\nbase_url = \"http://{model_addr}/v1\"\ndiscover = false\n[[provider.models]]\nid = \"m\"\ncontext_window = 131072\n"
        ),
    )
    .unwrap();
    let engine = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let router = tessera_server::router(engine.clone(), None).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(tessera_server::serve_on(listener, router));

    let s: SessionInfo = serde_json::from_value(
        engine
            .handle(
                Request::CreateSession {
                    cwd: Some(home.path().display().to_string()),
                    model: None,
                    title: None,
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
    Fixture {
        engine,
        addr,
        session: s.id,
        calls,
        _home: home,
    }
}

/// The user writes; the text and details of the `show` that came of it.
async fn shown(f: &Fixture) -> (String, Value) {
    let engine = &f.engine;
    engine
        .handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: f.session.clone(),
                content: vec![ContentPart::text("Compare A and B")],
                delivery: Delivery::Auto,
                attachments: Vec::new(),
            },
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    tokio::time::timeout(Duration::from_secs(60), engine.wait_idle(&f.session))
        .await
        .unwrap();
    let snap: SessionSnapshot = serde_json::from_value(
        engine
            .handle(
                Request::GetSession {
                    session_id: f.session.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    snap.entries
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult {
                tool,
                content,
                details,
                is_error: false,
                ..
            } if tool == "whiteboard" => Some((plain_text(content), details.clone().unwrap())),
            _ => None,
        })
        .expect("the fake model's show ran")
}

#[tokio::test]
async fn a_visual_is_drawn_in_the_chat_from_a_page_that_allows_no_network() {
    let f = start(CHART.into()).await;
    let (text, details) = shown(&f).await;
    let Fixture {
        engine,
        addr,
        calls,
        ..
    } = f;
    assert!(
        text.contains("will be drawn in the chat when the user opens it"),
        "{text}"
    );
    assert_eq!(details["board"]["inline"], true, "{details}");
    assert_eq!(details["board"]["kind"], "html");
    assert!(
        calls.load(Ordering::SeqCst) >= 2,
        "the model saw the result"
    );
    let id = details["board"]["id"].as_str().unwrap().to_string();

    // The page as an inline visual asks for it: the app's colours, light, inline.
    let link = engine
        .handle(Request::BoardLink { id: id.clone() }, None)
        .await
        .unwrap();
    let path = link["path"].as_str().unwrap();
    let http = reqwest::Client::new();
    let page = http
        .get(format!(
            "http://{addr}{path}?inline=1&theme=light&bg=fafafa&accent=12ab34&fs=16&evil=1;x"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 200);
    let csp = page.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_string();
    assert!(csp.starts_with("default-src 'none';"), "{csp}");
    assert!(
        csp.contains(&format!(
            "script-src http://{addr}/board-lib/ 'unsafe-inline';"
        )),
        "{csp}"
    );
    for part in [
        "connect-src 'none'",
        "img-src data: blob:;",
        "font-src data:;",
        "frame-src 'none'",
        "form-action 'none'",
    ] {
        assert!(csp.contains(part), "{part} in {csp}");
    }
    assert!(csp.ends_with("; sandbox allow-scripts"), "{csp}");
    assert_eq!(page.headers()["x-dns-prefetch-control"], "off");
    assert_eq!(page.headers()["referrer-policy"], "no-referrer");
    let body = page.text().await.unwrap();
    assert!(
        body.contains(r#"tessera:"size""#),
        "the size reporter is in"
    );
    assert!(body.contains("--tessera-bg:#fafafa;") && body.contains("--tessera-accent:#12ab34;"));
    assert!(body.contains("color-scheme:light") && body.contains("--tessera-fs:16px"));
    assert!(body.contains(CHART), "the agent's page is in it, as it is");
    assert!(!body.contains("evil"), "unknown parameters change nothing");

    // A tile asks without `inline`: no reporter, only the guard of the keyboard.
    let tile = http
        .get(format!("http://{addr}{path}"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!tile.contains(r#"tessera:"size""#) && tile.contains("color-scheme:dark"));
    assert!(tile.contains("<script data-tile>") && !body.contains("data-tile>"));
    // The chart helper is served like the other libraries.
    let lib = http
        .get(format!("http://{addr}/board-lib/chart.js"))
        .send()
        .await
        .unwrap();
    assert_eq!(lib.status(), 200);
    assert_eq!(lib.headers()["access-control-allow-origin"], "*");
    assert!(lib.text().await.unwrap().contains("window.chart = chart"));
    // Through a proxy the page isn't served at all (it would leave the encryption).
    let proxied = http
        .get(format!("http://{addr}{path}?inline=1"))
        .header("x-forwarded-for", "203.0.113.9")
        .send()
        .await
        .unwrap();
    assert_ne!(proxied.status(), 200);
}

/// A paired app that has the chat open: a page too large for the event is
/// whole for an app from before `content_ref`, and what the app says about
/// its drawing is in the same call's result.
#[tokio::test]
async fn an_app_on_the_line_tells_the_agent_what_the_user_sees() {
    let html = format!("{CHART}<!--{}-->", "x".repeat(60_000));
    let f = start(html.clone()).await;
    let url = format!("http://{}", f.addr);
    let (code, _) = f.engine.store().create_pairing_code(60_000).unwrap();
    let (used, grant) = tessera_client::pair(&[url], &Default::default(), &code, "Phone")
        .await
        .unwrap();
    let client = tessera_client::Client::connect(tessera_client::ServerConfig {
        endpoints: vec![used],
        headers: Default::default(),
        token: grant.token,
        server_key: grant.server_key,
    });
    client
        .wait_connected(Duration::from_secs(10))
        .await
        .unwrap();
    client
        .call(Request::NotificationPresence {
            active: true,
            session_ids: vec![f.session.clone()],
        })
        .await
        .unwrap();
    let mut events = client.subscribe();
    let app = client.clone();
    let got = tokio::spawn(async move {
        loop {
            let e = events.recv().await.unwrap();
            let tessera_client::ClientEvent::Event(Event::BoardUpdated { board }) = e else {
                continue;
            };
            app.call(Request::BoardDrawn {
                id: board.id.clone(),
                version: board.version,
                drawing: BoardDrawing {
                    state: BoardDrawState::Drawn,
                    width: 380,
                    height: 900,
                    shown: 560,
                    scale: 100,
                    on_screen: true,
                    errors: Vec::new(),
                },
            })
            .await
            .unwrap();
            return board;
        }
    });
    let (text, details) = shown(&f).await;
    let board = got.await.unwrap();
    assert!(matches!(&board.content, BoardContent::Html { html: h } if *h == html));
    assert!(board.shown_by.is_some());
    assert_eq!(details["board"]["id"], board.id.as_str());
    assert!(
        text.contains("380×900 px, the first 560 px showing"),
        "{text}"
    );
}
