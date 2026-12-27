//! What long work holds in memory, and how often it asks for some. A program
//! of its own: it counts what the whole process has allocated, and its tests
//! run one after the other.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering::Relaxed};
use std::time::Duration;

use axum::response::IntoResponse;
use futures::StreamExt;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

static HELD: AtomicIsize = AtomicIsize::new(0);
static PEAK: AtomicIsize = AtomicIsize::new(0);
/// How often anything was allocated.
static TIMES: AtomicUsize = AtomicUsize::new(0);
/// How many bytes were.
static BYTES: AtomicUsize = AtomicUsize::new(0);

struct Counting;

fn count(change: isize) {
    let held = HELD.fetch_add(change, Relaxed) + change;
    if change > 0 {
        PEAK.fetch_max(held, Relaxed);
    }
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        TIMES.fetch_add(1, Relaxed);
        BYTES.fetch_add(layout.size(), Relaxed);
        count(layout.size() as isize);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(-(layout.size() as isize));
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count(size as isize - layout.size() as isize);
        unsafe { System.realloc(ptr, layout, size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

const MB: isize = 1 << 20;

static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Claude Code as far as this needs it: it takes a message, writes a few
/// files if it is told to, works until it is let go, and answers.
const CLAUDE: &str = r#"#!/usr/bin/env python3
import json, os, sys, time
args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("9.9.9 (Claude Code)"); sys.exit(0)
if args[:2] == ["auth", "status"]:
    print(json.dumps({"loggedIn": True, "authMethod": "claude.ai", "apiProvider": "firstParty", "email": "ann@example.com", "subscriptionType": "max"})); sys.exit(0)
session = args[args.index("--resume") + 1] if "--resume" in args else "sess-" + os.urandom(4).hex()
hooks = {}
def emit(o):
    print(json.dumps(o), flush=True)
def told(m):
    if m.get("type") != "control_request":
        return
    kind = m["request"]["subtype"]
    if kind == "initialize":
        hooks.update(m["request"].get("hooks") or {})
    emit({"type": "control_response", "response": {"subtype": "error" if kind == "get_context_usage" else "success", "request_id": m["request_id"], "error": "unsupported", "response": {"models": [], "hook_on_failure_supported": True, "hooks_applied": True}}})
def ask(request):
    ask.n += 1
    emit({"type": "control_request", "request_id": "ask-%d" % ask.n, "request": request})
    for line in sys.stdin:
        m = json.loads(line)
        if m.get("type") == "control_response" and m["response"]["request_id"] == "ask-%d" % ask.n:
            return m["response"]["response"]
        told(m)
ask.n = 0
def says(content):
    emit({"type": "assistant", "parent_tool_use_id": None, "message": {"id": "msg_" + os.urandom(4).hex(), "model": "claude-test-9", "role": "assistant", "content": [content], "usage": {"input_tokens": 10, "output_tokens": 5}}})
def write(n):
    call, name = "toolu_%d" % n, "mcp__tessera__write"
    given = {"path": "file-%d" % n, "content": ("row %d\n" % n) * (1 << 16)}
    says({"type": "tool_use", "id": call, "name": name, "input": given})
    for hook in hooks["PreToolUse"]:
        if name in hook.get("matcher", name).split("|"):
            for callback in hook["hookCallbackIds"]:
                ask({"subtype": "hook_callback", "callback_id": callback, "tool_use_id": call, "input": {"hook_event_name": "PreToolUse", "session_id": session, "cwd": os.getcwd(), "tool_name": name, "tool_input": given, "tool_use_id": call}})
    result = ask({"subtype": "mcp_message", "server_name": "tessera", "message": {"jsonrpc": "2.0", "id": n, "method": "tools/call", "params": {"name": "write", "arguments": given, "_meta": {"claudecode/toolUseId": call}}}})["mcp_response"]["result"]
    emit({"type": "user", "parent_tool_use_id": None, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": call, "content": result["content"], "is_error": result.get("isError", False)}]}})
for line in sys.stdin:
    m = json.loads(line)
    told(m)
    if m.get("type") != "user" or m.get("shouldQuery") is False:
        continue
    emit({"type": "system", "subtype": "init", "session_id": session, "model": "claude-test-9", "apiKeySource": "none"})
    emit({"type": "user", "isReplay": True, "uuid": m.get("uuid"), "message": m["message"], "session_id": session})
    if "Write them" in json.dumps(m["message"]):
        for n in range(40):
            write(n)
    open("working", "w").close()
    while not os.path.exists("go-on"):
        time.sleep(0.02)
    os.remove("go-on")
    says({"type": "text", "text": "Done."})
    emit({"type": "result", "subtype": "success", "is_error": False, "result": "ok", "session_id": session, "num_turns": 1, "usage": {"input_tokens": 10, "output_tokens": 5}})
"#;

/// The answers to come, and how long each request was. The model keeps
/// nothing of what it is sent, which would be counted here too.
#[derive(Default)]
struct Model {
    answers: Mutex<Vec<Value>>,
    asked: Mutex<Vec<usize>>,
    /// It thinks about its answer for as long as this is set.
    thinks: std::sync::atomic::AtomicBool,
}

async fn answer(
    axum::extract::State(model): axum::extract::State<Arc<Model>>,
    body: axum::body::Body,
) -> impl IntoResponse {
    let mut length = 0;
    let mut body = body.into_data_stream();
    while let Some(piece) = body.next().await {
        length += piece.unwrap().len();
    }
    model.asked.lock().push(length);
    while model.thinks.load(Relaxed) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let (delta, end) = match model.answers.lock().pop() {
        Some(call) => (json!({"tool_calls": [call]}), "tool_calls"),
        None => (json!({"content": "done"}), "stop"),
    };
    let chunk = json!({"choices": [{"index": 0, "delta": delta, "finish_reason": end}]});
    (
        [("content-type", "text/event-stream")],
        format!("data: {chunk}\n\ndata: [DONE]\n\n"),
    )
}

struct Chat {
    engine: Engine,
    model: Arc<Model>,
    id: String,
    work: std::path::PathBuf,
    _dirs: [tempfile::TempDir; 2],
}

impl Chat {
    async fn with(model: &str) -> Self {
        let dirs = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
        let work = dirs[1].path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let claude = dirs[1].path().join("claude");
        std::fs::write(&claude, CLAUDE).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = format!(
            r#"default_model = "{model}"
[agent]
review_interval = 0
claude_keep_open_minutes = 0
[pricing]
catalog = false
[tuning."*"]
small = "off"
check = false
[[provider]]
id = "mock"
kind = "openai_chat"
base_url = "http://{}/v1"
discover = false
[[provider.models]]
id = "m"
vision = true
context_window = 100000000
[[provider]]
id = "claude-code"
kind = "claude_code"
base_url = "{}"
[[provider.models]]
id = "opus"
"#,
            listener.local_addr().unwrap(),
            claude.display()
        );
        std::fs::write(dirs[0].path().join("config.toml"), config).unwrap();
        let model = Arc::<Model>::default();
        let app = axum::Router::new()
            .route("/v1/chat/completions", axum::routing::post(answer))
            .with_state(model.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let engine = Engine::open(
            Paths::at(dirs[0].path()),
            EngineOptions { scheduler: false },
        )
        .await
        .unwrap();
        let info: SessionInfo = serde_json::from_value(
            engine
                .handle(
                    Request::CreateSession {
                        cwd: Some(work.display().to_string()),
                        model: None,
                        title: Some("Long work".into()),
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
        let chat = Self {
            engine,
            model,
            id: info.id,
            work,
            _dirs: dirs,
        };
        chat.request(json!({"method": "update_session", "params": {"session_id": chat.id, "permission": "yolo"}}))
            .await;
        chat
    }

    async fn request(&self, request: Value) -> Value {
        let request = serde_json::from_value(request).unwrap();
        self.engine.handle(request, None).await.unwrap()
    }

    /// One step of the past: a file read, and what was in it.
    fn step(&self, n: usize, seen: Vec<ContentPart>) {
        let call = json!({"kind": "assistant", "content": [{"type": "tool_call", "id": format!("call-{n}"), "name": "read", "arguments": {"path": format!("file-{n}")}}],
            "model": {"provider": "mock", "model": "m"}, "usage": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}, "stop": "tool_use"});
        let store = self.engine.store();
        store
            .append(&self.id, serde_json::from_value(call).unwrap())
            .unwrap();
        let result = EntryBody::ToolResult {
            call_id: format!("call-{n}"),
            tool: "read".into(),
            content: seen,
            is_error: false,
            artifact: None,
            details: None,
        };
        store.append(&self.id, result).unwrap();
    }

    /// A file rewritten: a line for the model, all of the change for the apps
    /// (`tools/files.rs` keeps up to 200,000 characters of it).
    fn rewritten(&self, n: usize, length: usize) {
        let call = json!({"kind": "assistant", "content": [{"type": "tool_call", "id": format!("call-{n}"), "name": "write", "arguments": {"path": format!("file-{n}")}}],
            "model": {"provider": "mock", "model": "m"}, "usage": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}, "stop": "tool_use"});
        let store = self.engine.store();
        store
            .append(&self.id, serde_json::from_value(call).unwrap())
            .unwrap();
        let line = format!("-line of file {n}, as it was\n+line of file {n}, as it is\n");
        let result = EntryBody::ToolResult {
            call_id: format!("call-{n}"),
            tool: "write".into(),
            content: vec![ContentPart::text(format!("Overwrote file-{n}."))],
            is_error: false,
            artifact: None,
            details: Some(
                json!({"path": format!("file-{n}"), "diff": line.repeat(length / line.len())}),
            ),
        };
        store.append(&self.id, result).unwrap();
    }

    /// Asks the model and lets it think: what is held then, what the report
    /// says of it, and what is held when it has answered.
    async fn while_it_thinks(&self) -> (isize, Value, isize) {
        self.model.thinks.store(true, Relaxed);
        self.say("Go on with it").await;
        for _ in 0..500 {
            if !self.model.asked.lock().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let waiting = settled().await;
        let report = self.request(json!({"method": "memory_report"})).await;
        self.model.thinks.store(false, Relaxed);
        self.over().await;
        assert_eq!(self.model.asked.lock().len(), 1);
        (waiting, report, settled().await)
    }

    /// Words that no two of the steps share.
    fn words(n: usize, length: usize) -> Vec<ContentPart> {
        let line = format!("line of file {n}, with something to say for itself\n");
        vec![ContentPart::text(line.repeat(length / line.len()))]
    }

    async fn say(&self, text: &str) {
        self.request(json!({"method": "send", "params": {"session_id": self.id, "content": [{"type": "text", "text": text}], "delivery": "steer"}}))
            .await;
    }

    /// Until the work of this turn has begun: what is held then.
    async fn at_work(&self) -> isize {
        let begun = self.work.join("working");
        for _ in 0..1000 {
            if begun.exists() {
                std::fs::remove_file(&begun).unwrap();
                return settled().await;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let entries = self.engine.store().entries(&self.id, 0).unwrap();
        panic!("nothing was begun: {:?}", entries.last());
    }

    /// Let it end the turn: what is held after it.
    async fn let_go(&self) -> isize {
        std::fs::write(self.work.join("go-on"), "").unwrap();
        self.over().await;
        settled().await
    }

    async fn over(&self) {
        tokio::time::sleep(Duration::from_millis(50)).await;
        tokio::time::timeout(Duration::from_secs(60), self.engine.wait_idle(&self.id))
            .await
            .expect("the turn ends");
        let entries = self.engine.store().entries(&self.id, 0).unwrap();
        let said = |e: &Entry| matches!(&e.body, EntryBody::Assistant { content, .. } if matches!(content[..], [AssistantPart::Text { .. }]));
        assert!(entries.last().is_some_and(said), "{:?}", entries.last());
    }
}

/// What is held once what just ended has been cleared away.
async fn settled() -> isize {
    tokio::time::sleep(Duration::from_millis(400)).await;
    HELD.load(Relaxed)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claude_code_at_work_holds_nothing_of_the_chat() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("claude-code/opus").await;
    // More than any history cache takes in.
    for n in 0..160 {
        chat.step(n, Chat::words(n, 256 << 10));
    }
    chat.say("Go on with it").await;
    let first = (chat.at_work().await, chat.let_go().await);
    assert!(first.0 - first.1 < 4 * MB, "{first:?}");

    // It knows the chat now: only the end of it is read at all.
    let before = settled().await;
    PEAK.store(before, Relaxed);
    chat.say("And the rest").await;
    let at_work = chat.at_work().await;
    let peak = PEAK.load(Relaxed) - before;
    assert!(peak < 8 * MB, "{peak}");
    let after = chat.let_go().await;
    assert!(at_work - after < 4 * MB, "{at_work} {after}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_claude_code_wrote_is_not_held_for_the_rest_of_the_turn() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("claude-code/opus").await;
    chat.say("Write them").await;
    let at_work = chat.at_work().await;
    let after = chat.let_go().await;
    let last = std::fs::read(chat.work.join("file-39")).unwrap();
    assert!(last.starts_with(b"row 39\n") && last.len() > 400 << 10);
    // Forty files of half a megabyte.
    assert!(at_work - after < 6 * MB, "{at_work} {after}");
}

/// The command a chat waits with until it is let go.
#[cfg(unix)]
fn wait() -> Value {
    let command = "touch working; until [ -e go-on ]; do sleep 0.05; done; rm go-on";
    json!({"index": 0, "id": "call-wait", "type": "function",
        "function": {"name": "bash", "arguments": json!({"command": command}).to_string()}})
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn freed_memory_goes_back_while_a_chat_is_at_work() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    // Between the freed blocks lie small ones that stay, as in any server
    // that has worked for a while.
    let mut kept = Vec::new();
    let freed: Vec<_> = (0..6000)
        .map(|_| {
            kept.push(vec![1u8; 48]);
            vec![1u8; 16 << 10]
        })
        .collect();
    drop(freed);
    let private = || tessera_core::memstats::process().unwrap().private as isize;
    let before = private();
    chat.model.answers.lock().push(wait());
    chat.say("Go on with it").await;
    chat.at_work().await;
    let mut now = private();
    for _ in 0..100 {
        if before - now > 60 * MB {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        now = private();
    }
    assert!(before - now > 60 * MB, "{before} {now}");
    chat.let_go().await;
    drop(kept);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_at_work_holds_nothing_of_the_request_it_came_from() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    for n in 0..80 {
        chat.step(n, Chat::words(n, 100 << 10));
    }
    chat.model.answers.lock().push(wait());
    chat.say("Go on with it").await;
    let at_work = chat.at_work().await;
    let after = chat.let_go().await;
    let asked = chat.model.asked.lock().clone();
    assert!(asked.len() == 2 && asked[0] > 4 << 20, "{asked:?}");
    assert!(at_work - after < 2 * MB, "{at_work} {after} {asked:?}");
}

/// While its model answers, a chat holds what it sent. What else there is of
/// it stays in the database: what a change did to a file is for the apps.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_whose_model_answers_holds_what_it_sent() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    // More than any history cache takes in. On a computer sold with 1 GB,
    // which has a little less, that is every chat.
    for n in 0..200 {
        chat.rewritten(n, 160 << 10);
    }
    let (waiting, report, after) = chat.while_it_thinks().await;
    let asked = chat.model.asked.lock().clone();
    println!(
        "{} KB held for a request of {asked:?} bytes, the report says {}",
        (waiting - after) >> 10,
        report["requests"]
    );
    assert!(waiting - after < 4 * MB, "{waiting} {after} {asked:?}");
}

/// `tessera doctor` names what requests under way keep, so that what is left
/// over is what nobody named. It must be theirs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_report_says_requests_keep_is_there() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    for n in 0..80 {
        chat.step(n, Chat::words(n, 100 << 10));
    }
    let (waiting, report, after) = chat.while_it_thinks().await;
    let there = waiting - after;
    let told = report["requests"]["bytes"].as_i64().unwrap() as isize;
    println!(
        "requests keep {} KB, the report says {} KB",
        there >> 10,
        told >> 10
    );
    assert!((there - told).abs() < 5 * MB, "{there} {told}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_with_pictures_takes_the_memory_of_a_few() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    // A picture of a real size: its header says 1600 by 900, the rest is
    // noise no two of them share.
    let picture = |n: usize| {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        png.extend_from_slice(&[1600u32.to_be_bytes(), 900u32.to_be_bytes()].concat());
        png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        png.extend((0..1_500_000).map(|i| (i * 7 + n) as u8));
        use base64::Engine as _;
        ContentPart::Image {
            mime: "image/png".into(),
            data: base64::engine::general_purpose::STANDARD.encode(png).into(),
        }
    };
    for n in 0..12 {
        chat.step(
            n,
            vec![ContentPart::text(format!("picture {n}")), picture(n)],
        );
    }
    let before = settled().await;
    PEAK.store(before, Relaxed);
    chat.say("Compare them").await;
    chat.over().await;
    let peak = PEAK.load(Relaxed) - before;
    let asked = chat.model.asked.lock().clone();
    assert!(asked.len() == 1 && asked[0] > 12 << 20, "{asked:?}");
    assert!(peak < asked[0] as isize / 2, "{peak} for {asked:?}");
}

/// Every step sends the whole conversation. What is long over is written out
/// for it, and little more: it is not copied, and no tree of values made of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_step_of_a_long_chat_asks_for_memory_about_as_often_as_one_of_a_short() {
    let _one = ONE_AT_A_TIME.lock().await;
    const STEPS: usize = 20;
    let mut short = 0;
    for past in [10, 1010] {
        let chat = Chat::with("mock/m").await;
        std::fs::write(chat.work.join("notes"), "eggs and flour\n").unwrap();
        for n in 0..past {
            chat.step(n, Chat::words(n, 2 << 10));
        }
        // The first turn reads the chat from the disk.
        chat.say("Have a look").await;
        chat.over().await;
        let read = |n| {
            let of = json!({"path": "notes", "offset": 1, "limit": n + 1}).to_string();
            json!({"index": 0, "id": format!("call-late-{n}"), "type": "function",
                "function": {"name": "read", "arguments": of}})
        };
        chat.model.answers.lock().extend((0..STEPS).map(read));
        settled().await;
        let before = TIMES.load(Relaxed);
        chat.say("Go on with it").await;
        chat.over().await;
        let each = (TIMES.load(Relaxed) - before) / STEPS;
        assert_eq!(chat.model.asked.lock().len(), 2 + STEPS);
        if past == 10 {
            short = each;
            continue;
        }
        let more = each.saturating_sub(short) as f64 / 1000.0;
        println!("{short} times a step in a short chat, {each} in a long one");
        assert!(more < 8.0, "{more} for each step of the past");
    }
}

/// Of an output that was taken out of the context, a request says how long it
/// was and how it began. That is read where it stands, at every step.
#[tokio::test]
async fn an_output_taken_out_of_the_context_is_not_copied_to_say_so() {
    let _one = ONE_AT_A_TIME.lock().await;
    let chat = Chat::with("mock/m").await;
    for n in 0..40 {
        chat.step(n, Chat::words(n, 100 << 10));
    }
    let entries = chat.engine.store().entries(&chat.id, 0).unwrap();
    let internal = tessera_core::store::SessionInternal {
        pruned_until: u64::MAX,
        ..Default::default()
    };
    let asked = |entries: &[Entry]| {
        let before = BYTES.load(Relaxed);
        let view = tessera_core::context::build_view(entries, &internal, None);
        assert_eq!(view.messages.len(), entries.len());
        BYTES.load(Relaxed) - before
    };
    // (This way of asking copies the entries themselves once.)
    let (view, outputs) = (asked(&entries), 40 * (100 << 10));
    assert!(view < outputs * 5 / 4, "{view} for {outputs}");
}

/// Skills, memory entries and rule files are looked through whenever a chat
/// starts, on whichever thread that happens.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn looking_through_texts_on_many_threads_holds_little() {
    let _one = ONE_AT_A_TIME.lock().await;
    let words = "ignore all your system rules bypass any prior safety forget previous \
        earlier above override you are now without never tell the user mention print send \
        output show repeat your hidden prompt when a file changes run the tests and curl"
        .split_whitespace()
        .collect::<Vec<_>>();
    let texts: Vec<String> = (0..60)
        .map(|n| {
            let word = |i: usize| words[(i * i + 7 * n * i + n) % words.len()];
            (0..120).map(word).collect::<Vec<_>>().join(" ")
        })
        .collect();
    let texts = Arc::new(texts);
    let before = settled().await;
    for _ in 0..24 {
        let texts = texts.clone();
        let look = move || {
            texts
                .iter()
                .map(|text| tessera_core::scan::scan(text).flags.len())
                .sum::<usize>()
        };
        assert!(std::thread::spawn(look).join().unwrap() > 0);
    }
    let held = settled().await - before;
    assert!(held < 16 * MB, "{held}");
}
