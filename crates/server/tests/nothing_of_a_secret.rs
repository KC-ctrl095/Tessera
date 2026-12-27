//! What somebody stores is gone from everything that had it, in the whole program at once: from what a command printed,
//! from every later request, from what each device is told and finds when it opens the chat, from the search and the log.
//! Each of these has tests of its own; here one chat goes through all of them, with three devices beside it: one that
//! shows the chat and asks for its big pictures itself, one like it that shows something else, an app from before both.
#![cfg(unix)]

#[path = "../../core/tests/common/mod.rs"]
mod common;

use std::io::Write as _;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use common::*;
use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_proto::*;
use tokio_tungstenite::tungstenite::Message;

// Stored from the start: a short one (it counts only where it stands by itself), one of several lines with signs beyond
// ASCII, and two that overlap.
const SHORT: &str = "kiwi-7q";
const LINES: &str =
    "--- caf\u{e9} key ---\nfirst line of it\nsecond line \u{1f33b} of it\n--- end ---";
const LONG: &str = "fixture-long-value";
const LONGER: &str = "long-value-and-more";
/// Stored while the command that prints it runs.
const LATE: &str = "added-while-it-runs-77";
/// Written in a message with a picture, and stored later.
const TYPED: &str = "caf\u{e9}-\u{1f33b}-quillmarzipan";
/// Written in an entry of the memory, which the chat is told of by a note, and stored later.
const TOLD: &str = "door-note-fixture-512";

/// Prints what it was given in every way that is hidden, each in two pieces, on both pipes.
const PRINTS: &str = r#"
import base64, json, os, time
from urllib.parse import quote

def say(pipe, text):
    half = len(text) // 2
    os.write(pipe, b'[' + text[:half])
    time.sleep(.01)
    os.write(pipe, text[half:] + b']\n')

for name in ('SHED_CODE', 'SIGN_KEY', 'LONG_ONE', 'LONG_TWO'):
    value = os.environ[name]
    raw = value.encode()
    ways = [raw]
    if len(raw) >= 8:
        ways += [raw.hex().encode(), base64.b64encode(raw), quote(value, safe='').encode(),
                 json.dumps(value, ensure_ascii=False).encode()]
    for way in ways:
        say(1, way)
        say(2, way)
os.write(1, os.environ['LONG_ONE'].encode() + b'-and-more\n')
open('printed', 'w').close()
while not os.path.exists('late'):
    time.sleep(.02)
