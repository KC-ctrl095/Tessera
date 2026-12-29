//! What the same answers cost on an encrypted connection, in bytes: for a
//! device that opens packed messages and for one from before.
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tessera_core::{Engine, EngineOptions, config::Paths};
use tessera_proto::SessionInfo;
use tokio_tungstenite::tungstenite::Message;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Server {
    engine: Engine,
    addr: std::net::SocketAddr,
    dir: tempfile::TempDir,
}

async fn server() -> Server {
    let dir = tempfile::tempdir().unwrap();
    // A model of its own: a chat needs one, and the computer's are not asked.
    std::fs::write(
        dir.path().join("config.toml"),
        "default_model = \"x/m\"\n[[provider]]\nid = \"x\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:9/v1\"\ndiscover = false\n[[provider.models]]\nid = \"m\"\n",
    )
    .unwrap();
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    Server { engine, addr, dir }
}

/// A device on a connection of its own, and the bytes that came over it.
struct Device {
    ws: Socket,
    channel: tessera_secure::Channel,
    id: u64,
    bytes: usize,
    /// What happened, and what each of it cost.
    events: Vec<(Value, usize)>,
}

impl Device {
    /// `unpacks`: what it says of packed messages in its login. Its opener
    /// takes them only with `opens`, and one that isn't meant for it ends here.
    async fn new(s: &Server, unpacks: Option<Value>, opens: bool) -> Self {
        let identity = tessera_server::load_identity(s.engine.paths()).unwrap();
        let (_, token) = s.engine.store().add_device("phone").unwrap();
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/api/secure", s.addr))
            .await
            .unwrap();
        let mut ws = ws;
        let (init, first) = tessera_secure::Initiator::start(identity.public()).unwrap();
        ws.send(Message::Binary(first.into())).await.unwrap();
        let reply = ws.next().await.unwrap().unwrap().into_data();
        let mut device = Self {
            ws,
            channel: init.finish(&reply).unwrap(),
            id: 0,
            bytes: 0,
            events: Vec::new(),
        };
        if opens {
            device.channel.opener.allow_packed();
        }
        let mut login = json!({ "token": token });
        if let Some(unpacks) = unpacks {
            login["unpacks"] = unpacks;
        }
        device.say(login).await;
        assert_eq!(device.next().await.0["ok"], true);
        device
    }

    async fn say(&mut self, what: Value) {
        for frame in self
            .channel
            .sealer
            .seal(what.to_string().as_bytes())
            .unwrap()
        {
            self.ws.send(Message::Binary(frame.into())).await.unwrap();
        }
    }

    /// The next message and what it cost.
    async fn next(&mut self) -> (Value, usize) {
        let before = self.bytes;
        loop {
            if let Message::Binary(frame) = self.ws.next().await.unwrap().unwrap() {
                self.bytes += frame.len();
                if let Some(whole) = self.channel.opener.open(&frame).unwrap() {
                    let said: Value = serde_json::from_slice(&whole).unwrap();
                    let cost = self.bytes - before;
                    if said["event"].is_object() {
                        self.events.push((said["event"].clone(), cost));
                    }
                    return (said, cost);
                }
            }
        }
    }

    async fn ask(&mut self, method: &str, params: Value) -> (Value, usize) {
        self.id += 1;
        let id = self.id;
        let mut request = json!({ "id": id, "method": method });
        if !params.is_null() {
            request["params"] = params;
        }
        self.say(request).await;
        loop {
            let (answer, cost) = self.next().await;
            if answer["id"] == id {
                assert!(answer["error"].is_null(), "{method}: {answer}");
                return (answer["result"].clone(), cost);
            }
        }
    }

    async fn event(&mut self, kind: &str) -> (Value, usize) {
        loop {
            if let Some(event) = self.events.iter().find(|(e, _)| e["type"] == kind) {
                return event.clone();
            }
            self.next().await;
        }
    }
}

const APP: fn() -> Option<Value> = || Some(json!({ "from": 100, "words": 1 }));

