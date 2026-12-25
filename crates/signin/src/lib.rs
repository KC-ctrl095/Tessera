//! The way back from OpenAI's sign-in page to the computer or phone it was
//! opened on, as OpenAI's own Codex program does it: for as long as one
//! sign-in lasts, something listens at `http://127.0.0.1:1455/auth/callback`
//! (or 1457; OpenAI sends people to no other address).
//!
//! The desktop app, the Android app, the command line and the server (for a
//! browser page on the same computer) all use this. It knows nothing of
//! tokens: it hands the page's answer, a code that only the server can use,
//! to whoever began the sign-in, and tells the person how it went.

use std::future::Future;
use std::io;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, mpsc, oneshot};

/// The two ports OpenAI knows, in the order its own program tries them.
pub const PORTS: [u16; 2] = [1455, 1457];
pub const PATH: &str = "/auth/callback";
/// ChatGPT may add this to the state it gives back (codex-rs, callback_params.rs).
const STATE_SUFFIX: &str = ".onboarding_entrypoint=life_sciences";
/// A code and a state are a few hundred bytes.
const MAX_REQUEST: usize = 16 * 1024;
const READ_LIMIT: Duration = Duration::from_secs(10);
/// Browsers open connections ahead of time; more than this many is no browser.
const AT_ONCE: usize = 16;

/// Whether `given` is the state this sign-in was begun with. Takes the same
/// time for every wrong one.
pub fn same_state(given: &str, mine: &str) -> bool {
    let given = given.strip_suffix(STATE_SUFFIX).unwrap_or(given);
    !mine.is_empty()
        && given.len() == mine.len()
        && given
            .bytes()
            .zip(mine.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// The `state` in an address, or in what stands behind its `?`; empty when
/// there is none.
pub fn state_in(address: &str) -> String {
    let query = address.split_once('?').map_or(address, |(_, q)| q);
    let query = query.split('#').next().unwrap_or_default();
    let raw = query
        .split('&')
        .find_map(|part| part.strip_prefix("state="))
        .unwrap_or_default();
    let mut bytes = raw.bytes();
    let mut plain = Vec::with_capacity(raw.len());
    while let Some(b) = bytes.next() {
        let hex = |b: Option<u8>| b.and_then(|b| (b as char).to_digit(16));
        plain.push(match b {
            b'%' => match (hex(bytes.next()), hex(bytes.next())) {
                (Some(a), Some(b)) => (a * 16 + b) as u8,
                _ => return String::new(),
            },
            b => b,
        });
    }
    String::from_utf8(plain).unwrap_or_default()
}

/// For tests: a made-up OpenAI on this computer (`http://127.0.0.1:PORT`)
/// takes the place of the real one. No other address is accepted, so nothing
/// set here can send a person or a token elsewhere.
pub fn stand_in() -> Option<&'static str> {
    static SET: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SET.get_or_init(|| {
        let set = std::env::var("TESSERA_TEST_OPENAI").ok()?;
        is_stand_in(&set).then_some(set)
    })
    .as_deref()
}

fn is_stand_in(address: &str) -> bool {
    address
        .strip_prefix("http://127.0.0.1:")
        .is_some_and(|port| port.parse::<u16>().is_ok_and(|p| port == p.to_string()))
}

/// Only OpenAI's own two pages (its sign-in, and where a code is typed in): a
/// server can't have anything else opened. Beside them only the stand-in of
/// the tests, which builds that people get know from the variable alone.
pub fn may_open(url: &str) -> bool {
    opens(url, stand_in(), cfg!(debug_assertions))
}

fn opens(url: &str, stand_in: Option<&str>, debug: bool) -> bool {
    let rest = url
        .strip_prefix("https://auth.openai.com")
        .or_else(|| url.strip_prefix(stand_in?))
        .or_else(|| {
            let here = url.strip_prefix("http://127.0.0.1:").filter(|_| debug)?;
            let (port, _) = here.split_once('/')?;
            port.parse::<u16>().ok()?;
            here.strip_prefix(port)
        });
    rest.is_some_and(|rest| rest.starts_with("/oauth/authorize?") || rest == "/codex/device")
}

/// How it went, for the page in the browser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Said {
    SignedIn,
    /// Why not, in a sentence for the person.
    Failed(String),
    /// Not known yet (the server is away for a moment): Tessera goes on.
    GoesOn,
    /// It belongs to another sign-in, or to none. This one waits on.
    NotThis,
}

