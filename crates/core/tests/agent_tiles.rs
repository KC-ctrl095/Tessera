//! Agent whiteboards, questions and browser handoffs stay in chat. Notes
//! still honor `show: true`, and users can place tiles themselves.
//! Browser tests skip when no Chromium-family browser is installed.

mod common;

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::routing::{get, post};
use common::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_proto::*;

async fn call<T: serde::de::DeserializeOwned>(h: &Harness, req: Request) -> T {
    serde_json::from_value(h.engine.handle(req, None).await.unwrap()).unwrap()
}

async fn layout(h: &Harness) -> MosaicLayout {
    call(h, Request::GetMosaics).await
}

/// The board and note tiles in the shared layout.
async fn tiles(h: &Harness) -> (Vec<String>, Vec<String>) {
    let l = layout(h).await;
    let all: Vec<&MosaicTile> = l.mosaics.iter().flat_map(|m| &m.tiles).collect();
    (
        all.iter().filter_map(|t| t.board_id.clone()).collect(),
        all.iter().filter_map(|t| t.note_id.clone()).collect(),
    )
}

async fn boards(h: &Harness, session: &str) -> Vec<Whiteboard> {
    call(
        h,
        Request::ListBoards {
            session_id: Some(session.into()),
        },
    )
    .await
}

/// Each tool result's details, in order.
fn details(entries: &[Entry]) -> Vec<Value> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::ToolResult { details, .. } => Some(details.clone().unwrap_or(Value::Null)),
            _ => None,
        })
        .collect()
}

fn tool(name: &str, args: Value) -> Reply {
    Reply::Tools(vec![(name.into(), args)])
}

/// Put the chat's tile in the shared layout (as an app showing it does).
async fn chat_on_screen(h: &Harness, session: &str) {
    let mut l = layout(h).await;
    l.mosaics = vec![Mosaic {
        id: "m1".into(),
        name: "Work".into(),
        layout: "dwindle".into(),
        tiles: vec![MosaicTile {
            id: "t-chat".into(),
            session_id: Some(session.into()),
            board_id: None,
            note_id: None,
        }],
        geometry: None,
    }];
    let _: Value = call(h, Request::SaveMosaics { layout: l }).await;
}

/// Answers the first question asked on a board with `answer`, after
/// checking (and reporting) whether that board was on screen by then.
fn answer_asks(h: &Harness, answer: AskAnswer) -> Arc<Mutex<Vec<(Whiteboard, bool)>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut rx = h.engine.subscribe();
    let engine = h.engine.clone();
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            let Event::BoardUpdated { board } = ev else {
                continue;
            };
            let Some(ask) = board.ask.clone() else {
                continue;
            };
            let l: MosaicLayout =
                serde_json::from_value(engine.handle(Request::GetMosaics, None).await.unwrap())
                    .unwrap();
            let shown = l.mosaics.iter().any(|m| {
                m.tiles
                    .iter()
                    .any(|t| t.board_id.as_deref() == Some(&board.id))
            });
            log.lock().push((board.clone(), shown));
            let _ = engine
                .handle(
                    Request::AnswerBoard {
                        id: board.id.clone(),
                        ask_id: ask.id,
                        answer: answer.clone(),
                    },
                    None,
                )
                .await;
        }
    });
    seen
}

