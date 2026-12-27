use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst};

use futures::FutureExt as _;

use super::*;

/// A server with one file, a connection that can go away, and a list of what it was asked.
struct Fake {
    data: Vec<u8>,
    asked: Mutex<Vec<u64>>,
    connected: watch::Sender<bool>,
    left: AtomicBool,
    /// Pieces answered only when the test says so.
    held: watch::Sender<bool>,
    busy: AtomicUsize,
    most: AtomicUsize,
    fail: AtomicUsize,
    /// Which connection it is, and whether each failure ends one.
    link: AtomicU64,
    shaky: AtomicBool,
    refuse: AtomicBool,
}

impl Fake {
    fn new(size: usize) -> Arc<Self> {
        Arc::new(Self {
            data: (0..size).map(|i| (i / 7 % 251) as u8).collect(),
            asked: Mutex::default(),
            connected: watch::Sender::new(true),
            left: AtomicBool::new(false),
            held: watch::Sender::new(false),
            busy: AtomicUsize::new(0),
            most: AtomicUsize::new(0),
            fail: AtomicUsize::new(0),
            link: AtomicU64::new(0),
            shaky: AtomicBool::new(false),
            refuse: AtomicBool::new(false),
        })
    }
}

#[derive(Clone)]
struct Here(Arc<Fake>);

impl Server for Here {
    fn read(&self, _: &str, offset: u64) -> BoxFuture<'static, Result<FileChunk, Trouble>> {
        let f = self.0.clone();
        async move {
            f.asked.lock().push(offset);
            let busy = f.busy.fetch_add(1, SeqCst) + 1;
            f.most.fetch_max(busy, SeqCst);
            tokio::time::sleep(Duration::from_millis(3)).await;
            let mut held = f.held.subscribe();
            let _ = held.wait_for(|h| !h).await;
            f.busy.fetch_sub(1, SeqCst);
            if f.refuse.load(SeqCst) {
                return Err(Trouble::No("no such file".into()));
            }
            if !*f.connected.borrow() || f.fail.load(SeqCst) > 0 {
                if f.fail.load(SeqCst) > 0 {
                    f.fail.fetch_sub(1, SeqCst);
                    f.link.fetch_add(f.shaky.load(SeqCst) as u64, SeqCst);
                }
                return Err(Trouble::Lost("connection lost".into()));
            }
            let end = (offset + PIECE).min(f.data.len() as u64);
            let data = &f.data[offset as usize..end as usize];
            Ok(FileChunk {
                offset,
                size: f.data.len() as u64,
                data: base64::engine::general_purpose::STANDARD.encode(data),
                eof: end == f.data.len() as u64,
            })
        }
        .boxed()
    }

    fn link(&self) -> Option<(u64, u64)> {
        let n = self.0.link.load(SeqCst);
        self.0.connected.borrow().then_some((1, n))
    }

    fn back(self: Arc<Self>) -> BoxFuture<'static, bool> {
        let f = self.0.clone();
        async move {
            let mut c = f.connected.subscribe();
            let _ = c.wait_for(|c| *c).await;
            !f.left.load(SeqCst)
        }
        .boxed()
    }

    fn current(&self) -> bool {
        !self.0.left.load(SeqCst)
    }
}

const HOST: &str = "127.0.0.1:4";

struct Stage {
    shelf: Shelf,
    server: Arc<Fake>,
    item: Arc<Item>,
    _dir: tempfile::TempDir,
}

fn stage(size: usize) -> Stage {
    let dir = tempfile::tempdir().unwrap();
    let shelf = Shelf::new(dir.path().join("media"), 64 << 20).unwrap().0;
    let server = Fake::new(size);
    let item = shelf
        .item("a1", size as u64, Arc::new(Here(server.clone())))
        .unwrap();
    Stage {
        shelf,
        server,
        item,
        _dir: dir,
    }
}

