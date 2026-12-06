use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

async fn fixture(script: Vec<Reply>, port: u16) -> Harness {
    let mock = Mock::start_at(script, &format!("127.0.0.1:{port}")).await;
    harness_with_mock(mock, 100_000, "").await
}

/// Only throwaway fixtures on loopback.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_private_page_needs_separate_approval_for_a_redirected_script() {
    if !have_browser() {
        return;
    }
    let other = "http://127.0.0.1:18462";
    let first = "http://127.0.0.1:18461";
    let page = Router::new()
        .route(
            "/",
            get(|| async { axum::response::Html("<p>Notes</p><script src='/notes.js'></script>") }),
        )
        .route(
            "/notes.js",
            get(|| async {
                axum::response::Redirect::temporary("http://127.0.0.1:18462/notes.js")
            }),
        );
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let script = Router::new().route(
        "/notes.js",
        get(move || {
            count.fetch_add(1, Ordering::SeqCst);
            async {
                (
                    [("content-type", "text/javascript")],
                    "document.body.append('More notes')",
                )
            }
        }),
    );
    let mut servers = Vec::new();
    for (port, app) in [(18461, page), (18462, script)] {
        let l = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        servers.push(tokio::spawn(
            async move { axum::serve(l, app).await.unwrap() },
        ));
    }
    for allow_other in [false, true] {
        let h = fixture(
            vec![
                browser_call(serde_json::json!({"action":"open","url":first})),
                Reply::Text("done".into()),
            ],
            if allow_other { 18464 } else { 18463 },
        )
        .await;
        let s = h.session().await;
        let seen = approver(&h, move |request| {
            if request.arguments["site"] == other && !allow_other {
                ApprovalDecision::Deny
            } else {
                ApprovalDecision::AllowSession
            }
        });
        h.send(&s.id, "open the notes").await;
        h.settle(&s.id).await;
        let results = tool_results(&h.entries(&s.id).await);
        assert!(
            !results[0].1 && results[0].2.contains("Notes"),
            "{results:?}"
        );
        assert_eq!(
            results[0].2.contains("More notes"),
            allow_other,
            "{results:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), usize::from(allow_other));
        let sites: Vec<_> = seen
            .lock()
            .iter()
            .filter_map(|r| r.arguments["site"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(sites, [first, other]);
        h.engine.shutdown().await;
    }
    for server in servers {
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_private_sites_follow_chat_modes_and_exact_site_grants() {
    if !have_browser() {
        return;
    }
    let hits = Arc::new(AtomicUsize::new(0));
    let n = hits.clone();
    let app = Router::new().route(
        "/",
        get(move || {
            let n = n.clone();
            async move {
                n.fetch_add(1, Ordering::SeqCst);
                axum::response::Html(
                    "<!doctype html><title>Private fixture</title><p>private fixture loaded</p>",
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18272")
        .await
        .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = "http://127.0.0.1:18272/";
    for (mode, port) in [
        (PermissionMode::Default, 18273),
        (PermissionMode::Ask, 18274),
        (PermissionMode::Auto, 18275),
    ] {
        let h = fixture(
            vec![
                browser_call(serde_json::json!({"action":"open","url":url})),
                Reply::Text("done".into()),
            ],
            port,
        )
        .await;
        let s = h.session().await;
        let request = serde_json::from_value(serde_json::json!({"method":"update_session","params":{"session_id":s.id,"permission":mode}})).unwrap();
        h.engine.handle(request, None).await.unwrap();
        let seen = approver(&h, |_| ApprovalDecision::AllowSession);
        h.send(&s.id, "open the local fixture").await;
        h.settle(&s.id).await;
        let results = tool_results(&h.entries(&s.id).await);
        assert!(
            !results[0].1 && results[0].2.contains("private fixture loaded"),
            "{mode:?}: {results:?}"
        );
        let private_approvals: Vec<_> = seen
            .lock()
            .iter()
            .filter(|r| r.reason.contains("private network"))
            .cloned()
            .collect();
        if mode == PermissionMode::Auto {
            assert!(private_approvals.is_empty());
        } else {
            assert_eq!(
                private_approvals.len(),
                1,
                "{mode:?}: {private_approvals:?}"
            );
            assert!(
                private_approvals[0]
                    .summary
                    .contains("http://127.0.0.1:18272")
            );
            assert!(!private_approvals[0].once);
        }
        let count = seen.lock().len();
        h.mock.push(browser_call(
            serde_json::json!({"action":"navigate","url":url}),
        ));
        h.mock.push(Reply::Text("again".into()));
        h.send(&s.id, "open the same site again").await;
        h.settle(&s.id).await;
        assert_eq!(
            seen.lock().len(),
            count,
            "site/session grant should be reused"
        );
        h.engine.shutdown().await;
    }
    // A denied main request never reaches the private service.
    let h = fixture(
        vec![
            browser_call(serde_json::json!({"action":"open","url":url})),
            Reply::Text("denied".into()),
        ],
        18276,
    )
    .await;
    let s = h.session().await;
    let _seen = approver(&h, |_| ApprovalDecision::Deny);
    let before = hits.load(Ordering::SeqCst);
    h.send(&s.id, "open the local fixture").await;
    h.settle(&s.id).await;
    assert_eq!(hits.load(Ordering::SeqCst), before);
    h.engine.shutdown().await;
    // The user's settings allow list is exact-origin and independent of chat mode.
    let h = fixture(
        vec![
            browser_call(serde_json::json!({"action":"open","url":url})),
            Reply::Text("listed".into()),
        ],
        18277,
    )
    .await;
    h.engine
        .handle(
            Request::SetBrowser {
                enabled: None,
                headless: None,
                quality: None,
                private_sites: Some(vec!["http://127.0.0.1:18272".into()]),
            },
            None,
        )
        .await
        .unwrap();
    let s = h.session().await;
    let seen = approver(&h, |_| ApprovalDecision::Deny);
    h.send(&s.id, "open the allowed fixture").await;
    h.settle(&s.id).await;
    assert!(seen.lock().is_empty());
    assert!(hits.load(Ordering::SeqCst) > before);
    h.engine.shutdown().await;
    // Cancelling while the address card waits cannot release a late request.
    let h = fixture(
        vec![
            browser_call(serde_json::json!({"action":"open","url":url})),
            Reply::Text("cancelled".into()),
        ],
        18278,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    let before = hits.load(Ordering::SeqCst);
    h.send(&s.id, "open and wait for approval").await;
    let approval = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(Event::ApprovalRequested { request, .. }) = events.recv().await {
                break request;
            }
        }
    })
    .await
    .unwrap();
    h.engine
        .handle(
            Request::Abort {
                session_id: s.id.clone(),
            },
            None,
        )
        .await
        .unwrap();
    let _ = h
        .engine
        .handle(
            Request::RespondApproval {
                session_id: s.id.clone(),
                request_id: approval.id,
                decision: ApprovalDecision::AllowSession,
            },
            None,
        )
        .await;
    h.settle(&s.id).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        hits.load(Ordering::SeqCst),
        before,
        "a late answer after Abort must not reach the site"
    );
    h.engine.shutdown().await;
    server.abort();
    let _ = server.await;
}