#[tokio::test]
async fn only_notes_open_tiles_when_asked() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;

    // The agent makes a whiteboard and a note on its own: cards, no tiles.
    h.mock.push(Reply::Tools(vec![
        (
            "whiteboard".into(),
            json!({"action": "show", "title": "Plan", "markdown": "# Steps"}),
        ),
        (
            "note".into(),
            json!({"action": "create", "title": "Router notes", "content": "- WAN up"}),
        ),
    ]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&s.id, "look into my router").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    let d = details(&entries);
    assert!(!r[0].1 && r[0].2.contains("drawn in the chat"), "{r:?}");
    assert_eq!(d[0]["board"]["title"], "Plan");
    // Drawn right in the chat (clients that know `inline`; others show the card).
    assert_eq!(d[0]["board"]["inline"], true);
    let plan = d[0]["board"]["id"].as_str().unwrap().to_string();
    assert_eq!(d[1]["note"]["title"], "Router notes");
    assert_eq!(d[1]["note"]["action"], "create");
    let note = d[1]["note"]["id"].as_str().unwrap().to_string();
    assert_eq!(tiles(&h).await, (vec![], vec![]), "no tile popped up");

    // Updating them still puts nothing up.
    h.mock.push(Reply::Tools(vec![
        (
            "whiteboard".into(),
            json!({"action": "show", "id": plan, "markdown": "# Steps\n1. a"}),
        ),
        (
            "note".into(),
            json!({"action": "update", "id": note, "append": "- LAN up"}),
        ),
    ]));
    h.mock.push(Reply::Text("Updated.".into()));
    h.send(&s.id, "add more").await;
    h.settle(&s.id).await;
    let d = details(&h.entries(&s.id).await);
    assert_eq!(d[3]["note"]["action"], "update");
    assert_eq!(d[3]["note"]["version"], 2);
    assert_eq!(tiles(&h).await, (vec![], vec![]));

    // The old `open` flag has no effect. Only the note gets a tile.
    h.mock.push(Reply::Tools(vec![
        (
            "whiteboard".into(),
            json!({"action": "show", "id": plan, "markdown": "# Steps", "open": true}),
        ),
        (
            "note".into(),
            json!({"action": "read", "id": note, "show": true}),
        ),
    ]));
    h.mock.push(Reply::Text("Here.".into()));
    h.send(&s.id, "show me both").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    assert!(r[4].2.contains("drawn in the chat"), "{r:?}");
    assert!(r[5].2.contains("open beside this chat"), "{r:?}");
    assert_eq!(details(&entries)[5]["note"]["id"], note.as_str());
    assert_eq!(details(&entries)[4]["board"]["inline"], true);
    let mut l = layout(&h).await;
    assert_eq!(l.mosaics.len(), 1, "no new mosaic");
    let ids: Vec<String> = l.mosaics[0].tiles.iter().map(|t| t.id.clone()).collect();
    assert_eq!(ids[0], "t-chat", "{ids:?}");
    assert_eq!(tiles(&h).await, (vec![], vec![note.clone()]));

    // The user opens the board. An update keeps that tile and avoids a second drawing.
    l.mosaics[0].tiles.push(MosaicTile {
        id: "manual".into(),
        session_id: None,
        board_id: Some(plan.clone()),
        note_id: None,
    });
    let saved: MosaicLayout = call(&h, Request::SaveMosaics { layout: l }).await;
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "show", "id": plan, "markdown": "# Steps v2"}),
    ));
    h.mock.push(Reply::Text("Updated.".into()));
    h.send(&s.id, "update the open board").await;
    h.settle(&s.id).await;
    let d = details(&h.entries(&s.id).await);
    assert_eq!(d[6]["board"]["inline"], false);
    assert_eq!(layout(&h).await.version, saved.version);
    assert_eq!(tiles(&h).await, (vec![plan.clone()], vec![note]));

    // The user closes the board's tile; the agent's next update leaves it closed.
    let mut l = layout(&h).await;
    l.mosaics[0]
        .tiles
        .retain(|t| t.board_id.as_deref() != Some(plan.as_str()));
    let _: Value = call(&h, Request::SaveMosaics { layout: l }).await;
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "show", "id": plan, "markdown": "# Steps v3", "open": true}),
    ));
    h.mock.push(Reply::Text("Updated.".into()));
    h.send(&s.id, "tweak it").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    assert!(r[7].2.contains("drawn in the chat"), "{r:?}");
    let d = details(&entries);
    assert_eq!(
        (d[7]["board"]["id"].as_str(), &d[7]["board"]["inline"]),
        (Some(plan.as_str()), &json!(true))
    );
    assert!(!tiles(&h).await.0.contains(&plan));
}