impl Stage {
    fn get(&self, range: Option<&str>) -> Response<Body> {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HOST.parse().unwrap());
        if let Some(r) = range {
            h.insert(header::RANGE, r.parse().unwrap());
        }
        let path = path(&self.item, "video/mp4").unwrap();
        answer(&self.shelf, HOST, &Method::GET, &path, &h)
    }

    async fn bytes(&self, range: &str) -> (u16, String, Vec<u8>) {
        let r = self.get(Some(range));
        let status = r.status().as_u16();
        let said = r
            .headers()
            .get(header::CONTENT_RANGE)
            .map(|v| v.to_str().unwrap().to_string())
            .unwrap_or_default();
        let body = axum::body::to_bytes(r.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, said, body.to_vec())
    }
}

const P: usize = PIECE as usize;

#[test]
fn a_range_header_is_read_the_careful_way() {
    for (range, want) in [
        (None, Part::All),
        (Some("bytes=0-"), Part::Some(0, 1000)),
        (Some("bytes=0-0"), Part::Some(0, 1)),
        (Some("bytes=200-299"), Part::Some(200, 300)),
        (Some("bytes=999-"), Part::Some(999, 1000)),
        (Some("bytes=999-5000"), Part::Some(999, 1000)),
        (Some("bytes=-1"), Part::Some(999, 1000)),
        (Some("bytes=-5000"), Part::Some(0, 1000)),
        (Some("bytes=1000-"), Part::Outside),
        (Some("bytes=99999999999999999999999-"), Part::Outside),
        (Some("bytes=5-99999999999999999999999"), Part::Some(5, 1000)),
        (Some("bytes=-0"), Part::Outside),
        // Several, backwards, other units and nonsense: the whole file.
        (Some("bytes=0-1,5-9"), Part::All),
        (Some("bytes=9-5"), Part::All),
        (Some("items=0-5"), Part::All),
        (Some("bytes=+1-5"), Part::All),
        (Some("bytes=a-b"), Part::All),
        (Some("bytes=5-b"), Part::All),
        (Some("bytes=-"), Part::All),
        (Some("bytes="), Part::All),
        (Some(""), Part::All),
    ] {
        assert_eq!(part(range, 1000), want, "{range:?}");
    }
    assert_eq!(part(Some("bytes=0-"), 0), Part::Outside);
    assert_eq!(part(Some("bytes=-5"), 0), Part::Outside);
}

#[tokio::test]
async fn a_player_gets_the_first_the_middle_and_the_last_bytes() {
    let size = 3 * P + 100;
    let s = stage(size);
    let d = &s.server.data;
    let (status, said, body) = s.bytes("bytes=0-9").await;
    assert_eq!((status, said), (206, format!("bytes 0-9/{size}")));
    assert_eq!(body, d[..10]);
    // Across the edge of two pieces.
    let (_, _, body) = s.bytes(&format!("bytes={}-{}", 2 * P - 5, 2 * P + 4)).await;
    assert_eq!(body, d[2 * P - 5..2 * P + 5]);
    let (_, said, body) = s.bytes("bytes=-1").await;
    assert_eq!(said, format!("bytes {0}-{0}/{size}", size - 1));
    assert_eq!(body, d[size - 1..]);
    let (status, said, body) = s.bytes(&format!("bytes={size}-")).await;
    assert_eq!((status, said), (416, format!("bytes */{size}")));
    assert!(body.is_empty());
    let r = s.get(None);
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()[header::CONTENT_LENGTH], size.to_string());
    assert_eq!(r.headers()[header::CONTENT_TYPE], "video/mp4");
    assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
    let all = axum::body::to_bytes(r.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(all == d);
    // However often it was read: no piece was fetched twice.
    let mut asked = s.server.asked.lock().clone();
    asked.sort();
    assert_eq!(asked, [0, PIECE, 2 * PIECE, 3 * PIECE]);
}