#[tokio::test]
async fn what_a_chat_and_the_list_cost() {
    let s = server().await;
    // Forty questions and answers of a real text, a hundred chats.
    let text: Vec<char> = include_str!("../../../docs/TESTING.md").chars().collect();
    let create = |n: usize| {
        let of = json!({ "title": format!("Chat {n} about something"), "cwd": s.dir.path() });
        serde_json::from_value(json!({ "method": "create_session", "params": of })).unwrap()
    };
    let mut chat = String::new();
    for n in 0..100 {
        let made = s.engine.handle(create(n), None).await.unwrap();
        chat = serde_json::from_value::<SessionInfo>(made).unwrap().id;
    }
    for piece in text.chunks(1_500).cycle().take(40) {
        let text: String = piece.iter().collect();
        let (asked, said) = text.split_at(text.floor_char_boundary(200));
        for body in [
            json!({ "kind": "user", "content": [{ "type": "text", "text": asked }] }),
            json!({ "kind": "assistant", "content": [{ "type": "text", "text": said }],
                "model": { "provider": "fixture", "model": "m" }, "stop": "stop",
                "usage": { "input": 0, "output": 0, "cache_read": 0, "cache_write": 0 } }),
        ] {
            let body = serde_json::from_value(body).unwrap();
            s.engine.store().append(&chat, body).unwrap();
        }
    }

    let mut old = Device::new(&s, None, false).await;
    let mut new = Device::new(&s, APP(), true).await;
    for (method, params, percent) in [
        ("list_session_page", json!({}), 40),
        ("get_session_page", json!({ "session_id": chat }), 65),
    ] {
        let (before, whole) = old.ask(method, params.clone()).await;
        let (now, packed) = new.ask(method, params).await;
        assert_eq!(before, now);
        println!("{method}: {whole} -> {packed}");
        assert!(
            packed * 100 < whole * percent,
            "{method}: {packed} of {whole}"
        );
    }
    // A small event gains by the words both sides know.
    let renamed = json!({ "session_id": chat, "title": "Another name" });
    old.ask("update_session", renamed).await;
    let (before, whole) = old.event("session_updated").await;
    let (now, packed) = new.event("session_updated").await;
    assert_eq!(before, now);
    println!("session_updated: {whole} -> {packed}");
    assert!(packed * 100 < whole * 60, "{packed} of {whole}");
}

/// A device that opens packed messages gets the answers with a credential in
/// them as they are: this one's opener would refuse any other.
#[tokio::test]
async fn what_holds_a_credential_is_never_packed() {
    let s = server().await;
    let mut device = Device::new(&s, APP(), false).await;
    let hello = json!({ "client": "test", "version": "0" });
    device.ask("hello", hello).await;
    for method in ["create_pairing", "get_server_route", "list_devices"] {
        device.ask(method, Value::Null).await;
    }
}

/// The page asks its first questions right behind its login. Refused, it must
/// still hear why: a line closed over unread words is reset, and Windows then
/// throws away what the device hadn't read yet.
#[tokio::test]
async fn a_refused_login_is_heard_with_questions_behind_it() {
    let s = server().await;
    let identity = tessera_server::load_identity(s.engine.paths()).unwrap();
    let url = format!("ws://{}/api/secure", s.addr);
    let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let (init, first) = tessera_secure::Initiator::start(identity.public()).unwrap();
    ws.send(Message::Binary(first.into())).await.unwrap();
    let reply = ws.next().await.unwrap().unwrap().into_data();
    let mut channel = init.finish(&reply).unwrap();
    // More than the server takes in with one look, so that some are unread
    // whenever it gets to the login.
    let ask = json!({ "id": 1, "method": "hello", "params": { "client": "x".repeat(8 << 10) } });
    let login = json!({ "token": "nobody's" });
    for what in std::iter::once(&login).chain(std::iter::repeat_n(&ask, 64)) {
        for frame in channel.sealer.seal(what.to_string().as_bytes()).unwrap() {
            ws.feed(Message::Binary(frame.into())).await.unwrap();
        }
    }
    ws.flush().await.unwrap();
    // Time enough for a reset to overtake the answer.
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let mut said = Value::Null;
    while said.is_null() {
        match ws.next().await {
            Some(Ok(Message::Binary(frame))) => {
                if let Some(whole) = channel.opener.open(&frame).unwrap() {
                    said = serde_json::from_slice(&whole).unwrap();
                }
            }
            end => panic!("closed without a word: {end:?}"),
        }
    }
    assert_eq!(said["ok"], false);
    // (On a line that was reset there is no goodbye any more.)
    ws.close(None).await.unwrap();
}