#[tokio::test]
async fn visuals_are_drawn_in_the_chat_and_web_pages_stay_cards() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;
    h.mock.push(Reply::Tools(vec![
        (
            "whiteboard".into(),
            json!({"action": "show", "title": "Latency", "html": "<div id=c></div><script src=/board-lib/chart.js></script>"}),
        ),
        (
            "whiteboard".into(),
            json!({"action": "show", "title": "Docs", "url": "https://example.com/"}),
        ),
    ]));
    h.mock.push(Reply::Text("Here it is.".into()));
    h.send(&s.id, "compare the latency").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    let d = details(&entries);
    assert!(r[0].2.contains("drawn in the chat") && !r[0].1, "{r:?}");
    assert_eq!(
        (d[0]["board"]["kind"].as_str(), &d[0]["board"]["inline"]),
        (Some("html"), &json!(true))
    );
    assert!(r[1].2.contains("card in the chat"), "{r:?}");
    assert_eq!(
        (d[1]["board"]["kind"].as_str(), &d[1]["board"]["inline"]),
        (Some("url"), &json!(false))
    );
    assert_eq!(tiles(&h).await, (vec![], vec![]), "nothing popped up");
    // The same id, updated: the same board, a new version, still drawn in the chat.
    let id = d[0]["board"]["id"].as_str().unwrap().to_string();
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "show", "id": id, "html": "<p>v2</p>"}),
    ));
    h.mock.push(Reply::Text("Updated.".into()));
    h.send(&s.id, "make it a line").await;
    h.settle(&s.id).await;
    let d = details(&h.entries(&s.id).await);
    assert_eq!(d[2]["board"]["id"], id.as_str());
    assert_eq!(d[2]["board"]["inline"], true);
    let b = boards(&h, &s.id).await;
    let v = b.iter().find(|b| b.id == id).unwrap();
    assert_eq!(v.version, 2);
    assert!(matches!(&v.content, BoardContent::Html { html } if html == "<p>v2</p>"));
}

/// Writing in the chat answers a question too: its card closes, and the
/// agent reads the message at once instead of waiting for a click.
#[tokio::test]
async fn a_message_in_the_chat_closes_the_question() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "ask", "prompt": "Go ahead?", "input": "confirm"}),
    ));
    h.mock.push(Reply::Text("Staging first, then.".into()));
    h.send(&s.id, "deploy it").await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !boards(&h, &s.id).await.iter().any(|b| b.ask.is_some()) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the question");
    h.steer(&s.id, "staging first").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert!(
        !results[0].1 && results[0].2.contains("wrote in the chat instead"),
        "{results:?}"
    );
    assert!(boards(&h, &s.id).await.is_empty(), "its page went with it");
    let asked = h.mock.agent_requests();
    assert_eq!(asked.len(), 2);
    let next = asked[1]["messages"].to_string();
    assert!(
        next.find("wrote in the chat instead").unwrap() < next.find("staging first").unwrap(),
        "{next}"
    );
}

/// Two questions in one reply: writing in the chat closes the one that is
/// open, and the one after it is never shown. (Before, it opened and held
/// the message for up to half an hour.)
#[tokio::test]
async fn a_message_in_the_chat_closes_every_question_of_the_reply() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    let ask = |prompt: &str| {
        (
            "whiteboard".to_string(),
            json!({"action": "ask", "prompt": prompt, "input": "confirm"}),
        )
    };
    h.mock
        .push(Reply::Tools(vec![ask("Go ahead?"), ask("Tell the team?")]));
    h.mock.push(Reply::Text("Staging first, then.".into()));
    let mut events = h.engine.subscribe();
    h.send(&s.id, "deploy it").await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !boards(&h, &s.id).await.iter().any(|b| b.ask.is_some()) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the first question");
    h.steer(&s.id, "staging first").await;
    tokio::time::timeout(Duration::from_secs(10), h.settle(&s.id))
        .await
        .expect("the second question held the message");
    let mut shown = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let Event::BoardUpdated { board } = event
            && let Some(ask) = board.ask
            && !shown.contains(&ask.prompt)
        {
            shown.push(ask.prompt);
        }
    }
    assert_eq!(shown, ["Go ahead?"], "the second question was shown");
    let results = tool_results(&h.entries(&s.id).await);
    assert_eq!(results.len(), 2, "{results:?}");
    assert!(
        !results[0].1 && results[0].2.contains("wrote in the chat instead"),
        "{results:?}"
    );
    assert!(
        results[1].1
            && results[1]
                .2
                .starts_with("Not executed: the user sent a message"),
        "{results:?}"
    );
    assert_eq!(h.mock.agent_requests().len(), 2);
}