#[tokio::test]
async fn nobody_else_gets_anything() {
    let s = stage(P);
    let good = path(&s.item, "video/mp4").unwrap();
    let status = |host: Option<&str>, method: Method, path: &str| {
        let mut h = HeaderMap::new();
        if let Some(host) = host {
            h.insert(header::HOST, host.parse().unwrap());
        }
        answer(&s.shelf, HOST, &method, path, &h).status().as_u16()
    };
    assert_eq!(status(Some(HOST), Method::GET, &good), 200);
    assert_eq!(status(Some(HOST), Method::HEAD, &good), 200);
    assert_eq!(status(Some(HOST), Method::POST, &good), 405);
    for host in [
        None,
        Some("localhost:4"),
        Some("127.0.0.1"),
        Some("a.example:4"),
    ] {
        assert_eq!(status(host, Method::GET, &good), 421, "{host:?}");
    }
    let token = &s.item.token;
    assert_eq!(token.len(), 24);
    let other = if token.ends_with('x') { 'y' } else { 'x' };
    for bad in [
        "/".into(),
        "/media/".into(),
        format!("/media/{token}"),
        format!("/media/{token}/"),
        format!("/media/{token}/text/html"),
        format!("/media/{token}/image/svg+xml"),
        format!("/media/{}{other}/video/mp4", &token[..23]),
        "/media/a1/video/mp4".into(),
        "/media//video/mp4".into(),
    ] {
        assert_eq!(status(Some(HOST), Method::GET, &bad), 404, "{bad}");
    }
    // The app talks to another server now.
    s.server.left.store(true, SeqCst);
    assert_eq!(status(Some(HOST), Method::GET, &good), 404);
    let file = s.item.path.clone();
    assert!(file.exists());
    s.shelf.sweep();
    assert!(!file.exists());
}

#[test]
fn only_known_types_are_told() {
    assert_eq!(media_type("video/mp4"), Some("video/mp4"));
    assert_eq!(media_type("Video/WebM; codecs=\"vp9\""), Some("video/webm"));
    for no in ["", "text/html", "video/", "video/mp4x", "image/svg+xml"] {
        assert_eq!(media_type(no), None, "{no}");
    }
}

#[tokio::test]
async fn what_the_player_asks_for_comes_before_the_rest() {
    let s = stage(30 * P);
    let _using = s.item.using();
    s.server.held.send_replace(true);
    s.item.plays(true);
    // Four on their way, waiting for the server: now the player jumps to the end.
    tokio::time::sleep(Duration::from_millis(20)).await;
    let late = {
        let item = s.item.clone();
        let size = item.size;
        tokio::spawn(async move { item.read(25 * PIECE, size).await })
    };
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(!late.is_finished(), "answered before the piece was here");
    s.server.held.send_replace(false);
    let got = late.await.unwrap().unwrap();
    assert!(got[..] == s.server.data[25 * P..26 * P]);
    let asked: Vec<u64> = s.server.asked.lock().iter().map(|o| o / PIECE).collect();
    assert_eq!(asked[..7], [0, 1, 2, 3, 25, 26, 27]);
    assert_eq!(s.server.most.load(SeqCst), IN_FLIGHT);
}

#[tokio::test]
async fn the_rest_stops_when_nobody_uses_it() {
    let s = stage(40 * P);
    let using = s.item.using();
    s.item.plays(true);
    tokio::time::sleep(Duration::from_millis(8)).await;
    drop(using);
    tokio::time::sleep(Duration::from_millis(30)).await;
    let asked = s.server.asked.lock().len();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(s.server.asked.lock().len(), asked);
    assert!(asked < 40, "it went on: {asked}");
}

/// Asks the server for nothing more, once what is on its way is here.
async fn is_quiet(s: &Stage) -> usize {
    tokio::time::sleep(Duration::from_millis(40)).await;
    let asked = s.server.asked.lock().len();
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(s.server.asked.lock().len(), asked, "it goes on");
    asked
}