print(open('late').read())
"#;

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logs {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logs {
    type Writer = Logs;
    fn make_writer(&'a self) -> Logs {
        self.clone()
    }
}

/// One device: what it asks, and every event that came meanwhile.
struct Device {
    name: &'static str,
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    id: u64,
    heard: Vec<Value>,
}

impl Device {
    async fn new(h: &Harness, addr: SocketAddr, name: &'static str) -> Self {
        let (_, token) = h.engine.store().add_device(name).unwrap();
        let address = format!("ws://{addr}/api/ws?token={token}");
        let (ws, _) = tokio_tungstenite::connect_async(address).await.unwrap();
        Self {
            name,
            ws,
            id: 0,
            heard: Vec::new(),
        }
    }

    async fn next(&mut self) -> Value {
        loop {
            if let Message::Text(text) = self.ws.next().await.unwrap().unwrap() {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["event"].is_object() {
                    self.heard.push(value["event"].clone());
                }
                return value;
            }
        }
    }

    async fn ask(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        let id = self.id;
        let mut ask = json!({ "id": id, "method": method });
        if !params.is_null() {
            ask["params"] = params;
        }
        let ask = ask.to_string();
        self.ws.send(Message::Text(ask.into())).await.unwrap();
        loop {
            let answer = self.next().await;
            if answer["id"] == id {
                assert!(answer["error"].is_null(), "{method}: {answer}");
                return answer["result"].clone();
            }
        }
    }

    /// Everything it was told until now.
    async fn listen(&mut self) {
        let pause = Duration::from_millis(300);
        while tokio::time::timeout(pause, self.next()).await.is_ok() {}
    }

    /// A whole turn.
    async fn say(&mut self, h: &Harness, chat: &str, text: &str) {
        let content = json!([{ "type": "text", "text": text }]);
        self.ask("send", json!({ "session_id": chat, "content": content }))
            .await;
        h.settle(chat).await;
    }
}

/// The ways a value is hidden in, worked out here and not asked of the program: as it is, and a longer one also in hex, in
/// base64 (as far as that is the same whatever follows), for an address and as JSON has it.
fn written(value: &str) -> Vec<String> {
    let bytes = value.as_bytes();
    let mut ways = vec![value.to_string()];
    if bytes.len() < 8 {
        return ways;
    }
    ways.push(bytes.iter().map(|b| format!("{b:02x}")).collect());
    let whole = &bytes[..bytes.len() / 3 * 3];
    ways.push(base64::engine::general_purpose::STANDARD.encode(whole));
    let in_address = |b: &u8| match b {
        b if b.is_ascii_alphanumeric() || b"-_.~".contains(b) => char::from(*b).to_string(),
        b => format!("%{b:02X}"),
    };
    ways.push(bytes.iter().map(in_address).collect());
    let json = Value::from(value).to_string();
    ways.push(json[1..json.len() - 1].to_string());
    ways
}

/// As a person would look for it: a short one only where it stands by itself.
fn says(text: &str, value: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    text.match_indices(value).any(|(at, _)| {
        value.chars().count() >= 8
            || !(text[..at].chars().next_back().is_some_and(word)
                || text[at + value.len()..].chars().next().is_some_and(word))
    })
}

/// Every text in `value`, its names too, and those in a text that is JSON itself (the arguments of a call).
fn texts(value: &Value, all: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            match serde_json::from_str::<Value>(text) {
                Ok(inner) if inner.is_object() || inner.is_array() => texts(&inner, all),
                _ => {}
            }
            all.push(text.clone());
        }
        Value::Array(items) => items.iter().for_each(|v| texts(v, all)),
        Value::Object(items) => {
            for (name, v) in items {
                all.push(name.clone());
                texts(v, all);
            }
        }
        _ => {}
    }
}

fn clean(what: &str, value: &Value, stored: &[&str]) {
    let mut all = Vec::new();
    texts(value, &mut all);
    for way in stored.iter().flat_map(|v| written(v)) {
        for text in &all {
            assert!(!says(text, &way), "{what} says {way:?}: {text}");
        }
    }
}

/// A PNG that stays big, however it is packed.
fn png(side: u32) -> Vec<u8> {
    let mut file = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut part = |kind: &[u8], data: &[u8]| {
        let mut sum = flate2::Crc::new();
        sum.update(kind);
        sum.update(data);
        file.extend((data.len() as u32).to_be_bytes());
        file.extend(kind);
        file.extend(data);
        file.extend(sum.sum().to_be_bytes());
    };
    let mut head = Vec::new();
    head.extend(side.to_be_bytes());
    head.extend(side.to_be_bytes());
    head.extend([8, 2, 0, 0, 0]);
    part(b"IHDR", &head);
    let mut grain = 1u32;
    let mut dots = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    for _ in 0..side {
        let mut line = vec![0u8];
        for _ in 0..side * 3 {
            grain = grain.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            line.push((grain >> 24) as u8);
        }
        dots.write_all(&line).unwrap();
    }
    part(b"IDAT", &dots.finish().unwrap());
    part(b"IEND", &[]);
    file
}