#[tokio::test]
async fn questions_stay_in_chat_even_when_open_is_requested() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;
    let asked = answer_asks(&h, AskAnswer::Confirm { yes: true });
    // A plain question: in the chat only.
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "ask", "prompt": "Go ahead?", "input": "confirm"}),
    ));
    h.mock.push(Reply::Text("Going.".into()));
    h.send(&s.id, "deploy it").await;
    h.settle(&s.id).await;
    let r = tool_results(&h.entries(&s.id).await);
    assert!(r[0].2.contains("said yes"), "{r:?}");
    {
        let a = asked.lock();
        assert_eq!(a.len(), 1);
        assert!(!a[0].1, "a plain question put a tile up");
    }
    assert!(tiles(&h).await.0.is_empty());

    // A question about a board already visible inline stays in the chat.
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "show", "title": "Designs", "markdown": "A or B"}),
    ));
    h.mock.push(Reply::Text("Made it.".into()));
    h.send(&s.id, "draw two designs").await;
    h.settle(&s.id).await;
    let board = boards(&h, &s.id)
        .await
        .into_iter()
        .find(|b| b.title == "Designs")
        .unwrap();
    assert!(tiles(&h).await.0.is_empty());
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "ask", "id": board.id, "prompt": "Which one?", "input": "confirm"}),
    ));
    h.mock.push(Reply::Text("Thanks.".into()));
    h.send(&s.id, "ask me which").await;
    h.settle(&s.id).await;
    {
        let a = asked.lock();
        assert_eq!(a.len(), 2);
        assert!(
            !a[1].1 && a[1].0.id == board.id,
            "no tile for an inline question"
        );
    }
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "ask", "id": board.id, "prompt": "Which one?", "input": "confirm", "open": true}),
    ));
    h.mock.push(Reply::Text("Thanks.".into()));
    h.send(&s.id, "open it and ask me there").await;
    h.settle(&s.id).await;
    assert!(tiles(&h).await.0.is_empty());
    {
        let a = asked.lock();
        assert_eq!(a.len(), 3);
        assert!(!a[2].1 && a[2].0.id == board.id);
    }

    // A page used to get a tile even without `open` on the question.
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "show", "id": board.id, "url": "https://example.com/"}),
    ));
    h.mock.push(tool(
        "whiteboard",
        json!({"action": "ask", "id": board.id, "prompt": "Ready?", "input": "confirm"}),
    ));
    h.mock.push(Reply::Text("Thanks.".into()));
    h.send(&s.id, "ask me about the page").await;
    h.settle(&s.id).await;
    assert!(tiles(&h).await.0.is_empty());
    let a = asked.lock();
    assert_eq!(a.len(), 4);
    assert!(!a[3].1 && matches!(a[3].0.content, BoardContent::Url { .. }));
}

#[tokio::test]
async fn what_the_user_opens_is_placed_as_before() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;
    // `/show` from the chat: the server puts it beside the chat.
    let b: Whiteboard = call(
        &h,
        Request::CreateBoard {
            session_id: s.id.clone(),
            title: "Mine".into(),
            content: BoardContent::Markdown {
                markdown: "hi".into(),
            },
            placed: false,
        },
    )
    .await;
    assert!(b.by_user);
    let l = layout(&h).await;
    let t = &l.mosaics[0].tiles;
    assert_eq!(t[0].session_id.as_deref(), Some(s.id.as_str()));
    assert_eq!(t[1].board_id.as_deref(), Some(b.id.as_str()));
    // A tile spawned on a device: the device placed it, the server doesn't.
    let w: Whiteboard = call(
        &h,
        Request::CreateBoard {
            session_id: s.id.clone(),
            title: "Spawned".into(),
            content: BoardContent::Url {
                url: "https://example.com/".into(),
            },
            placed: true,
        },
    )
    .await;
    assert!(!tiles(&h).await.0.contains(&w.id));
    // A note the user opens (save_note, then its tile from the app) is theirs.
    let n: Note = call(
        &h,
        Request::SaveNote {
            id: None,
            title: "Groceries".into(),
            content: "milk".into(),
            base_version: None,
            session_id: Some(s.id.clone()),
            client_id: None,
        },
    )
    .await;
    assert!(n.by_user);
    assert!(tiles(&h).await.1.is_empty());
}

// ---- the browser ---------------------------------------------------------

fn have_browser() -> bool {
    let ok = tessera_core::browser::installed(None);
    if !ok {
        eprintln!("no Chromium-family browser installed; skipping");
    }
    ok
}