#[tokio::test]
async fn stop_ends_the_fetching_although_a_player_holds_on() {
    let s = stage(200 * P);
    // A paused player: its connection stays open, and it reads nothing.
    let _player = s.item.using();
    let save = |s: &Stage| {
        let item = s.item.clone();
        tokio::spawn(async move { item.all(|_| {}).await })
    };
    let saving = save(&s);
    tokio::time::sleep(Duration::from_millis(15)).await;
    saving.abort();
    assert!(is_quiet(&s).await < 200);
    // One that plays gets the rest, until it is given back.
    s.item.plays(true);
    let saving = save(&s);
    tokio::time::sleep(Duration::from_millis(10)).await;
    saving.abort();
    let asked = s.server.asked.lock().len();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(s.server.asked.lock().len() > asked);
    s.item.plays(false);
    assert!(is_quiet(&s).await < 200);
}

#[tokio::test]
async fn saving_goes_on_after_the_connection_was_gone() {
    let size = 12 * P + 3;
    let s = stage(size);
    let steps = Arc::new(Mutex::new(Vec::new()));
    let saving = {
        let (item, steps, server) = (s.item.clone(), steps.clone(), s.server.clone());
        tokio::spawn(async move {
            item.all(|p| {
                steps.lock().push(p);
                if p.received >= 4 * PIECE && !p.waiting && steps.lock().iter().all(|p| !p.waiting)
                {
                    server.connected.send_replace(false);
                }
            })
            .await
        })
    };
    let mut waited = 0;
    while !steps.lock().iter().any(|p: &Progress| p.waiting) {
        tokio::time::sleep(Duration::from_millis(5)).await;
        waited += 1;
        assert!(waited < 400, "never said that it waits");
    }
    assert!(!saving.is_finished());
    s.server.connected.send_replace(true);
    saving.await.unwrap().unwrap();
    let steps = steps.lock().clone();
    assert!(steps.windows(2).all(|w| w[0].received <= w[1].received));
    assert_eq!(
        steps.last(),
        Some(&Progress {
            received: size as u64,
            waiting: false
        })
    );
    assert!(std::fs::read(&s.item.path).unwrap() == s.server.data);
    // Only the pieces that were lost on the way were asked for again.
    assert!(s.server.asked.lock().len() <= 13 + IN_FLIGHT);
    // And once more: all here.
    let asked = s.server.asked.lock().len();
    s.item.all(|_| {}).await.unwrap();
    assert_eq!(s.server.asked.lock().len(), asked);
}

#[tokio::test]
async fn a_hiccup_is_tried_again_and_a_no_is_not() {
    let s = stage(P);
    s.server.fail.store(2, SeqCst);
    s.item.all(|_| {}).await.unwrap();
    assert_eq!(s.server.asked.lock().len(), 3);

    let s = stage(P);
    s.server.refuse.store(true, SeqCst);
    assert_eq!(s.item.all(|_| {}).await, Err("no such file".into()));
    assert_eq!(s.server.asked.lock().len(), 1);
    // Tapped again, and the server has it after all.
    s.server.refuse.store(false, SeqCst);
    let again = s
        .shelf
        .item("a1", PIECE, Arc::new(Here(s.server.clone())))
        .unwrap();
    assert!(Arc::ptr_eq(&again, &s.item));
    again.all(|_| {}).await.unwrap();
}

#[tokio::test]
async fn a_file_that_changed_is_not_mixed_up() {
    let s = stage(P + 5);
    let other = Fake::new(P + 9);
    let item = s
        .shelf
        .item("b2", (P + 5) as u64, Arc::new(Here(other)))
        .unwrap();
    assert!(item.all(|_| {}).await.unwrap_err().contains("changed"));
}

#[tokio::test]
async fn the_shelf_keeps_to_its_size_and_never_drops_what_is_in_use() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("media");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("left-over"), b"x").unwrap();
    let shelf = Shelf::new(root.clone(), 10 * PIECE).unwrap().0;
    let files = || std::fs::read_dir(&root).unwrap().count();
    assert_eq!(files(), 0, "what an earlier run left");
    let server = Fake::new(4 * P);
    let add = |id: &str| {
        shelf
            .item(id, 4 * PIECE, Arc::new(Here(server.clone())))
            .unwrap()
    };
    let one = add("one");
    let using = one.using();
    let two = add("two");
    assert_eq!(files(), 2);
    // Room for two: the unused one goes, not the older one that plays.
    let _three = add("three");
    assert!(one.path.exists() && !two.path.exists());
    assert_eq!(files(), 2);
    drop(using);
    add("three");
    add("four");
    assert!(!one.path.exists());
    assert!(!shelf.fits(11 * PIECE));
    // Untouched for a day: gone, however much room there is.
    shelf.make_room(&mut shelf.items.lock(), 0, Instant::now() + KEEP);
    assert_eq!(files(), 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let five = add("five");
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&root), mode(&five.path)), (0o700, 0o600));
    }
}

