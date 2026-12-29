use super::*;
use axum::extract::Request as HttpRequest;
use axum::http::StatusCode;
use axum::response::Html;
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plain_reads_stay_out_of_the_browser_and_remember_hosts_only_in_this_chat() {
    if !have_browser() {
        return;
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let port = addr.port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = Router::new().fallback(get(move |req: HttpRequest| {
        let log = log.clone();
        async move {
            let uri = req.uri();
            log.lock().push((
                uri.to_string(),
                req.headers().get("cookie").and_then(|v| v.to_str().ok()).map(str::to_string),
            ));
            match uri.path() {
                "/seed" => ([ ("set-cookie", "fixture=main-profile; Path=/") ], Html("<p>Cookie set</p>")).into_response(),
                "/blank" => Html("<!doctype html><head><title>Blank</title></head><body></body>").into_response(),
                "/check" => Html(r#"<script>document.write(document.cookie.includes('fixture=main-profile') ? 'Fixture cookie present' : 'No fixture cookie')</script>"#).into_response(),
                "/scripted" => Html(r#"<!doctype html><title>Example</title><div id="app"></div>
                    <script>
                    document.getElementById('app').textContent = document.cookie || 'No fixture cookie';
                    fetch('/redirect');
                    window.open('/popup');
                    const link = document.createElement('a');
                    link.href = '/file';
                    link.download = 'example.txt';
                    link.click();
                    </script>"#).into_response(),
                "/redirect" => axum::response::Redirect::temporary(&format!("http://localhost:{port}/private")).into_response(),
                "/file" => ([("content-disposition", "attachment; filename=example.txt")], "Reading notes").into_response(),
                "/popup" | "/private" => "Reading notes".into_response(),
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
    }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!("http://{addr}");
    let fetch = |suffix: &str| {
        Reply::Tools(vec![(
            "web_fetch".into(),
            json!({"url": format!("{url}/scripted{suffix}")}),
        )])
    };
    let h = harness(
        vec![
            browser_call(json!({"action": "open", "url": format!("{url}/seed")})),
            browser_call(json!({"action": "navigate", "url": format!("{url}/blank")})),
            browser_call(json!({"action": "navigate", "url": format!("{url}/check")})),
            browser_call(json!({"action": "wait", "text": "Fixture cookie present"})),
            fetch(""),
            Reply::Text("Checked the page.".into()),
            fetch("?next"),
            Reply::Text("Checked the host.".into()),
            fetch("?new-chat"),
            Reply::Text("Checked the page again.".into()),
        ],
        100_000,
    )
    .await;
    let _asked = approver(&h, |_| ApprovalDecision::Allow);
    let s = h.session().await;
    h.send(&s.id, "Read the scripted page.").await;
    h.engine.wait_idle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(
        results.iter().any(|(tool, error, text)| tool == "browser"
            && !error
            && text.contains("`wait {text}`")
            && text.contains("`screenshot`")),
        "{results:?}"
    );
    assert!(
        results.iter().any(|(tool, error, text)| tool == "browser"
            && !error
            && text.contains("\"Fixture cookie present\" is on the page")),
        "{results:?}"
    );
    let first = results
        .iter()
        .find(|(tool, _, _)| tool == "web_fetch")
        .unwrap();
    assert!(
        first.1 && first.2.contains("drawn by scripts") && first.2.contains("browser"),
        "{first:?}"
    );

    h.send(&s.id, "Check another page on that host.").await;
    h.engine.wait_idle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    let next = results
        .iter()
        .filter(|(tool, _, _)| tool == "web_fetch")
        .nth(1)
        .unwrap();
    assert!(
        next.1 && next.2.contains("earlier in this chat"),
        "{next:?}"
    );
    let other = h.session().await;
    h.send(&other.id, "Read the scripted page.").await;
    h.engine.wait_idle(&other.id).await;
    let results = tool_results(&h.entries(&other.id).await);
    let first = results
        .iter()
        .find(|(tool, _, _)| tool == "web_fetch")
        .unwrap();
    assert!(
        first.1 && !first.2.contains("earlier in this chat"),
        "{first:?}"
    );

    let seen = seen.lock();
    assert!(
        seen.iter()
            .any(|(path, cookie)| path == "/check"
                && cookie.as_deref() == Some("fixture=main-profile")),
        "{seen:?}"
    );
    let reads: Vec<_> = seen
        .iter()
        .filter(|(path, _)| path.starts_with("/scripted"))
        .cloned()
        .collect();
    assert_eq!(
        reads,
        [
            ("/scripted".into(), None),
            ("/scripted?new-chat".into(), None)
        ]
    );
    assert!(
        !seen.iter().any(|(path, _)| matches!(
            path.as_str(),
            "/redirect" | "/private" | "/popup" | "/file"
        )),
        "{seen:?}"
    );
}