const LOGIN: &str = r#"<!doctype html><html><head><title>Router</title></head><body>
<h1>Router admin</h1>
<form method="post" action="/login">
  <label>User <input name="user"></label>
  <label>Password <input type="password" name="pw"></label>
  <button>Log in</button>
</form>
<p>Settings: WAN, LAN, Wi-Fi</p>
</body></html>"#;

/// A pretend router admin page: http://127.0.0.1:<port>/
async fn router() -> (String, Arc<Mutex<Vec<String>>>) {
    let posted = Arc::new(Mutex::new(Vec::new()));
    let p = posted.clone();
    let app = Router::new()
        .route("/", get(|| async { axum::response::Html(LOGIN) }))
        .route(
            "/login",
            post(move |body: String| {
                let p = p.clone();
                async move {
                    p.lock().push(body);
                    axum::response::Html(
                        "<!doctype html><title>Status</title><h1>Status</h1><p>WAN: up</p>",
                    )
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), posted)
}

/// Allows every approval.
fn allow_all(h: &Harness) {
    let mut rx = h.engine.subscribe();
    let engine = h.engine.clone();
    tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            if let Event::ApprovalRequested {
                session_id,
                request,
            } = ev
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
}

async fn secret(h: &Harness, name: &str, value: &str, hosts: &[&str]) {
    h.engine
        .handle(
            Request::SaveSecret {
                name: name.into(),
                kind: SecretKind::Token,
                description: String::new(),
                fields: [("value".to_string(), value.to_string())].into(),
                remove_fields: Vec::new(),
                ask: true,
                hosts: hosts.iter().map(|h| h.to_string()).collect(),
                bots: None,
                on_server: None,
                on_machines: None,
                new_name: None,
                machines_default: None,
            },
            None,
        )
        .await
        .unwrap();
}

async fn idle(h: &Harness, id: &str) {
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::time::timeout(Duration::from_secs(90), h.engine.wait_idle(id))
        .await
        .expect("the turn didn't finish");
}

fn assert_shot(d: &Value) {
    let shot = &d["shot"];
    assert_eq!(shot["mime"], "image/jpeg", "{d}");
    assert!(shot["data"].as_str().is_some_and(|s| s.len() > 100), "{d}");
    assert!(
        shot["width"].as_u64().is_some_and(|w| w > 0 && w <= 240),
        "{d}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_agent_browses_and_signs_in_in_the_background() {
    if !have_browser() {
        return;
    }
    let (site, posted) = router().await;
    let url = format!("{site}/");
    let h = harness(vec![], 100_000).await;
    allow_all(&h);
    secret(&h, "ROUTER_PW", "testpw2-router", &["127.0.0.1"]).await;
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;

    // Browsing, and an older instruction's `show: true`: background tabs.
    h.mock
        .push(tool("browser", json!({"action": "open", "url": url})));
    h.mock.push(tool(
        "browser",
        json!({"action": "open", "url": url, "show": true}),
    ));
    // Signing in with a stored login, in the background too.
    h.mock.push(tool(
        "browser",
        json!({"action": "type", "ref": "e1", "text": "admin"}),
    ));
    h.mock.push(tool(
        "browser",
        json!({"action": "type", "ref": "e2", "text": "$ROUTER_PW"}),
    ));
    h.mock.push(tool(
        "browser",
        json!({"action": "click", "text": "Log in"}),
    ));
    h.mock.push(Reply::Text("WAN is up.".into()));
    h.send(&s.id, "check my router's status").await;
    idle(&h, &s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    let d = details(&entries);
    assert_eq!(r.len(), 5, "{r:?}");
    for (i, (_, err, text)) in r.iter().enumerate() {
        assert!(!err, "step {i}: {text}");
    }
    assert!(r[0].2.contains("Opened background tab"), "{}", r[0].2);
    assert!(
        r[1].2.contains("not on screen") && r[1].2.contains("needs_user"),
        "{}",
        r[1].2
    );
    let login = &r[4].2;
    assert!(login.contains("Clicked button \"Log in\""), "{login}");
    assert!(login.contains("WAN: up"), "{login}");
    assert_eq!(posted.lock().as_slice(), ["user=admin&pw=testpw2-router"]);
    // No tile, no board: the steps stay in the chat.
    assert!(boards(&h, &s.id).await.is_empty());
    assert_eq!(tiles(&h).await, (vec![], vec![]));
    for (i, step) in d.iter().enumerate() {
        assert!(
            step["tab"].as_str().is_some_and(|t| t.starts_with('t')),
            "{step}"
        );
        assert!(step["board_id"].is_null(), "{step}");
        if i < 3 {
            assert_shot(step);
        } else {
            // Neither the page with the stored secret nor its form's answer is pictured.
            for key in ["shot", "preview"] {
                assert!(step.get(key).is_none(), "step {i} {key}: {step}");
            }
        }
    }
    for (_, _, text) in &r {
        assert!(!text.contains("testpw2"), "a secret leaked: {text}");
    }

    // The user watches the tab the agent signed in on: it becomes their web
    // view as it is (their device places it), and the agent carries on in it
    // by its old name.
    let tab = d[4]["tab"].as_str().unwrap().to_string();
    let watched: Whiteboard = call(
        &h,
        Request::BrowserWatch {
            session_id: s.id.clone(),
            tab: tab.clone(),
        },
    )
    .await;
    assert!(watched.by_user, "{watched:?}");
    assert!(
        matches!(&watched.content, BoardContent::Url { url } if url.ends_with("/login")),
        "{watched:?}"
    );
    assert!(tiles(&h).await.0.is_empty(), "the device places it");
    let again: Whiteboard = call(
        &h,
        Request::BrowserWatch {
            session_id: s.id.clone(),
            tab: watched.id.clone(),
        },
    )
    .await;
    assert_eq!(again.id, watched.id);
    // Watching the step again by the tab's old name (its tile was closed).
    let by_old: Whiteboard = call(
        &h,
        Request::BrowserWatch {
            session_id: s.id.clone(),
            tab: tab.clone(),
        },
    )
    .await;
    assert_eq!(by_old.id, watched.id);
    h.mock
        .push(tool("browser", json!({"action": "snapshot", "tab": tab})));
    h.mock.push(tool("browser", json!({"action": "tabs"})));
    h.mock.push(Reply::Text("Still up.".into()));
    h.send(&s.id, "and now?").await;
    idle(&h, &s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    let d = details(&entries);
    assert!(!r[5].1 && r[5].2.contains("WAN: up"), "{:?}", r[5]);
    assert_eq!(d[5]["board_id"], watched.id.as_str());
    assert!(
        r[6].2.contains(&watched.id) && r[6].2.contains("web view board"),
        "{}",
        r[6].2
    );
    // Someone else's chat can't watch it.
    let other = h.session().await;
    assert!(
        h.engine
            .handle(
                Request::BrowserWatch {
                    session_id: other.id.clone(),
                    tab: watched.id.clone(),
                },
                None,
            )
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn browser_show_and_handoff_stay_in_chat() {
    if !have_browser() {
        return;
    }
    let (site, _) = router().await;
    let url = format!("{site}/");
    let h = harness(vec![], 100_000).await;
    allow_all(&h);
    let asked = answer_asks(&h, AskAnswer::Confirm { yes: true });
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;

    let before = layout(&h).await.version;
    // Asked to see it: `show` links the live tab in chat.
    h.mock
        .push(tool("browser", json!({"action": "open", "url": url})));
    h.mock.push(tool(
        "browser",
        json!({"action": "show", "reason": "You asked to see it"}),
    ));
    h.mock.push(Reply::Text("Here it is.".into()));
    h.send(&s.id, "show me my router's page").await;
    idle(&h, &s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    assert!(!r[1].1 && r[1].2.contains("card in the chat"), "{r:?}");
    let shown = details(&entries)[1]["board_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_shot(&details(&entries)[1]);
    assert_eq!(details(&entries)[1]["board"]["id"], shown.as_str());
    assert_eq!(layout(&h).await.version, before);
    let saved = boards(&h, &s.id).await;
    assert_eq!(saved.len(), 1);
    assert!(!saved[0].by_user && saved[0].id == shown);

    // The handoff publishes a pending question in chat and waits for Done.
    h.mock.push(tool(
        "browser",
        json!({"action": "needs_user", "url": url, "reason": "Sign in to the router (there is no stored login)"}),
    ));
    h.mock.push(Reply::Text("Thanks.".into()));
    h.send(&s.id, "log in to the router").await;
    idle(&h, &s.id).await;
    let entries = h.entries(&s.id).await;
    let r = tool_results(&entries);
    assert!(!r[2].1 && r[2].2.contains("The user is done"), "{:?}", r[2]);
    assert!(r[2].2.contains("Router admin"), "{}", r[2].2);
    let a = asked.lock().clone();
    assert_eq!(a.len(), 1);
    let (board, on_screen) = &a[0];
    assert!(!*on_screen, "handoff opened a tile");
    let ask = board.ask.as_ref().unwrap();
    assert_eq!(
        ask.prompt,
        "Sign in to the router (there is no stored login)"
    );
    assert!(matches!(ask.input, AskInput::Confirm));
    assert_eq!(details(&entries)[2]["board_id"], board.id.as_str());
    assert_eq!(layout(&h).await.version, before);
    assert!(tiles(&h).await.0.is_empty());

    // No reason, no handover.
    h.mock
        .push(tool("browser", json!({"action": "needs_user"})));
    h.mock.push(Reply::Text("ok".into()));
    h.send(&s.id, "again").await;
    idle(&h, &s.id).await;
    let r = tool_results(&h.entries(&s.id).await);
    assert!(
        r[3].1 && r[3].2.contains("`reason` is required"),
        "{:?}",
        r[3]
    );

    // Reusing an existing board must not reopen its tile either.
    h.mock
        .push(tool("browser", json!({"action": "show", "tab": shown})));
    h.mock.push(Reply::Text("Here.".into()));
    h.send(&s.id, "show the first tab again").await;
    idle(&h, &s.id).await;
    let d = details(&h.entries(&s.id).await);
    assert_eq!(d[4]["board_id"], shown.as_str());
    assert_shot(&d[4]);
    assert_eq!(layout(&h).await.version, before);
}

/// A small live check (`TESSERA_LIVE_MODEL=provider/model`, e.g.
/// `lmstudio/qwen3-32b`, at `TESSERA_LIVE_URL`): a browsing task leaves
/// nothing on screen and "show me" shares the page in chat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_model_browses_in_the_background_and_shows_when_asked() {
    let Ok(model) = std::env::var("TESSERA_LIVE_MODEL") else {
        eprintln!("set TESSERA_LIVE_MODEL");
        return;
    };
    if !have_browser() {
        return;
    }
    let url =
        std::env::var("TESSERA_LIVE_URL").unwrap_or_else(|_| "http://127.0.0.1:1234/v1".into());
    let (provider, id) = model.split_once('/').unwrap();
    let (site, _) = router().await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        format!(
            "default_model = \"{model}\"\n[agent]\nreview_interval = 0\n[[provider]]\nid = \"{provider}\"\nkind = \"openai_chat\"\nbase_url = \"{url}\"\ndiscover = false\n[[provider.models]]\nid = \"{id}\"\ncontext_window = 131072\nreasoning = true\n"
        ),
    )
    .unwrap();
    let engine = tessera_core::Engine::open(
        tessera_core::config::Paths::at(dir.path()),
        tessera_core::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
    let h = Harness {
        engine,
        mock: Mock::start(vec![]).await,
        dir,
        work: std::env::temp_dir(),
        _work_dir: tempfile::tempdir().unwrap(),
    };
    allow_all(&h);
    let s = h.session().await;
    chat_on_screen(&h, &s.id).await;
    let turn = |text: String| {
        let h = &h;
        let id = s.id.clone();
        async move {
            h.send(&id, &text).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            tokio::time::timeout(Duration::from_secs(600), h.engine.wait_idle(&id))
                .await
                .unwrap();
            for (tool, err, out) in tool_results(&h.entries(&id).await) {
                eprintln!(
                    "[{tool}{}] {}",
                    if err { " ERROR" } else { "" },
                    tessera_core::util::truncate(&out, 160)
                );
            }
        }
    };
    turn(format!(
        "Use the browser to open {site}/ and tell me which settings it lists. Be brief."
    ))
    .await;
    let used = tool_results(&h.entries(&s.id).await)
        .iter()
        .any(|(t, err, _)| t == "browser" && !err);
    assert!(used, "the model didn't use the browser");
    assert_eq!(tiles(&h).await, (vec![], vec![]), "browsing put a tile up");
    turn("Show me that page.".into()).await;
    assert!(tiles(&h).await.0.is_empty());
    assert!(
        details(&h.entries(&s.id).await)
            .iter()
            .any(|d| d["action"] == "show" && d["board_id"].is_string())
    );
}