#[tokio::test]
async fn it_answers_on_its_own_port() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let s = stage(P);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let path = path(&s.item, "video/webm").unwrap();
    tokio::spawn(serve(Arc::new(s.shelf), listener));
    for (method, want) in [("GET", &s.server.data[5..9]), ("HEAD", &[][..])] {
        let mut c = tokio::net::TcpStream::connect(at).await.unwrap();
        c.write_all(
            format!("{method} {path} HTTP/1.1\r\nHost: {at}\r\nRange: bytes=5-8\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
        let mut out = Vec::new();
        c.read_to_end(&mut out).await.unwrap();
        let split = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let head = String::from_utf8_lossy(&out[..split]).to_lowercase();
        assert!(head.starts_with("http/1.1 206"), "{head}");
        assert!(head.contains("content-length: 4\r\n"), "{head}");
        assert!(head.contains("content-type: video/webm\r\n"), "{head}");
        assert_eq!(&out[split..], want);
    }
}

#[tokio::test]
async fn many_short_breaks_do_not_end_a_save() {
    let s = stage(P);
    s.server.shaky.store(true, SeqCst);
    s.server.fail.store(TRIES as usize + 2, SeqCst);
    tokio::time::timeout(Duration::from_secs(20), s.item.all(|_| {}))
        .await
        .unwrap()
        .unwrap();
    // The same connection failing as often is the server's doing.
    let s = stage(P);
    s.server.fail.store(TRIES as usize + 2, SeqCst);
    assert_eq!(s.item.all(|_| {}).await, Err("connection lost".into()));
}

#[tokio::test]
async fn a_cleared_cache_only_means_fetching_again() {
    let s = stage(2 * P);
    s.item.all(|_| {}).await.unwrap();
    let again = |s: &Stage| {
        let server = Arc::new(Here(s.server.clone()));
        s.shelf.item("a1", 2 * PIECE, server).unwrap()
    };
    assert!(Arc::ptr_eq(&again(&s), &s.item));
    // Its folder and all.
    std::fs::remove_dir_all(&s.shelf.dir).unwrap();
    assert!(!s.item.is_here());
    let new = again(&s);
    new.all(|_| {}).await.unwrap();
    assert!(new.is_here());
    assert!(std::fs::read(&new.path).unwrap() == s.server.data);
}

#[cfg(unix)]
#[tokio::test]
async fn a_full_disk_gets_its_room_back() {
    let s = stage(3 * P);
    let note = note("a1", 3 * PIECE);
    s.item.keep(&note).unwrap();
    let real = std::fs::File::options().write(true).open(&s.item.path);
    real.unwrap().set_len(2 * PIECE).unwrap();
    // Every write to this one fails.
    *s.item.file.lock() = std::fs::File::open(&s.item.path).unwrap();
    let e = s.item.all(|_| {}).await.unwrap_err();
    assert!(e.starts_with("couldn't keep it on this device"), "{e}");
    assert_eq!(std::fs::read_dir(&s.shelf.dir).unwrap().count(), 0);
    let gone = path(&s.item, "video/mp4").unwrap();
    let mut h = HeaderMap::new();
    h.insert(header::HOST, HOST.parse().unwrap());
    let r = answer(&s.shelf, HOST, &Method::GET, &gone, &h);
    assert_eq!(r.status(), 404);
    // With room again it works.
    let server = Arc::new(Here(s.server.clone()));
    let new = s.shelf.item("a1", 3 * PIECE, server).unwrap();
    new.all(|_| {}).await.unwrap();
}

#[tokio::test]
async fn a_saved_file_only_stays_if_there_is_room_and_it_is_not_private() {
    let dir = tempfile::tempdir().unwrap();
    let shelf = Shelf::new(dir.path().join("media"), 4 * PIECE).unwrap().0;
    let add = |id: &str, pieces: u64| {
        let server = Arc::new(Here(Fake::new(pieces as usize * P)));
        shelf.item(id, pieces * PIECE, server).unwrap()
    };
    let small = add("small", 2);
    shelf.let_go("small", true, false);
    assert!(small.is_here(), "the player and the next save have it");
    shelf.let_go("small", false, true);
    assert!(!small.is_here(), "a private chat's");
    let big = add("big", 5);
    shelf.let_go("big", false, false);
    assert!(big.is_here(), "the next try goes on with it");
    let using = big.using();
    shelf.let_go("big", true, false);
    assert!(big.is_here(), "still in use");
    drop(using);
    shelf.let_go("big", true, false);
    assert!(!big.is_here() && shelf.get("big").is_none());
}

fn note(id: &str, size: u64) -> Note {
    Note {
        server: "home:key".into(),
        id: id.into(),
        name: "clip.mp4".into(),
        mime: "video/mp4".into(),
        size,
    }
}

#[tokio::test]
async fn an_unfinished_save_goes_on_after_a_restart() {
    let size = 12 * P + 3;
    let s = stage(size);
    // One piece came for the player, before anybody saved.
    s.item.read(11 * PIECE, size as u64).await.unwrap();
    is_quiet(&s).await;
    let note = note("a1", size as u64);
    s.item.keep(&note).unwrap();
    let saving = {
        let (item, server) = (s.item.clone(), s.server.clone());
        tokio::spawn(async move {
            item.all(|p| {
                if p.received > 6 * PIECE {
                    server.held.send_replace(true);
                }
            })
            .await
        })
    };
    is_quiet(&s).await;
    // The app is ended: no goodbye.
    saving.abort();
    let had = s.item.state.lock().received;
    assert!(had > 6 * PIECE && had < size as u64);
    let dir = s.shelf.dir.clone();
    let start = || Shelf::new(dir.clone(), 64 << 20).unwrap();
    std::fs::write(dir.join("other"), b"x").unwrap();
    std::fs::write(dir.join("broken.save"), b"{").unwrap();
    // A piece that didn't reach the disk whole.
    let mut f = std::fs::File::options()
        .write(true)
        .open(&s.item.path)
        .unwrap();
    f.write_all(b"torn").unwrap();

    let (shelf, mut left) = start();
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        2,
        "only its two files stay"
    );
    let left = left.pop().unwrap();
    assert_eq!(left.note, note);
    let server = Fake::new(size);
    let item = shelf
        .take_up(&left, Arc::new(Here(server.clone())))
        .unwrap();
    let mut first = None;
    item.all(|p| first = first.or(Some(p.received)))
        .await
        .unwrap();
    assert_eq!(first, Some(had - PIECE), "it begins with what it had");
    assert!(std::fs::read(&item.path).unwrap() == server.data);
    let asked = server.asked.lock().clone();
    assert!(asked.contains(&0), "the torn piece came again");
    assert_eq!(asked.len() as u64, (size as u64 - had).div_ceil(PIECE) + 1);

    // Saved: the next start finds nothing to go on with, and an empty folder.
    item.settled();
    assert!(start().1.is_empty());
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn what_can_not_be_removed_is_in_nobodys_way() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("media");
    let stuck = root.join("stuck");
    std::fs::create_dir_all(&stuck).unwrap();
    std::fs::write(stuck.join("x"), b"x").unwrap();
    let mode = |m| std::fs::set_permissions(&stuck, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o500);
    let (shelf, _) = Shelf::new(root, 10 * PIECE).unwrap();
    let server = Arc::new(Here(Fake::new(P)));
    shelf.item("one", PIECE, server).unwrap();
    mode(0o700);
}
