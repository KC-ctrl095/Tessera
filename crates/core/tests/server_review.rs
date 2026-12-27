//! Limits and approvals of a turn, against scripted models and fixture pages.
mod common;
use common::*;
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;
use tessera_proto::*;

fn browser(args: serde_json::Value) -> Reply {
    Reply::Tools(vec![("browser".into(), args)])
}

#[tokio::test]
async fn progressing_and_sleeping_chat_turns_have_an_outer_round_limit() {
    let script = (0..15)
        .map(|i| {
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command":format!("sleep 0.001; printf 'item {i}'")}),
            )])
        })
        .collect();
    let h = harness_agent(script, 200_000, "max_steps = 1\nchat_max_rounds = 10").await;
    let mut rx = h.engine.subscribe();
    let engine = h.engine.clone();
    let answers = tokio::spawn(async move {
        while let Ok(event) = rx.recv().await {
            if let Event::ApprovalRequested {
                session_id,
                request,
            } = event
            {
                let _ = engine
                    .handle(
                        Request::RespondApproval {
                            session_id,
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await;
            }
        }
    });
    let s = h.session().await;
    h.send(&s.id, "Check the changing results.").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(tool_results(&entries).len(), 10);
    // Long turns aren't interrupted by progress notes: only the pause shows.
    assert!(
        !entries.iter().any(
            |e| matches!(&e.body, EntryBody::Notice {text,..} if text.contains("Still working"))
        )
    );
    assert!(entries.iter().any(
        |e| matches!(&e.body, EntryBody::Notice {text,..} if text.contains("Paused after 10 steps"))
    ));
    answers.abort();
}

#[tokio::test]
async fn chat_time_limit_closes_waiting_cards_without_a_decline() {
    let h = harness_agent(
        vec![Reply::Tools(vec![(
            "bash".into(),
            json!({"command":"echo sudo fixture"}),
        )])],
        200_000,
        "chat_max_hours = 1",
    )
    .await;
    let s = h.session().await;
    let mut rx = h.engine.subscribe();
    h.send(&s.id, "Check the fixture.").await;
    let request_id = loop {
        if let Event::ApprovalRequested { request, .. } = rx.recv().await.unwrap() {
            break request.id;
        }
    };
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(3601)).await;
    tokio::time::resume();
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(entries.iter().any(|e| matches!(&e.body, EntryBody::Notice {text,..} if text.contains("Paused after 1 hour without"))), "{entries:?}");
    assert!(
        h.engine
            .handle(
                Request::RespondApproval {
                    session_id: s.id,
                    request_id,
                    decision: ApprovalDecision::Allow
                },
                None
            )
            .await
            .is_err()
    );
}

