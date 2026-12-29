//! How often a device waits for the server until it is let in and has its
//! first answer. On a phone's network every one of these is a tenth of a
//! second, or three.

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::time::Duration;

use tessera_client::{Client, ServerConfig};
use tessera_core::config::Paths;
use tessera_proto::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, tcp::OwnedReadHalf};

/// One side has said all it can say without an answer.
const QUIET: Duration = Duration::from_millis(150);

/// Between device and server: each side is heard to the end, then all of it
/// goes on at once, as over a long line. Counts the turns: what the device says
/// after the server said something.
#[derive(Default)]
struct Line {
    lines: AtomicUsize,
    turns: AtomicUsize,
}

async fn listen(from: &mut OwnedReadHalf, said: &mut Vec<u8>) {
    while !said.is_empty() || from.read_buf(said).await.is_ok_and(|n| n > 0) {
        match tokio::time::timeout(QUIET, from.read_buf(said)).await {
            Ok(Ok(n)) if n > 0 => {}
            _ => return,
        }
    }
}

impl Line {
    async fn to(server: SocketAddr, older_server: bool) -> (Arc<Line>, String) {
        let door = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = door.local_addr().unwrap();
        let line = Arc::new(Line::default());
        let counts = line.clone();
        tokio::spawn(async move {
            while let Ok((device, _)) = door.accept().await {
                counts.lines.fetch_add(1, SeqCst);
                let server = TcpStream::connect(server).await.unwrap();
                tokio::spawn(counts.clone().carry(device, server, older_server));
            }
        });
        (line, format!("http://{addr}"))
    }

    async fn carry(self: Arc<Self>, device: TcpStream, server: TcpStream, older_server: bool) {
        let (mut from_device, mut to_device) = device.into_split();
        let (mut from_server, mut to_server) = server.into_split();
        let (mut asked, mut answered) = (Vec::new(), Vec::new());
        let mut heard = true;
        loop {
            tokio::select! {
                () = listen(&mut from_device, &mut asked) => {
                    if asked.is_empty() {
                        return;
                    }
                    if std::mem::take(&mut heard) {
                        self.turns.fetch_add(1, SeqCst);
                    }
                    if older_server && asked.starts_with(b"GET /api/secure?") {
                        // It doesn't look at what stands behind the address.
                        let from = asked.iter().position(|b| *b == b'?').unwrap();
                        let to = from + asked[from..].iter().position(|b| *b == b' ').unwrap();
                        asked.drain(from..to);
                    }
                    if to_server.write_all(&std::mem::take(&mut asked)).await.is_err() {
                        return;
                    }
                }
                () = listen(&mut from_server, &mut answered) => {
                    if answered.is_empty() || to_device.write_all(&std::mem::take(&mut answered)).await.is_err() {
                        return;
                    }
                    heard = true;
                }
            }
        }
    }

    fn so_far(&self) -> (usize, usize) {
        (self.lines.load(SeqCst), self.turns.load(SeqCst))
    }
}

/// (connections, turns) of a paired app until its first answer. Tried again
/// while it is more than `known`: a computer with other things to do can pause
/// in mid-sentence, which looks like a turn more, never like one less.
async fn first_answer(older_server: bool, known: (usize, usize)) -> (usize, usize) {
    let mut fewest = once(older_server).await;
    for _ in 0..9 {
        if fewest <= known {
            break;
        }
        fewest = fewest.min(once(older_server).await);
    }
    fewest
}

async fn once(older_server: bool) -> (usize, usize) {
    let dir = tempfile::tempdir().unwrap();
    // A model of its own: a chat needs one, and the computer's are not asked.
    std::fs::write(
        dir.path().join("config.toml"),
        "default_model = \"x/m\"\n[[provider]]\nid = \"x\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:9/v1\"\ndiscover = false\n[[provider.models]]\nid = \"m\"\n",
    )
    .unwrap();
    let engine = tessera_core::Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let door = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = door.local_addr().unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    tokio::spawn(async move { tessera_server::serve_on(door, app).await.unwrap() });
    let identity = tessera_server::load_identity(engine.paths()).unwrap();
    let (_, token) = engine.store().add_device("phone").unwrap();

    let (line, url) = Line::to(addr, older_server).await;
    let client = Client::connect(ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token,
        server_key: tessera_secure::b64(identity.public()),
    });
    let bots: Vec<Bot> = client.call_as(Request::ListBots).await.unwrap();
    assert!(bots.is_empty());
    line.so_far()
}

#[tokio::test]
async fn an_app_is_let_in_after_two_answers() {
    // The socket with the handshake, the login, the question itself. (With a
    // health check first it was one more connection and two more answers.)
    assert_eq!(first_answer(false, (1, 3)).await, (1, 3));
}

#[tokio::test]
async fn a_server_that_answers_the_handshake_only_as_a_frame_goes_on_working() {
    assert_eq!(first_answer(true, (1, 4)).await, (1, 4));
}
