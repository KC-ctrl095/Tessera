//! Loop detection with a scripted model and a private, changing browser page.
mod common;

use common::*;
use serde_json::{Value, json};
use std::time::Duration;
use tessera_proto::*;

fn tool(name: &str, args: Value) -> Reply {
    Reply::Tools(vec![(name.into(), args)])
}

fn browser(args: Value) -> Reply {
    tool("browser", args)
}

fn approve(h: &Harness) -> tokio::task::JoinHandle<()> {
    let mut rx = h.engine.subscribe();
    let engine = h.engine.clone();
    tokio::spawn(async move {
        while let Ok(event) = rx.recv().await {
            if let Event::ApprovalRequested {
                session_id,
                request,
            } = event
            {
                engine
                    .handle(
                        Request::RespondApproval {
                            session_id,
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await
                    .unwrap();
            }
        }
    })
}

fn assert_no_loop(entries: &[Entry]) {
    for entry in entries {
        match &entry.body {
            EntryBody::ToolResult {
                content, is_error, ..
            } => {
                let text = plain_text(content);
                assert!(!is_error, "{text}");
                assert!(
                    !text.contains("Loop warning") && !text.starts_with("Blocked"),
                    "{text}"
                );
            }
            EntryBody::Notice { text, .. } => assert!(!text.contains("Paused"), "{text}"),
            _ => {}
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn long_browser_progress_survives_scroll_keys_next_and_changed_page_retry() {
    if !tessera_core::browser::installed(None) {
        eprintln!("no Chromium-family browser installed, skipping browser regression");
        return;
    }
    // Only the private fixture is visited. No real sites, logins or display.
    const PAGE: &str = r#"<!doctype html><title>Results</title>
<style>button {position:fixed;top:8px} #next {left:8px} #enable {left:100px} #retry {left:240px}</style>
<button id=next onclick="document.querySelector('h1').textContent='Results '+(++page)">Next</button>
<button id=enable onclick="document.querySelector('#retry').disabled=false">Enable retry</button>
<button id=retry disabled onclick="document.querySelector('h1').textContent='Retried'">Retry</button>
<button style="left:400px" onclick="const e=document.querySelector('input');e.focus();e.setSelectionRange(0,0)">Focus edit</button>
<input aria-label="Edit" style="position:fixed;top:40px;left:8px" value="A deliberately long text field whose leading content stays identical when more text is inserted beyond the snapshot value limit. This field also tests cursor movement without changing any text.">
<h1>Results 0</h1><div style="height:60000px">A long page</div>
<script>let page=0; document.addEventListener('keydown',e=>{if(e.key==='ArrowRight'&&e.target.tagName!=='INPUT') document.querySelector('h1').textContent='Results '+(++page)})</script>"#;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18253")
        .await
        .unwrap();
    let app = axum::Router::new().route(
        "/",
        axum::routing::get(|| async { axum::response::Html(PAGE) }),
    );
    let site = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut script = vec![browser(
        json!({"action":"open", "url":"http://127.0.0.1:18253/"}),
    )];
    for args in [
        json!({"action":"scroll", "dy":600}),
        json!({"action":"press", "key":"ArrowRight"}),
        json!({"action":"click", "text":"Next"}),
    ] {
        for _ in 0..12 {
            script.push(browser(args.clone()));
        }
    }
    for _ in 0..5 {
        script.push(browser(json!({"action":"click", "text":"Retry"})));
    }
    script.push(browser(json!({"action":"click", "text":"Enable retry"})));
    script.push(browser(json!({"action":"click", "text":"Retry"})));
    script.push(Reply::Text("Finished browsing.".into()));
    let h = harness_agent(script, 200_000, "max_steps = 8").await;
    let approvals = approve(&h);
    let s = h.session().await;
    h.send(
        &s.id,
        "Read all the results and retry the button after enabling it.",
    )
    .await;
    tokio::time::timeout(Duration::from_secs(120), h.engine.wait_idle(&s.id))
        .await
        .unwrap();
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert_eq!(results.len(), 44, "{results:?}");
    // Only the five deliberately disabled clicks may fail.
    let progress: Vec<_> = entries.iter().filter(|entry| !matches!(&entry.body,
        EntryBody::ToolResult { is_error: true, content, .. } if plain_text(content).contains("disabled")
    )).cloned().collect();
    assert_no_loop(&progress);
    assert!(!results[43].1, "{results:?}");
    assert!(results[43].2.contains("Clicked"), "{results:?}");
    assert_eq!(h.mock.agent_requests().len(), 45);
    // Moving a caret and extending a long field past the outline's truncation
    // are progress too, although neither changes the short action result.
    h.mock
        .push(browser(json!({"action":"click", "text":"Focus edit"})));
    for _ in 0..12 {
        h.mock
            .push(browser(json!({"action":"press", "key":"ArrowRight"})));
    }
    h.mock.push(browser(json!({"action":"press", "key":"End"})));
    for _ in 0..12 {
        h.mock.push(browser(json!({"action":"type", "text":"x"})));
    }
    h.mock.push(Reply::Text("Finished editing.".into()));
    h.send(&s.id, "Move the caret and extend the long field.")
        .await;
    tokio::time::timeout(Duration::from_secs(120), h.engine.wait_idle(&s.id))
        .await
        .unwrap();
    let after_edit = h.entries(&s.id).await;
    assert_no_loop(&after_edit[entries.len()..]);
    assert_eq!(tool_results(&after_edit[entries.len()..]).len(), 26);
    let entries = after_edit;
    // A no-op key on the same actual page is still a real loop. It gets
    // one note, a refused call, and time to recover before the pause.
    for _ in 0..40 {
        h.mock
            .push(browser(json!({"action":"press", "key":"Shift"})));
    }
    h.send(&s.id, "Check this same page.").await;
    tokio::time::timeout(Duration::from_secs(120), h.engine.wait_idle(&s.id))
        .await
        .unwrap();
    let all = h.entries(&s.id).await;
    let repeated = &all[entries.len()..];
    let r = tool_results(repeated);
    assert_eq!(
        r.iter().filter(|r| r.2.contains("Loop warning")).count(),
        1,
        "{r:?}"
    );
    assert!(r.iter().any(|r| r.1 && r.2.starts_with("Blocked")), "{r:?}");
    assert!(repeated.iter().any(|entry| matches!(&entry.body,
        EntryBody::Notice { text, .. } if text.contains("`browser` press") && text.contains("Send a message to continue")
    )), "{repeated:?}");
    approvals.abort();
    site.abort();
}

#[tokio::test]
async fn commands_and_growing_logs_with_new_output_do_not_pause() {
    let command = "n=$(cat count); n=$((n+1)); printf '%s' \"$n\" > count; printf 'item %s\\n' \"$n\" >> growing.log; cat growing.log";
    let mut script = Vec::new();
    for _ in 0..16 {
        script.push(tool("bash", json!({"command":command})));
        script.push(tool("read", json!({"path":"growing.log"})));
    }
    script.push(Reply::Text("Finished reading.".into()));
    let h = harness_agent(script, 200_000, "max_steps = 8").await;
    std::fs::write(h.work.join("count"), "0").unwrap();
    let approvals = approve(&h);
    let s = h.session().await;
    h.send(&s.id, "Read the growing log.").await;
    tokio::time::timeout(Duration::from_secs(120), h.engine.wait_idle(&s.id))
        .await
        .unwrap();
    let entries = h.entries(&s.id).await;
    assert_no_loop(&entries);
    assert_eq!(tool_results(&entries).len(), 32);
    approvals.abort();
}

#[tokio::test]
async fn a_real_loop_warns_refuses_only_the_call_and_pauses_with_a_recovery_message() {
    let mut script: Vec<_> = (0..64)
        .map(|_| tool("bash", json!({"command":"printf unchanged"})))
        .collect();
    script.push(Reply::Text("Done.".into()));
    let h = harness(script, 200_000).await;
    let s = h.session().await;
    h.send(&s.id, "Check the result.").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    let notes = results
        .iter()
        .filter(|r| r.2.contains("Loop warning"))
        .count();
    assert_eq!(notes, 1, "{results:?}");
    assert!(
        results.iter().any(|r| r.1 && r.2.starts_with("Blocked")),
        "{results:?}"
    );
    assert!((12..64).contains(&results.len()), "{}", results.len());
    assert!(entries.iter().any(|entry| matches!(&entry.body,
        EntryBody::Notice { text, .. } if text.contains("`bash`") && text.contains("unchanged") && text.contains("Send a message to continue")
    )), "{entries:?}");
    h.mock.clear();
    h.mock
        .push(tool("bash", json!({"command":"printf recovered"})));
    h.mock.push(Reply::Text("Recovered.".into()));
    h.send(&s.id, "Continue with a different check.").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(results.last().unwrap().2.starts_with("recovered"));
}