/// A night's work was cut off after twelve hours in the middle of a step,
/// with all that ran beside it (Dec 26 2026). Only a standstill ends a turn.
#[tokio::test]
async fn a_chat_that_moves_goes_on_for_longer_than_its_hours() {
    let mut script: Vec<Reply> = (0..4)
        .map(|i| {
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command":format!("echo sudo part {i}")}),
            )])
        })
        .collect();
    script.push(Reply::Text("All parts are there.".into()));
    let h = harness_agent(script, 200_000, "chat_max_hours = 1").await;
    let s = h.session().await;
    let mut rx = h.engine.subscribe();
    h.send(&s.id, "Do the four parts.").await;
    for i in 0..4 {
        let next = async {
            loop {
                if let Event::ApprovalRequested { request, .. } = rx.recv().await.unwrap() {
                    break request.id;
                }
            }
        };
        let request_id = tokio::time::timeout(Duration::from_secs(20), next)
            .await
            .unwrap_or_else(|_| panic!("part {i} never came: the turn is over"));
        // Each part takes 25 minutes: 100 in all.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(25 * 60)).await;
        tokio::time::resume();
        h.engine
            .handle(
                Request::RespondApproval {
                    session_id: s.id.clone(),
                    request_id,
                    decision: ApprovalDecision::Allow,
                },
                None,
            )
            .await
            .unwrap();
    }
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(
        !entries
            .iter()
            .any(|e| matches!(&e.body, EntryBody::Notice { .. })),
        "{entries:?}"
    );
    assert_eq!(tool_results(&entries).len(), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn browser_repeat_refusal_has_no_approval_card_and_duplicate_commits_run_once() {
    if !tessera_core::browser::installed(None) {
        return;
    }
    let clicks = Arc::new(AtomicUsize::new(0));
    let app = axum::Router::new()
        .route(
            "/",
            axum::routing::get(|| async {
                axum::response::Html(
                    "<button type=\"button\" onclick=\"fetch('/clicked')\">Commit</button>",
                )
            }),
        )
        .route(
            "/clicked",
            axum::routing::get({
                let clicks = clicks.clone();
                move || {
                    clicks.fetch_add(1, Ordering::SeqCst);
                    async { "ok" }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18251")
        .await
        .unwrap();
    let site = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let click = json!({"action":"click","text":"Commit"});
    let mut script = vec![browser(
        json!({"action":"open","url":"http://127.0.0.1:18251/"}),
    )];
    for _ in 0..6 {
        script.push(browser(click.clone()));
    }
    script.push(Reply::Tools(vec![
        ("browser".into(), click.clone()),
        ("browser".into(), click),
    ]));
    script.push(Reply::Text("Finished.".into()));
    let h = harness_agent(script, 200_000, "permission = \"ask\"").await;
    let cards = Arc::new(AtomicUsize::new(0));
    let count = cards.clone();
    let mut rx = h.engine.subscribe();
    let engine = h.engine.clone();
    let approvals = tokio::spawn(async move {
        while let Ok(event) = rx.recv().await {
            if let Event::ApprovalRequested {
                session_id,
                request,
            } = event
            {
                if request.tool == "browser" && request.summary.contains("click ") {
                    count.fetch_add(1, Ordering::SeqCst);
                }
                let _ = engine
                    .handle(
                        Request::RespondApproval {
                            session_id,
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await;
            }
        }
    });
    let s = h.session().await;
    h.send(&s.id, "Check the same fixture button.").await;
    tokio::time::timeout(Duration::from_secs(90), h.engine.wait_idle(&s.id))
        .await
        .unwrap();
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert!(
        results.iter().any(|r| r.1 && r.2.starts_with("Blocked")),
        "{results:?}"
    );
    assert!(
        results
            .iter()
            .any(|r| r.1 && r.2.contains("same call is earlier")),
        "{results:?}"
    );
    assert_eq!(
        cards.load(Ordering::SeqCst),
        6,
        "one blocked repeat and one duplicate do not ask"
    );
    assert_eq!(clicks.load(Ordering::SeqCst), 6);
    approvals.abort();
    site.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_browser_page_change_during_approval_requires_a_new_card() {
    if !tessera_core::browser::installed(None) {
        return;
    }
    let changed = Arc::new(AtomicBool::new(false));
    let updated = Arc::new(AtomicBool::new(false));
    let clicks = Arc::new(AtomicUsize::new(0));
    const PAGE: &str = r#"<h1>Original</h1><button type="button" onclick="fetch('/clicked')">Commit</button><script>setInterval(async()=>{if(await (await fetch('/state')).text()==='changed'){document.querySelector('h1').textContent='Changed';await fetch('/updated')}},50)</script>"#;
    let app = axum::Router::new()
        .route(
            "/",
            axum::routing::get(|| async { axum::response::Html(PAGE) }),
        )
        .route(
            "/state",
            axum::routing::get({
                let changed = changed.clone();
                move || {
                    let value = changed.load(Ordering::SeqCst);
                    async move { if value { "changed" } else { "original" } }
                }
            }),
        )
        .route(
            "/updated",
            axum::routing::get({
                let updated = updated.clone();
                move || {
                    updated.store(true, Ordering::SeqCst);
                    async { "ok" }
                }
            }),
        )
        .route(
            "/clicked",
            axum::routing::get({
                let clicks = clicks.clone();
                move || {
                    clicks.fetch_add(1, Ordering::SeqCst);
                    async { "ok" }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18252")
        .await
        .unwrap();
    let site = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let h = harness_agent(
        vec![
            browser(json!({"action":"open","url":"http://127.0.0.1:18252/"})),
            browser(json!({"action":"click","text":"Commit"})),
            Reply::Text("Finished.".into()),
        ],
        200_000,
        "permission = \"ask\"",
    )
    .await;
    let s = h.session().await;
    let mut rx = h.engine.subscribe();
    h.send(&s.id, "Act on the fixture page.").await;
    let mut cards = 0;
    let mut saw_work = false;
    loop {
        let event = tokio::time::timeout(Duration::from_secs(60), rx.recv())
            .await
            .unwrap()
            .unwrap();
        match event {
            Event::ApprovalRequested {
                session_id,
                request,
            } => {
                if request.tool == "browser" && request.summary.contains("click ") {
                    cards += 1;
                    if cards == 1 {
                        changed.store(true, Ordering::SeqCst);
                        tokio::time::timeout(Duration::from_secs(10), async {
                            while !updated.load(Ordering::SeqCst) {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        })
                        .await
                        .unwrap();
                    }
                    assert_eq!(
                        clicks.load(Ordering::SeqCst),
                        0,
                        "no action before the new card is answered"
                    );
                }
                h.engine
                    .handle(
                        Request::RespondApproval {
                            session_id,
                            request_id: request.id,
                            decision: if request.tool == "browser"
                                && request.summary.contains("click ")
                            {
                                ApprovalDecision::AllowSession
                            } else {
                                ApprovalDecision::Allow
                            },
                        },
                        None,
                    )
                    .await
                    .unwrap();
            }
            Event::SessionUpdated { session } if session.id == s.id => {
                if session.status == SessionStatus::Idle && saw_work {
                    break;
                }
                saw_work |= session.status != SessionStatus::Idle;
            }
            _ => {}
        }
    }
    assert_eq!(cards, 2);
    assert_eq!(clicks.load(Ordering::SeqCst), 1);
    site.abort();
}