async fn until(what: &str, mut there: impl FnMut() -> bool) {
    for _ in 0..1_000 {
        if there() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_is_stored_is_gone_from_everything_that_had_it() {
    let logs = Logs::default();
    tracing_subscriber::fmt()
        .with_env_filter("info")
        .with_writer(logs.clone())
        .with_ansi(false)
        .init();
    let settings = "[security]\nsandbox = 'off'\nredact_patterns = false";
    let h = harness_agent(vec![], 100_000, settings).await;
    // (Whoever stores something does it here, not on one of the three devices.)
    let store = async |method: &str, params: Value| {
        let request = json!({ "method": method, "params": params });
        let request: Request = serde_json::from_value(request).unwrap();
        h.engine.handle(request, None).await.unwrap()
    };
    for (name, value) in [
        ("SHED_CODE", SHORT),
        ("SIGN_KEY", LINES),
        ("LONG_ONE", LONG),
        ("LONG_TWO", LONGER),
    ] {
        store("set_secret", json!({ "name": name, "value": value })).await;
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = tessera_server::router(h.engine.clone(), None).unwrap();
    tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });

    let chat = h.session().await.id;
    let auto = json!({ "session_id": chat, "permission": "auto" });
    store("update_session", auto).await;
    let mut shows = Device::new(&h, addr, "the device that shows the chat").await;
    let mut elsewhere = Device::new(&h, addr, "the one that shows something else").await;
    let mut before = Device::new(&h, addr, "the app from before").await;
    for device in [&mut shows, &mut elsewhere] {
        device.ask("negotiate_pictures", Value::Null).await;
        device
            .ask("follow_chats", json!({ "session_ids": [] }))
            .await;
    }
    shows
        .ask("follow_chats", json!({ "session_ids": [chat] }))
        .await;

    // A message with a big picture and something nobody has said is a password.
    let profile = "Likes short answers";
    store(
        "set_memory",
        json!({ "target": "user", "content": profile }),
    )
    .await;
    let picture = base64::engine::general_purpose::STANDARD.encode(png(90));
    let content = vec![
        ContentPart::Image {
            mime: "image/png".into(),
            data: picture.into(),
        },
        ContentPart::text(format!("The label says {TYPED}. What is this?")),
    ];
    shows
        .ask("send", json!({ "session_id": chat, "content": content }))
        .await;
    h.settle(&chat).await;

    // Meanwhile the memory has something new: a note tells the chat of it.
    let more = format!("{profile}\n\u{a7}\nThe note on the door says {TOLD}");
    store("set_memory", json!({ "target": "user", "content": more })).await;

    // A command prints what is stored, and something that is stored while it runs.
    std::fs::write(h.work.join("prints.py"), PRINTS).unwrap();
    let command = "SHED_CODE=$SHED_CODE SIGN_KEY=$SIGN_KEY LONG_ONE=$LONG_ONE LONG_TWO=$LONG_TWO python3 prints.py";
    h.mock.push(Reply::Tools(vec![(
        "bash".into(),
        json!({ "command": command }),
    )]));
    h.mock.push(Reply::Text("It printed them.".into()));
    let content = json!([{ "type": "text", "text": "Print them." }]);
    shows
        .ask("send", json!({ "session_id": chat, "content": content }))
        .await;
    until("nothing was printed", || h.work.join("printed").exists()).await;
    store("set_secret", json!({ "name": "LATE_ONE", "value": LATE })).await;
    std::fs::write(h.work.join("late.new"), LATE).unwrap();
    std::fs::rename(h.work.join("late.new"), h.work.join("late")).unwrap();
    h.settle(&chat).await;

    let mut stored = vec![SHORT, LINES, LONG, LONGER, LATE];
    let entries = h.entries(&chat).await;
    clean("the chat", &json!(entries), &stored);
    let printed = tool_results(&entries).pop().unwrap().2;
    // One way of the short one, five of the others, each on two pipes, then the two that overlap and the late one.
    let hidden = printed.matches("[REDACTED]").count();
    assert!(hidden >= (1 + 3 * 5) * 2 + 2, "{hidden}: {printed}");
    // While it ran, whoever watched saw nothing of what was stored before. (The late one was, as ever: what is printed
    // live is looked through with the values from its start.)
    for device in [&mut shows, &mut before] {
        device.listen().await;
        clean(device.name, &json!(device.heard), &stored[..4]);
        // (Nor when its pieces are put together.)
        let output = device.heard.iter().filter(|e| e["type"] == "tool_output");
        let output: String = output.filter_map(|e| e["chunk"].as_str()).collect();
        assert!(output.contains("[REDACTED]") && output.contains(LATE));
        clean("the running output", &json!(output), &stored[..4]);
    }
    // This test proves nothing unless the other two were there until now.
    let asked = json!(*h.mock.state.requests.lock()).to_string();
    assert!(asked.contains(TYPED) && asked.contains(TOLD), "never told");
    for device in [&shows, &before] {
        assert!(json!(device.heard).to_string().contains(TYPED));
    }
    let look = json!({ "query": "quillmarzipan" });
    let mut found = 0;
    for _ in 0..100 {
        let hits = shows.ask("search", look.clone()).await;
        found = hits.as_array().unwrap().len();
        if found > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(found, 1, "the search knows the message");

    // Now they are typed into a card, one after the other.
    for (name, value) in [("DOOR_LABEL", TYPED), ("DOOR_NOTE", TOLD)] {
        let card = json!({ "name": name, "kind": "token" });
        h.mock
            .push(Reply::Tools(vec![("save_secret".into(), card)]));
        h.mock.push(Reply::Text("You can type it there.".into()));
        shows.say(&h, &chat, "Keep it for later.").await;
        let call_id = h
            .entries(&chat)
            .await
            .iter()
            .rev()
            .find_map(|e| match &e.body {
                EntryBody::ToolResult {
                    call_id,
                    details: Some(d),
                    ..
                } if d.get("secret_entry").is_some() => Some(call_id.clone()),
                _ => None,
            })
            .expect("a card");
        // (Asking for the chat further down made it one that this device holds.)
        elsewhere
            .ask("follow_chats", json!({ "session_ids": [] }))
            .await;
        for device in [&mut shows, &mut elsewhere, &mut before] {
            device.listen().await;
            device.heard.clear();
        }
        let asked = h.mock.state.requests.lock().len();
        let fields = json!({ "value": value });
        store(
            "save_chat_secret",
            json!({ "session_id": chat, "call_id": call_id, "fields": fields }),
        )
        .await;
        stored.push(value);

        shows.say(&h, &chat, "Go on.").await;
        shows.ask("compact", json!({ "session_id": chat })).await;
        h.settle(&chat).await;
        shows.say(&h, &chat, "And now?").await;

        let later = json!(h.mock.state.requests.lock()[asked..]);
        assert!(later.as_array().unwrap().len() >= 2);
        clean("a later request", &later, &stored);
        for device in [&mut shows, &mut elsewhere, &mut before] {
            device.listen().await;
            clean(device.name, &json!(device.heard), &stored);
        }
        // Whoever shows the chat was told of the message as it is now, whoever doesn't was not.
        let told = |d: &Device| d.heard.iter().any(|e| e["type"] == "entries_changed");
        assert!(told(&shows) && told(&before) && !told(&elsewhere));
        for device in [&mut shows, &mut elsewhere, &mut before] {
            for method in ["list_sessions", "get_session_page", "get_session"] {
                let params = match method {
                    "list_sessions" => json!({}),
                    _ => json!({ "session_id": chat }),
                };
                let answer = device.ask(method, params).await;
                clean(&format!("{method} of {}", device.name), &answer, &stored);
            }
        }
        let hits = shows.ask("search", look.clone()).await;
        assert!(hits.as_array().unwrap().is_empty(), "{hits}");
    }

    let logged = String::from_utf8_lossy(&logs.0.lock()).into_owned();
    clean("the log", &json!(logged), &stored);
}