pub struct WayBack {
    listener: TcpListener,
    port: u16,
}

impl WayBack {
    /// The first of the two ports that is free. Both can be taken: OpenAI's
    /// own program may be signing in. Then the sign-in goes on with a code.
    /// Asked a few times: an earlier sign-in of ours may be letting go of one.
    pub async fn listen() -> io::Result<Self> {
        for _ in 0..4 {
            if let Ok(way) = Self::listen_on(&PORTS).await {
                return Ok(way);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        Self::listen_on(&PORTS).await
    }

    pub async fn listen_on(ports: &[u16]) -> io::Result<Self> {
        let mut last = io::Error::from(io::ErrorKind::AddrNotAvailable);
        for &port in ports {
            match TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
                Ok(listener) => {
                    let port = listener.local_addr()?.port();
                    return Ok(Self { listener, port });
                }
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Answer the browser until a sign-in came through, well or not; the port
    /// is free again when this returns or is dropped. `told` gets what stands
    /// behind the `?` of the address and says how it went. `back` is a link
    /// that leads back to the app, where a page can have one.
    pub async fn serve<F, Fut>(self, back: Option<&str>, told: F) -> Said
    where
        F: Fn(String) -> Fut,
        Fut: Future<Output = Said>,
    {
        let slots = Arc::new(Semaphore::new(AT_ONCE));
        let (asked, mut questions) = mpsc::channel::<Question>(1);
        let port = self.port;
        let back: Option<Arc<str>> = back.map(Into::into);
        let mut open = tokio::task::JoinSet::new();
        let (said, written) = loop {
            tokio::select! {
                got = self.listener.accept() => {
                    let Ok((stream, _)) = got else {
                        // Out of files for a moment: not in a hurry, and not for good.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        continue;
                    };
                    while open.try_join_next().is_some() {}
                    let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
                    let (asked, back) = (asked.clone(), back.clone());
                    open.spawn(async move {
                        let _slot = slot;
                        let _ = answer(stream, port, back.as_deref(), &asked).await;
                    });
                }
                // One question at a time: a code can be used once.
                Some(q) = questions.recv() => {
                    let said = told(q.query).await;
                    let _ = q.reply.send(said.clone());
                    if said != Said::NotThis {
                        break (said, q.written);
                    }
                }
            }
        };
        // The last thing the person sees of it is written to its end. Other
        // connections, opened ahead of time, don't hold the port.
        let _ = tokio::time::timeout(Duration::from_secs(2), written).await;
        said
    }
}

/// What a browser came back with, and who waits for the page it gets.
struct Question {
    query: String,
    reply: oneshot::Sender<Said>,
    /// Ends when that page is written.
    written: oneshot::Receiver<()>,
}

async fn answer(
    mut stream: TcpStream,
    port: u16,
    back: Option<&str>,
    asked: &mpsc::Sender<Question>,
) -> io::Result<()> {
    let head = tokio::time::timeout(READ_LIMIT, head(&mut stream))
        .await
        .map_err(|_| io::ErrorKind::TimedOut)??;
    let (_writing, written) = oneshot::channel::<()>();
    let (status, body) = match query_of(&head, port) {
        Err(status) => (status, page("Nothing here.", None)),
        Ok(query) => {
            let (reply, said) = oneshot::channel();
            let q = Question {
                query,
                reply,
                written,
            };
            let said = match asked.send(q).await {
                Ok(()) => said.await.unwrap_or(Said::NotThis),
                Err(_) => Said::NotThis,
            };
            let ok = "200 OK";
            match said {
                Said::SignedIn => (ok, page("Signed in. You can go back to Tessera.", back)),
                Said::GoesOn => (ok, page("You can go back to Tessera.", back)),
                Said::Failed(why) => (ok, page(&why, back)),
                Said::NotThis => (
                    "400 Bad Request",
                    page(
                        "This page belongs to another sign-in. Go back to Tessera.",
                        back,
                    ),
                ),
            }
        }
    };
    // Nothing of this address is kept, sent on or shown inside another page.
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Connection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         X-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\n\
         Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(reply.as_bytes()).await?;
    stream.shutdown().await
}

/// The lines before the empty one.
async fn head(stream: &mut TcpStream) -> io::Result<String> {
    let mut got = Vec::new();
    let mut part = [0u8; 2048];
    while !got.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut part).await?;
        if n == 0 || got.len() + n > MAX_REQUEST {
            return Err(io::ErrorKind::InvalidData.into());
        }
        got.extend_from_slice(&part[..n]);
    }
    String::from_utf8(got).map_err(|_| io::ErrorKind::InvalidData.into())
}

/// What stands behind the `?`, of the one address there is here.
fn query_of(head: &str, port: u16) -> Result<String, &'static str> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next(), first.next().unwrap_or_default());
    // By its own name only: a page elsewhere whose name was pointed at this
    // computer says that name here.
    let named = lines.find_map(|l| {
        let (name, value) = l.split_once(':')?;
        name.eq_ignore_ascii_case("host").then(|| value.trim())
    });
    if ![format!("127.0.0.1:{port}"), format!("localhost:{port}")]
        .iter()
        .any(|own| named == Some(own))
    {
        return Err("421 Misdirected Request");
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != PATH {
        return Err("404 Not Found");
    }
    if method != Some("GET") {
        return Err("405 Method Not Allowed");
    }
    Ok(query.to_owned())
}

fn page(says: &str, back: Option<&str>) -> String {
    let link = back.map_or(String::new(), |b| {
        format!("<a href=\"{}\">Back to Tessera</a>", escaped(b))
    });
    format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\">\
         <title>Tessera</title><style>:root{{color-scheme:light dark}}body{{margin:0;min-height:100vh;display:grid;place-content:center;gap:24px;\
         padding:24px;box-sizing:border-box;font:18px/1.5 system-ui,sans-serif;background:#fff;color:#161616}}p{{margin:0;max-width:26em}}\
         a{{justify-self:start;padding:10px 16px;border-radius:4px;background:#161616;color:#fff;text-decoration:none}}\
         @media(prefers-color-scheme:dark){{body{{background:#0b0b0c;color:#ececec}}a{{background:#ececec;color:#161616}}}}</style>\
         <p>{}</p>{link}</html>",
        escaped(says)
    )
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_openais_pages_are_opened() {
        let tests = Some("http://127.0.0.1:19371");
        for page in ["/oauth/authorize?state=x", "/codex/device"] {
            assert!(may_open(&format!("https://auth.openai.com{page}")));
            // A build that people get: nothing on this computer, whatever a
            // server says, but the stand-in it was started with.
            let here = format!("http://127.0.0.1:19371{page}");
            assert!(!opens(&here, None, false), "{here}");
            assert!(opens(&here, tests, false) && opens(&here, None, true));
            let other = format!("http://127.0.0.1:19372{page}");
            assert!(!opens(&other, tests, false), "{other}");
        }
        for not in [
            "https://auth.openai.com.example.com/oauth/authorize?",
            "https://auth.openai.com@example.com/oauth/authorize?",
            "https://auth.openai.com/codex/device?to=x",
            "https://auth.openai.com/logout",
            "http://auth.openai.com/oauth/authorize?",
            "http://127.0.0.1.example.com/oauth/authorize?",
            "http://127.0.0.1:19371/admin?to=/oauth/authorize?",
            "http://127.0.0.1:19371@example.com/oauth/authorize?",
            "http://127.0.0.1:193711/oauth/authorize?",
            "file:///etc/hosts",
            "javascript:alert(1)",
        ] {
            assert!(!opens(not, tests, false), "{not}");
        }
    }

    #[test]
    fn only_a_stand_in_on_this_computer_can_take_openais_place() {
        assert!(is_stand_in("http://127.0.0.1:19371"));
        for not in [
            "",
            "http://127.0.0.1",
            "http://127.0.0.1:",
            "http://127.0.0.1:0x1",
            "http://127.0.0.1:19371/",
            "http://127.0.0.1:19371@example.com",
            "http://127.0.0.1:19371.example.com",
            "http://127.0.0.1:99999",
            "http://localhost:19371",
            "https://127.0.0.1:19371",
            "http://example.com:80",
        ] {
            assert!(!is_stand_in(not), "{not}");
        }
    }

    use std::sync::Mutex;

    async fn get(port: u16, target: &str, host: &str) -> String {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let ask = format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n");
        s.write_all(ask.as_bytes()).await.unwrap();
        let mut got = String::new();
        let _ = s.read_to_string(&mut got).await;
        got
    }

    #[test]
    fn only_the_state_it_was_begun_with_counts() {
        assert!(same_state("abc", "abc"));
        assert!(same_state("abc.onboarding_entrypoint=life_sciences", "abc"));
        for wrong in ["", "ab", "abd", "abcd", "abc.onboarding_entrypoint=other"] {
            assert!(!same_state(wrong, "abc"), "{wrong}");
        }
        assert!(!same_state("", ""));
    }

    #[test]
    fn the_state_is_found_in_what_comes_back() {
        let page = "https://auth.openai.com/oauth/authorize?a=b&state=a-b_c&x=y";
        assert_eq!(state_in(page), "a-b_c");
        let back = "code=c&state=a-b_c.onboarding_entrypoint%3Dlife_sciences";
        assert!(same_state(&state_in(back), &state_in(page)));
        for none in ["", "code=c", "mystate=x", "state=%zz", "state=%"] {
            assert_eq!(state_in(none), "", "{none}");
        }
    }

    #[tokio::test]
    async fn others_on_this_computer_cannot_end_or_use_it() {
        let way = WayBack::listen_on(&[0]).await.unwrap();
        let port = way.port();
        let told = Arc::new(Mutex::new(Vec::new()));
        let serving = tokio::spawn({
            let told = told.clone();
            async move {
                way.serve(Some("x:\"back"), |query| {
                    told.lock().unwrap().push(query.clone());
                    async move {
                        match query.as_str() {
                            "code=c&state=mine" => Said::SignedIn,
                            _ => Said::NotThis,
                        }
                    }
                })
                .await
            }
        });
        let own = format!("127.0.0.1:{port}");
        // A connection opened ahead of time and never used is in nobody's way.
        let _idle = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        for (target, host, status) in [
            ("/", own.as_str(), "404"),
            ("/cancel", &own, "404"),
            ("/auth/callback/x?state=mine", &own, "404"),
            // Its name pointed at this computer from outside.
            ("/auth/callback?code=c&state=mine", "evil.example", "421"),
            ("/auth/callback?code=c&state=wrong", &own, "400"),
            ("/auth/callback", &own, "400"),
        ] {
            let got = get(port, target, host).await;
            assert!(
                got.starts_with(&format!("HTTP/1.1 {status}")),
                "{target}: {got}"
            );
            assert!(!got.contains("Signed in"));
        }
        let got = get(port, "/auth/callback?code=c&state=mine", &own).await;
        assert!(got.starts_with("HTTP/1.1 200"), "{got}");
        assert!(got.contains("Signed in. You can go back to Tessera."));
        assert!(got.contains("href=\"x:&quot;back\"") && got.contains("no-store"));
        assert!(
            !got.contains("mine"),
            "the page repeats nothing it was given"
        );
        assert_eq!(serving.await.unwrap(), Said::SignedIn);
        assert_eq!(told.lock().unwrap().len(), 3);
        // The port is free at once.
        WayBack::listen_on(&[port]).await.unwrap();
    }

    #[tokio::test]
    async fn the_second_port_is_taken_when_the_first_is_not_free() {
        let first = WayBack::listen_on(&[0]).await.unwrap();
        let other = WayBack::listen_on(&[0]).await.unwrap();
        let (a, b) = (first.port(), other.port());
        drop(other);
        let second = WayBack::listen_on(&[a, b]).await.unwrap();
        assert_eq!(second.port(), b);
        assert!(WayBack::listen_on(&[a, b]).await.is_err());
    }

    #[test]
    fn what_openai_says_is_shown_as_text() {
        let page = page("<script>x</script>", None);
        assert!(page.contains("&lt;script&gt;") && !page.contains("<script"));
    }
}
