//! Two chats on the user's own single-slot model server, end to end with
//! paused time. The server is shaped like a local model mux in front of
//! llama.cpp: one request at a time, and a request that waits 30 seconds for
//! its turn is refused with "503 Local model is busy; retry shortly". The
//! chats take turns in slices so each can reuse the one cached prompt.

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

/// The server: one slot, a 30 s wait before "busy", `hold` per answer.
struct Mux {
    slot: tokio::sync::Mutex<()>,
    hold: Duration,
    busy: AtomicUsize,
    active: AtomicUsize,
    most_at_once: AtomicUsize,
    /// The last user message of each request answered, in order.
    served: Mutex<Vec<String>>,
    cache: Mutex<Vec<u8>>,
    search_started: tokio::sync::Notify,
}

async fn chat(State(m): State<Arc<Mux>>, axum::Json(req): axum::Json<Value>) -> Response {
    let Ok(_slot) = tokio::time::timeout(Duration::from_secs(30), m.slot.lock()).await else {
        m.busy.fetch_add(1, Ordering::SeqCst);
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(json!({"error": {"message": "Local model is busy; retry shortly"}})),
        )
            .into_response();
    };
    let now = m.active.fetch_add(1, Ordering::SeqCst) + 1;
    m.most_at_once.fetch_max(now, Ordering::SeqCst);
    let messages = req["messages"].as_array().unwrap();
    let who = if common::title_request(&req) {
        "title".into()
    } else if req["tools"]
        .as_array()
        .is_some_and(|t| t.len() == 1 && t[0]["function"]["name"] == "memory")
    {
        "review".into()
    } else {
        messages
            .iter()
            .rev()
            .find(|x| x["role"] == "user")
            .map(|x| x["content"].to_string())
            .unwrap_or_default()
    };
    // As in efficiency_tests, compare the actual tools and messages. Count
    // a hit only if the previous request is still a prefix of this one.
    let mut prompt = serde_json::to_vec(&req["tools"]).unwrap();
    for msg in messages {
        prompt.extend(serde_json::to_vec(msg).unwrap());
    }
    let tokens = prompt.len() / 4;
    let previous = std::mem::replace(&mut *m.cache.lock(), prompt.clone());
    let cached = if prompt.starts_with(&previous) {
        previous.len() / 4
    } else {
        0
    };
    tokio::time::sleep(m.hold).await;
    m.served.lock().push(who.clone());
    m.active.fetch_sub(1, Ordering::SeqCst);
    let step = messages.iter().filter(|m| m["role"] == "tool").count() + 1;
    let steps = if who.contains("ten steps") {
        10
    } else if who.contains("five steps") {
        5
    } else if who.contains("search") || who.contains("ask me") {
        2
    } else {
        1
    };
    let (delta, finish) = if step < steps {
        let (name, args) = if who.contains("ask me") {
            (
                "whiteboard",
                json!({"action":"ask","title":"Draft","prompt":"Use this draft?","input":"confirm"}),
            )
        } else if who.contains("search") {
            ("web_search", json!({"query":"spring"}))
        } else {
            ("read", json!({"path":format!("draft{step}.txt")}))
        };
        (
            json!({"tool_calls":[{"index":0,"id":format!("call_{step}"),"type":"function","function":{"name":name,"arguments":args.to_string()}}]}),
            "tool_calls",
        )
    } else {
        (json!({"content": format!("answered {who}")}), "stop")
    };
    let chunks = [
        json!({"choices": [{"index": 0, "delta": delta}]}),
        json!({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}],
            "timings": {"cache_n": cached, "prompt_n": tokens - cached},
            "usage": {"prompt_tokens": tokens, "completion_tokens": 5, "prompt_tokens_details":{"cached_tokens":cached}}}),
    ];
    let mut body = String::new();
    for c in chunks {
        body.push_str(&format!("data: {c}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    ([("content-type", "text/event-stream")], body).into_response()
}

struct Rig {
    engine: Engine,
    mux: Arc<Mux>,
    _dir: tempfile::TempDir,
    work: tempfile::TempDir,
}

async fn rig(hold: Duration) -> Rig {
    with_review(hold, 0, "").await
}

async fn with_review(hold: Duration, interval: u32, slots: &str) -> Rig {
    let mux = Arc::new(Mux {
        slot: tokio::sync::Mutex::new(()),
        hold,
        busy: AtomicUsize::new(0),
        active: AtomicUsize::new(0),
        most_at_once: AtomicUsize::new(0),
        served: Mutex::new(Vec::new()),
        cache: Mutex::default(),
        search_started: tokio::sync::Notify::new(),
    });
    let app = Router::new()
        .route("/v1/chat/completions", post(chat))
        .route(
            "/v1/search",
            post(|State(m): State<Arc<Mux>>| async move {
                m.search_started.notify_one();
                tokio::time::sleep(Duration::from_secs(10)).await;
                // (Without any result the search would go on to a real service.)
                axum::Json(json!({"results":[{"title":"Spring","url":"https://example.com/","content":"March to May"}]}))
            }),
        )
        .with_state(mux.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let config = format!(
        "default_model = \"local/m\"\n[agent]\nreview_interval = {interval}\ncompletion_check = false\n[web]\nsearch = \"tavily\"\ntavily_url = \"{url}\"\n[tuning.\"*\"]\nsmall = \"off\"\ncheck = false\n[[provider]]\nid = \"local\"\nkind = \"openai_chat\"\nbase_url = \"{url}\"\ndiscover = false\n{slots}\n[[provider.models]]\nid = \"m\"\ncontext_window = 100000\nmax_output = 2000\n"
    );
    std::fs::write(dir.path().join("config.toml"), config).unwrap();
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let work = tempfile::tempdir().unwrap();
    for i in 1..10 {
        std::fs::write(
            work.path().join(format!("draft{i}.txt")),
            format!("Draft {i}"),
        )
        .unwrap();
    }
    Rig {
        engine,
        mux,
        _dir: dir,
        work,
    }
}

impl Rig {
    async fn start(&self, text: &str) -> String {
        self.send(text, Some(text.into())).await
    }

    async fn send(&self, text: &str, title: Option<String>) -> String {
        let v = self
            .engine
            .handle(
                Request::CreateSession {
                    cwd: Some(self.work.path().display().to_string()),
                    model: None,
                    title,
                    bot_id: None,
                    private: false,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap();
        let s: SessionInfo = serde_json::from_value(v).unwrap();
        self.engine
            .handle(
                Request::Send {
                    client_id: None,
                    voice: None,
                    session_id: s.id.clone(),
                    content: vec![ContentPart::text(text)],
                    delivery: Delivery::Auto,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        s.id
    }

    /// Until the server is working on an answer.
    async fn answering(&self) {
        tokio::time::timeout(Duration::from_secs(60), async {
            while self.mux.active.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the first chat never reached the server");
    }

    async fn finish(&self, id: &str) {
        tokio::time::timeout(Duration::from_secs(4 * 3600), self.engine.wait_idle(id))
            .await
            .expect("the turn never ended");
    }

    async fn snapshot(&self, id: &str) -> SessionSnapshot {
        let v = self
            .engine
            .handle(
                Request::GetSession {
                    session_id: id.into(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap();
        serde_json::from_value(v).unwrap()
    }
}

fn notices(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Notice { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn said(entries: &[Entry]) -> String {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<String>(),
            ),
            _ => None,
        })
        .collect()
}

/// Both chats send at once; each answer takes `hold`. Returns what each chat
/// ended with.
async fn two_chats(hold: Duration) -> (Rig, [(SessionStatus, Vec<String>, String); 2]) {
    let r = rig(hold).await;
    let a = r.start("first").await;
    r.answering().await;
    let b = r.start("second").await;
    r.finish(&a).await;
    r.finish(&b).await;
    let mut out = Vec::new();
    for id in [&a, &b] {
        let s = r.snapshot(id).await;
        out.push((s.info.status, notices(&s.entries), said(&s.entries)));
    }
    (r, out.try_into().unwrap())
}

#[tokio::test(start_paused = true)]
async fn two_chats_take_turns_instead_of_being_told_the_model_is_busy() {
    // 90 s answers: the second chat's first try would wait 30 s and be
    // refused, and its retry again, before the first chat is done.
    let (r, chats) = two_chats(Duration::from_secs(90)).await;
    for (status, notices, said) in &chats {
        assert_eq!(*status, SessionStatus::Idle, "{notices:?}");
        assert!(notices.is_empty(), "{notices:?}");
        assert!(said.starts_with("answered"), "{said:?}");
    }
    assert_eq!(
        r.mux.busy.load(Ordering::SeqCst),
        0,
        "the server refused a request"
    );
    assert_eq!(r.mux.most_at_once.load(Ordering::SeqCst), 1);
    // In the order they asked.
    let served = r.mux.served.lock().clone();
    assert_eq!(served.len(), 2, "{served:?}");
    assert!(
        served[0].contains("first") && served[1].contains("second"),
        "{served:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_long_answer_keeps_the_other_chat_waiting_not_failing() {
    // Longer than the whole retry schedule of a watched chat (ten tries over
    // about six minutes, each waiting 30 s at the server): the second chat
    // used to end with "Local model is busy". Now it just waits its turn.
    let (r, chats) = two_chats(Duration::from_secs(20 * 60)).await;
    let (status, notices, said) = &chats[1];
    assert_eq!(*status, SessionStatus::Idle, "{notices:?}");
    assert!(said.contains("second"), "{said:?}");
    assert_eq!(r.mux.busy.load(Ordering::SeqCst), 0);
    assert_eq!(r.mux.most_at_once.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn legacy_auto_waits_behind_the_busy_local_chat() {
    let r = rig(Duration::from_secs(60)).await;
    let id = r.start("first question").await;
    r.answering().await;
    r.engine
        .handle(
            serde_json::from_value(json!({
                "method": "send", "params": { "session_id": id,
                    "content": [ContentPart::text("second question")] }
            }))
            .unwrap(),
            None,
        )
        .await
        .unwrap();
    let q = r.snapshot(&id).await.queued;
    assert_eq!(q.len(), 1);
    assert_eq!(q[0].text, "second question");
    assert!(!q[0].steer && !q[0].interrupt);
    r.finish(&id).await;
    let served = r.mux.served.lock();
    assert_eq!(served.len(), 2, "{served:?}");
    assert!(served[0].contains("first question") && served[1].contains("second question"));
    assert_eq!(r.mux.most_at_once.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn stop_ends_a_chat_waiting_for_its_turn_at_once() {
    let r = rig(Duration::from_secs(600)).await;
    let a = r.start("first").await;
    r.answering().await;
    let b = r.start("second").await;
    // The second chat is waiting for the first one's answer.
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(
        r.snapshot(&b).await.info.local_model_wait.as_deref(),
        Some(WAIT)
    );
    let t0 = tokio::time::Instant::now();
    r.engine
        .handle(
            Request::Abort {
                session_id: b.clone(),
            },
            None,
        )
        .await
        .unwrap();
    r.finish(&b).await;
    assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
    let s = r.snapshot(&b).await;
    assert!(s.info.local_model_wait.is_none());
    assert_ne!(
        s.info.status,
        SessionStatus::Error,
        "{:?}",
        notices(&s.entries)
    );
    // The first chat carries on and gets its answer; the stopped one never
    // reached the server.
    r.finish(&a).await;
    let served = r.mux.served.lock().clone();
    assert_eq!(served.len(), 1, "{served:?}");
    assert!(served[0].contains("first"), "{served:?}");
    assert_eq!(r.mux.busy.load(Ordering::SeqCst), 0);
}

const WAIT: &str = "Waiting for the local model: another chat is using it";

impl Rig {
    async fn cold(&self, id: &str, steps: usize) -> usize {
        self.finish(id).await;
        let s = self.snapshot(id).await;
        let cached: Vec<_> = s
            .entries
            .iter()
            .filter_map(|e| match &e.body {
                EntryBody::Assistant { usage, .. } => Some(usage.cache_read),
                _ => None,
            })
            .collect();
        assert_eq!(cached.len(), steps, "{:?}", notices(&s.entries));
        let cold = cached.iter().filter(|&&n| n == 0).count();
        println!("{}: {cold}/{steps} cold {cached:?}", s.info.title);
        cold
    }

    fn order(&self) -> String {
        self.mux
            .served
            .lock()
            .iter()
            .map(|s| s.chars().find(char::is_ascii_alphabetic).unwrap())
            .collect()
    }
}

#[tokio::test(start_paused = true)]
async fn five_steps_each_read_the_whole_prompt_only_on_handover() {
    let r = rig(Duration::from_secs(5)).await;
    let a = r.start("A five steps").await;
    r.answering().await;
    let mut events = r.engine.subscribe();
    let b = r.start("B five steps").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        r.snapshot(&b).await.info.local_model_wait.as_deref(),
        Some(WAIT)
    );
    let cold_a = r.cold(&a, 5).await;
    r.answering().await;
    let admitted = r.snapshot(&b).await.info;
    assert_eq!(admitted.status, SessionStatus::Running);
    assert!(admitted.local_model_wait.is_none());
    let mut waits: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|event| match event {
            Event::SessionUpdated { session } if session.id == b => Some(session.local_model_wait),
            _ => None,
        })
        .collect();
    waits.dedup();
    assert!(waits.ends_with(&[Some(WAIT.into()), None]), "{waits:?}");
    let cold = cold_a + r.cold(&b, 5).await;
    assert_eq!(cold, 2, "{}", r.order());
    assert_eq!(r.order(), "AAAAABBBBB");
}

#[tokio::test(start_paused = true)]
async fn a_third_chat_gets_its_turn_before_the_first_returns() {
    let r = rig(Duration::from_secs(5)).await;
    let a = r.start("A ten steps").await;
    r.answering().await;
    let b = r.start("B five steps").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let c = r.start("C").await;
    let cold = r.cold(&a, 10).await + r.cold(&b, 5).await + r.cold(&c, 1).await;
    assert_eq!(cold, 4, "{}", r.order());
    assert_eq!(r.order(), "AAAAAAAABBBBBCAA");
}

#[tokio::test(start_paused = true)]
async fn a_slow_tool_gives_up_the_slot() {
    let r = rig(Duration::from_secs(1)).await;
    r.engine
        .handle(
            Request::SetSearchKey {
                provider: "tavily".into(),
                key: "fixture".into(),
            },
            None,
        )
        .await
        .unwrap();
    let a = r.start("A search").await;
    tokio::time::timeout(Duration::from_secs(5), r.mux.search_started.notified())
        .await
        .unwrap();
    let b = r.start("B").await;
    tokio::time::timeout(Duration::from_secs(4), r.finish(&b))
        .await
        .unwrap();
    assert_eq!(r.cold(&a, 2).await + r.cold(&b, 1).await, 3);
    assert_eq!(r.order(), "ABA");
}

/// A helper or another chat has the model for up to eight steps: what the user
/// says to a working agent meanwhile is answered after the one at work.
#[tokio::test(start_paused = true)]
async fn what_the_user_says_to_a_working_agent_is_answered_next() {
    let r = rig(Duration::from_secs(3)).await;
    r.engine
        .handle(
            Request::SetSearchKey {
                provider: "tavily".into(),
                key: "fixture".into(),
            },
            None,
        )
        .await
        .unwrap();
    let a = r.start("A search").await;
    tokio::time::timeout(Duration::from_secs(5), r.mux.search_started.notified())
        .await
        .unwrap();
    let b = r.start("B ten steps").await;
    r.answering().await;
    r.engine
        .handle(
            Request::Send {
                session_id: a.clone(),
                client_id: None,
                voice: None,
                content: vec![ContentPart::text("Umbrella or not?")],
                delivery: Delivery::Steer,
                attachments: Vec::new(),
            },
            None,
        )
        .await
        .unwrap();
    r.finish(&a).await;
    r.finish(&b).await;
    let served = r.mux.served.lock().clone();
    let at = served.iter().position(|s| s.contains("Umbrella")).unwrap();
    // The search takes ten seconds and each step of the other chat three: it
    // ends in the middle of the third.
    assert_eq!((at, served.len()), (4, 12), "{served:?}");
    assert!(said(&r.snapshot(&a).await.entries).contains("Umbrella"));
}

#[tokio::test(start_paused = true)]
async fn another_chats_title_and_review_wait_for_the_slot_to_go_quiet() {
    check_background_order("parallel = 1").await;
}

#[tokio::test(start_paused = true)]
async fn an_unreported_slot_count_also_keeps_the_turn_warm() {
    check_background_order("").await;
}

async fn check_background_order(slots: &str) {
    let r = with_review(Duration::from_secs(5), 1, slots).await;
    let a = r.send("A short question", None).await;
    r.answering().await;
    let b = r.start("B five steps").await;
    let cold = r.cold(&a, 1).await + r.cold(&b, 5).await;
    // Both the title and review became due as B took the slot. Neither
    // should have to run between B's steps, nor disappear altogether.
    tokio::time::timeout(Duration::from_secs(120), async {
        while !r.order().contains('t') || !r.order().contains('r') {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    })
    .await
    .unwrap();
    eprintln!("{slots:?}: {cold}/6 cold, {}", r.order());
    assert_eq!(cold, 2, "{}", r.order());
    assert!(r.order().starts_with("ABBBBB"), "{}", r.order());
}

#[tokio::test(start_paused = true)]
async fn a_follow_up_during_the_title_wait_leaves_the_first_words() {
    let r = with_review(Duration::from_secs(15), 0, "parallel = 1").await;
    let a = r.send("A short question", None).await;
    r.finish(&a).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    // Said while the title waits: a name made now would be about that.
    r.engine
        .handle(
            Request::Send {
                session_id: a.clone(),
                client_id: None,
                voice: None,
                content: vec![ContentPart::text("B five steps")],
                delivery: Delivery::Auto,
                attachments: Vec::new(),
            },
            None,
        )
        .await
        .unwrap();
    r.finish(&a).await;
    tokio::time::sleep(Duration::from_secs(30)).await;
    let title = r.snapshot(&a).await.info.title;
    assert_eq!(title, "A short question");
    assert_eq!(r.order(), "ABBBBB", "nobody is asked for a name any more");
}

#[tokio::test(start_paused = true)]
async fn waiting_for_the_user_gives_up_the_slot_immediately() {
    let r = rig(Duration::from_secs(5)).await;
    let a = r.start("A ask me").await;
    r.answering().await;
    let b = r.start("B").await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(
        r.snapshot(&a).await.info.status,
        SessionStatus::AwaitingApproval
    );
    assert!(r.snapshot(&b).await.info.local_model_wait.is_none());
    assert_eq!(r.mux.active.load(Ordering::SeqCst), 1);
    r.engine
        .handle(
            Request::Abort {
                session_id: a.clone(),
            },
            None,
        )
        .await
        .unwrap();
    r.finish(&a).await;
    r.finish(&b).await;
    assert_eq!(r.order(), "AB");
}

#[tokio::test(start_paused = true)]
async fn a_slow_model_yields_after_ninety_seconds_even_with_steps_left() {
    let r = rig(Duration::from_secs(35)).await;
    let a = r.start("A five steps").await;
    r.answering().await;
    let b = r.start("B").await;
    assert_eq!(r.cold(&a, 5).await + r.cold(&b, 1).await, 3);
    // Don't cut off the third request already running at the deadline.
    assert_eq!(r.order(), "AAABAA");
}
