//! The pieces of videos and recordings, kept while they are watched or saved, and the
//! loopback address a player reads them from. Knows nothing of the app around it: where
//! pieces come from is a [`Server`].

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, Response, StatusCode, header};
use base64::Engine as _;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tessera_proto::FileChunk;
use tokio::sync::{Semaphore, watch};

/// One request's worth, and how many are on their way at once.
pub const PIECE: u64 = 512 << 10;
const IN_FLIGHT: usize = 4;
/// Pieces asked for ahead of where a player reads.
const AHEAD: usize = 2;
/// A connected server that doesn't answer is asked this often.
const TRIES: u32 = 5;
/// What nobody used for this long goes.
const KEEP: Duration = Duration::from_secs(24 * 3600);

/// Why a piece didn't come.
pub enum Trouble {
    /// The server says no: asking again changes nothing.
    No(String),
    /// Lost on the way.
    Lost(String),
}

/// The server a file is on.
pub trait Server: Send + Sync + 'static {
    fn read(&self, id: &str, offset: u64) -> BoxFuture<'static, Result<FileChunk, Trouble>>;
    /// The connection there is right now: another number for each new one.
    fn link(&self) -> Option<(u64, u64)>;
    /// Waits for the connection to come back; `false` when the app has left this server.
    fn back(self: Arc<Self>) -> BoxFuture<'static, bool>;
    /// The app still talks to this server.
    fn current(&self) -> bool;
}

#[derive(Clone, Copy, PartialEq)]
enum Piece {
    Missing,
    Asked,
    Here,
}

struct State {
    pieces: Vec<Piece>,
    /// What tells a piece from a damaged one after a restart ([`sum`]).
    sums: Vec<u64>,
    received: u64,
    flying: usize,
    /// What players ask for, first come first.
    wanted: VecDeque<usize>,
    /// Who saves it, and whether it plays: those want the rest too.
    savers: usize,
    plays: bool,
    users: usize,
    used: Instant,
    waiting: bool,
    failed: Option<String>,
    /// Its place on this device is lost (a full disk): it is of no more use.
    lost: bool,
}

/// One file on the shelf.
pub struct Item {
    id: String,
    token: String,
    pub size: u64,
    pub path: PathBuf,
    file: Mutex<std::fs::File>,
    /// While it is being saved: which pieces are here, for after a restart ([`Note`]).
    journal: Mutex<Option<std::fs::File>>,
    state: Mutex<State>,
    /// Rings when anything in `state` changed.
    bell: watch::Sender<()>,
    server: Arc<dyn Server>,
    lines: Arc<Semaphore>,
}

/// How far a file is.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Progress {
    pub received: u64,
    pub waiting: bool,
}

/// What an unfinished save needs to go on after the app ended. It lies beside the pieces, and
/// under it a line for each piece that is here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Note {
    /// Whose file it is.
    pub server: String,
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
}

/// A save that an earlier run of the app didn't finish.
pub struct Left {
    pub note: Note,
    token: String,
    /// The pieces it had, with their sums.
    had: Vec<(usize, u64)>,
}

/// Not against people, only to find a piece that didn't reach the disk whole.
fn sum(bytes: &[u8]) -> u64 {
    use std::hash::Hasher;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    h.write(bytes);
    h.finish()
}

/// Somebody uses it: it stays on the shelf.
pub struct Using(Arc<Item>);

impl Drop for Using {
    fn drop(&mut self) {
        let mut s = self.0.state.lock();
        s.users -= 1;
        s.used = Instant::now();
    }
}

/// Somebody saves it: all of it comes.
struct Saving(Arc<Item>);

impl Drop for Saving {
    fn drop(&mut self) {
        self.0.state.lock().savers -= 1;
    }
}

impl Item {
    pub fn using(self: &Arc<Self>) -> Using {
        let mut s = self.state.lock();
        s.users += 1;
        s.used = Instant::now();
        drop(s);
        Using(self.clone())
    }

    /// It plays: get the rest too, while the player is there. `false`: it need not any more.
    pub fn plays(self: &Arc<Self>, now: bool) {
        self.state.lock().plays = now;
        self.go_on();
    }

    fn saving(self: &Arc<Self>) -> Saving {
        self.state.lock().savers += 1;
        self.go_on();
        Saving(self.clone())
    }

    pub fn in_use(&self) -> bool {
        self.state.lock().users > 0
    }

    /// Whether its bytes are still on this device: the system, or a person, may clear the app's cache.
    pub fn is_here(&self) -> bool {
        !self.state.lock().lost && self.path.is_file()
    }

    /// Remember that it is being saved, so that it goes on after a restart.
    pub fn keep(&self, note: &Note) -> std::io::Result<()> {
        let mut journal = self.journal.lock();
        let mut text = serde_json::to_string(note)? + "\n";
        {
            let s = self.state.lock();
            for (n, _) in s
                .pieces
                .iter()
                .enumerate()
                .filter(|(_, p)| **p == Piece::Here)
            {
                text += &format!("{n} {:016x}\n", s.sums[n]);
            }
        }
        let mut f = private(&self.path.with_extension(SAVE))?;
        f.write_all(text.as_bytes())?;
        *journal = Some(f);
        Ok(())
    }

    /// Saved, or not wanted any more: nothing goes on by itself.
    pub fn settled(&self) {
        *self.journal.lock() = None;
        let _ = std::fs::remove_file(self.path.with_extension(SAVE));
    }

    /// No room for it here: give back what it took.
    fn lose(&self) {
        self.state.lock().lost = true;
        let _ = self.file.lock().set_len(0);
        let _ = std::fs::remove_file(&self.path);
        self.settled();
    }

    fn length(&self, n: usize) -> u64 {
        PIECE.min(self.size - n as u64 * PIECE)
    }

    /// The next piece to ask for, marked as asked.
    fn next(&self) -> Option<usize> {
        let mut s = self.state.lock();
        if s.flying >= IN_FLIGHT || s.failed.is_some() {
            return None;
        }
        let n = loop {
            match s.wanted.pop_front() {
                Some(n) if s.pieces[n] == Piece::Missing => break Some(n),
                Some(_) => {}
                None if s.savers > 0 || (s.plays && s.users > 0) => {
                    break s.pieces.iter().position(|p| *p == Piece::Missing);
                }
                None => break None,
            }
        }?;
        s.pieces[n] = Piece::Asked;
        s.flying += 1;
        Some(n)
    }

    fn go_on(self: &Arc<Self>) {
        while let Some(n) = self.next() {
            let item = self.clone();
            tokio::spawn(async move {
                let got = item.fetch(n).await;
                {
                    let mut s = item.state.lock();
                    s.flying -= 1;
                    match got {
                        Ok(sum) => {
                            s.pieces[n] = Piece::Here;
                            s.sums[n] = sum;
                            s.received += item.length(n);
                            s.waiting = false;
                        }
                        Err(e) => {
                            s.pieces[n] = Piece::Missing;
                            s.failed = Some(e);
                        }
                    }
                }
                item.bell.send_replace(());
                item.go_on();
            });
        }
    }

    /// Bring piece `n` here, however often the connection goes away meanwhile. Returns its sum.
    async fn fetch(self: &Arc<Self>, n: usize) -> Result<u64, String> {
        let offset = n as u64 * PIECE;
        let mut tries = 0;
        let chunk = loop {
            let link;
            let asked = {
                let _line = self.lines.acquire().await.map_err(|e| e.to_string())?;
                link = self.server.link();
                self.server.read(&self.id, offset).await
            };
            match asked {
                Ok(c) => break c,
                Err(Trouble::No(e)) => return Err(e),
                Err(Trouble::Lost(e)) => {
                    if !self.server.current() {
                        return Err("not connected to this server any more".into());
                    }
                    let now = self.server.link();
                    if now.is_some() {
                        // Only what fails while the connection holds is the server's doing.
                        tries = if now == link { tries + 1 } else { 0 };
                        if tries >= TRIES {
                            return Err(e);
                        }
                        tokio::time::sleep(Duration::from_millis(400) * tries.max(1)).await;
                        continue;
                    }
                    self.state.lock().waiting = true;
                    self.bell.send_replace(());
                    if !self.server.clone().back().await {
                        return Err("not connected to this server any more".into());
                    }
                    tries = 0;
                }
            }
        };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(chunk.data)
            .map_err(|e| e.to_string())?;
        if chunk.size != self.size || chunk.offset != offset || bytes.len() as u64 != self.length(n)
        {
            return Err("the file changed on the server".into());
        }
        let item = self.clone();
        tokio::task::spawn_blocking(move || {
            let kept = {
                let mut f = item.file.lock();
                f.seek(SeekFrom::Start(offset))
                    .and_then(|_| f.write_all(&bytes))
            };
            if let Err(e) = kept {
                item.lose();
                return Err(format!("couldn't keep it on this device: {e}"));
            }
            let sum = sum(&bytes);
            if let Some(j) = item.journal.lock().as_mut() {
                // Without its line it is only fetched again.
                let _ = j.write_all(format!("{n} {sum:016x}\n").as_bytes());
            }
            Ok(sum)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// The bytes from `from` to the end of its piece, or to `to` (not included).
    async fn read(self: &Arc<Self>, from: u64, to: u64) -> Result<Bytes, String> {
        let n = (from / PIECE) as usize;
        let mut bell = self.bell.subscribe();
        {
            let mut s = self.state.lock();
            let last = s.pieces.len().min(n + 1 + AHEAD);
            for k in (n..last).rev() {
                if s.pieces[k] == Piece::Missing {
                    s.wanted.retain(|w| *w != k);
                    s.wanted.push_front(k);
                }
            }
        }
        self.go_on();
        loop {
            {
                let s = self.state.lock();
                if s.pieces[n] == Piece::Here {
                    break;
                }
                if let Some(e) = &s.failed {
                    return Err(e.clone());
                }
            }
            bell.changed().await.map_err(|e| e.to_string())?;
        }
        let end = to.min((n as u64 + 1) * PIECE);
        let item = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut out = vec![0; (end - from) as usize];
            let mut f = item.file.lock();
            f.seek(SeekFrom::Start(from))?;
            f.read_exact(&mut out)?;
            Ok::<_, std::io::Error>(Bytes::from(out))
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
    }

    /// Returns when all of it is here. Tells `progress` every step.
    pub async fn all(self: &Arc<Self>, mut progress: impl FnMut(Progress)) -> Result<(), String> {
        let _using = self.using();
        let mut bell = self.bell.subscribe();
        let _saving = self.saving();
        let mut told = None;
        loop {
            let (now, failed) = {
                let s = self.state.lock();
                let now = Progress {
                    received: s.received,
                    waiting: s.waiting,
                };
                (now, s.failed.clone())
            };
            if told != Some(now) {
                told = Some(now);
                progress(now);
            }
            if now.received == self.size {
                return Ok(());
            }
            if let Some(e) = failed {
                return Err(e);
            }
            bell.changed().await.map_err(|e| e.to_string())?;
        }
    }
}

/// The files kept on this device, for as long as the app talks to their server.
pub struct Shelf {
    dir: PathBuf,
    most: u64,
    items: Mutex<HashMap<String, Arc<Item>>>,
    lines: Arc<Semaphore>,
}

/// The ending of a [`Note`]'s file.
const SAVE: &str = "save";

/// A file only this user can read.
fn private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut open = std::fs::OpenOptions::new();
    open.read(true).write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    open.open(path)
}

impl Shelf {
    /// `dir` is this shelf's alone. What an earlier run left there goes, except for the saves it
    /// didn't finish: those come back, to be taken up with [`Shelf::take_up`].
    pub fn new(dir: PathBuf, most: u64) -> std::io::Result<(Self, Vec<Left>)> {
        let shelf = Self {
            dir,
            most,
            items: Mutex::default(),
            lines: Arc::new(Semaphore::new(IN_FLIGHT)),
        };
        shelf.folder()?;
        let mut left = Vec::new();
        let files: Vec<PathBuf> = std::fs::read_dir(&shelf.dir)?
            .flatten()
            .map(|e| e.path())
            .collect();
        for f in files
            .iter()
            .filter(|f| f.extension().is_some_and(|e| e == SAVE))
        {
            left.extend(unfinished(f));
        }
        let kept = |f: &Path| {
            let name = f.file_stem().and_then(|n| n.to_str());
            left.iter().any(|l| Some(l.token.as_str()) == name)
        };
        // One that can't go now (a virus scanner reads it) is in nobody's way, and goes next time.
        for f in files.iter().filter(|f| !kept(f)) {
            let _ = std::fs::remove_file(f).or_else(|_| std::fs::remove_dir_all(f));
        }
        Ok((shelf, left))
    }

    /// Its folder, for this user only. Made again when the cache was cleared meanwhile.
    fn folder(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    /// File `id`, with what is already here of it.
    pub fn item(&self, id: &str, size: u64, server: Arc<dyn Server>) -> Result<Arc<Item>, String> {
        let mut items = self.items.lock();
        if let Some(i) = items
            .get(id)
            .filter(|i| i.size == size && i.server.current() && i.is_here())
        {
            let mut s = i.state.lock();
            // Asked for again: it may work now.
            s.failed = None;
            s.used = Instant::now();
            drop(s);
            return Ok(i.clone());
        }
        Self::drop_item(&mut items, id);
        self.make_room(&mut items, size, Instant::now());
        let token = token();
        let path = self.dir.join(&token);
        let file = self
            .folder()
            .and_then(|()| private(&path))
            .map_err(|e| format!("couldn't keep it on this device: {e}"))?;
        Ok(self.put(&mut items, id, token, size, file, server))
    }

    fn put(
        &self,
        items: &mut HashMap<String, Arc<Item>>,
        id: &str,
        token: String,
        size: u64,
        file: std::fs::File,
        server: Arc<dyn Server>,
    ) -> Arc<Item> {
        let pieces = size.div_ceil(PIECE) as usize;
        let item = Arc::new(Item {
            id: id.into(),
            path: self.dir.join(&token),
            token,
            size,
            file: Mutex::new(file),
            journal: Mutex::default(),
            state: Mutex::new(State {
                pieces: vec![Piece::Missing; pieces],
                sums: vec![0; pieces],
                received: 0,
                flying: 0,
                wanted: VecDeque::new(),
                savers: 0,
                plays: false,
                users: 0,
                used: Instant::now(),
                waiting: false,
                failed: None,
                lost: false,
            }),
            bell: watch::Sender::new(()),
            server,
            lines: self.lines.clone(),
        });
        items.insert(id.into(), item.clone());
        item
    }

    /// A save an earlier run didn't finish, with the pieces it had. Reads them all: they may have
    /// been on their way to the disk when the app ended.
    pub fn take_up(&self, left: &Left, server: Arc<dyn Server>) -> std::io::Result<Arc<Item>> {
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.dir.join(&left.token))?;
        let mut whole = Vec::new();
        for &(n, want) in &left.had {
            let Some(at) = (n as u64)
                .checked_mul(PIECE)
                .filter(|at| *at < left.note.size)
            else {
                continue;
            };
            let mut b = vec![0; PIECE.min(left.note.size - at) as usize];
            file.seek(SeekFrom::Start(at))?;
            if file.read_exact(&mut b).is_ok() && sum(&b) == want {
                whole.push((n, want));
            }
        }
        let mut items = self.items.lock();
        let (id, size) = (&left.note.id, left.note.size);
        let item = self.put(&mut items, id, left.token.clone(), size, file, server);
        let mut s = item.state.lock();
        for (n, sum) in whole {
            if s.pieces[n] == Piece::Missing {
                s.pieces[n] = Piece::Here;
                s.sums[n] = sum;
                s.received += item.length(n);
            }
        }
        drop(s);
        Ok(item)
    }

    /// That save is not wanted any more: its files go.
    pub fn drop_left(&self, left: &Left) {
        let path = self.dir.join(&left.token);
        let _ = std::fs::remove_file(path.with_extension(SAVE));
        let _ = std::fs::remove_file(path);
    }

    /// Whether a file of this size can be watched from here.
    pub fn fits(&self, size: u64) -> bool {
        size <= self.most
    }

    fn drop_item(items: &mut HashMap<String, Arc<Item>>, id: &str) {
        if let Some(i) = items.remove(id) {
            let _ = std::fs::remove_file(&i.path);
            i.settled();
        }
    }

    /// Longest unused first, until `size` more fits. What is in use stays.
    fn make_room(&self, items: &mut HashMap<String, Arc<Item>>, size: u64, now: Instant) {
        let mut idle: Vec<(Instant, String)> = items
            .iter()
            .filter_map(|(id, i)| {
                let s = i.state.lock();
                (s.users == 0).then(|| (s.used, id.clone()))
            })
            .collect();
        idle.sort();
        let mut total: u64 = items.values().map(|i| i.size).sum();
        for (used, id) in idle {
            if total + size <= self.most && now.saturating_duration_since(used) < KEEP {
                break;
            }
            total -= items[&id].size;
            Self::drop_item(items, &id);
        }
    }

    /// File `id`, if it is on the shelf.
    pub fn get(&self, id: &str) -> Option<Arc<Item>> {
        self.items.lock().get(id).cloned()
    }

    /// Forget file `id` and what is here of it.
    pub fn forget(&self, id: &str) {
        Self::drop_item(&mut self.items.lock(), id);
    }

    /// File `id` is `copied` to where it was wanted, or won't be. What is here of it stays for the
    /// player and the next try, but not a `private` chat's, nor one too big to lie here twice.
    pub fn let_go(&self, id: &str, copied: bool, private: bool) {
        if let Some(i) = self.get(id)
            && !i.in_use()
            && (private || (copied && !self.fits(i.size)))
        {
            self.forget(id);
        }
    }

    /// Files of a server the app has left go, and what is too much.
    pub fn sweep(&self) {
        let mut items = self.items.lock();
        let left: Vec<String> = items
            .iter()
            .filter(|(_, i)| !i.server.current())
            .map(|(id, _)| id.clone())
            .collect();
        for id in left {
            Self::drop_item(&mut items, &id);
        }
        self.make_room(&mut items, 0, Instant::now());
    }

    fn by_token(&self, token: &str) -> Option<Arc<Item>> {
        let items = self.items.lock();
        let i = items
            .values()
            .find(|i| same(&i.token, token) && i.server.current())
            .filter(|i| !i.state.lock().lost)?;
        // A player that asks again after an error: it may work now.
        i.state.lock().failed = None;
        Some(i.clone())
    }
}

/// The save noted in `path`, if its pieces are there and it isn't an old story.
fn unfinished(path: &Path) -> Option<Left> {
    let age = std::fs::metadata(path).ok()?.modified().ok()?.elapsed();
    if age.is_ok_and(|a| a > KEEP) || !path.with_extension("").is_file() {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let note: Note = serde_json::from_str(lines.next()?).ok()?;
    let had = lines
        .filter_map(|l| {
            let (n, sum) = l.split_once(' ')?;
            Some((n.parse().ok()?, u64::from_str_radix(sum, 16).ok()?))
        })
        .collect();
    Some(Left {
        note,
        token: path.file_stem()?.to_str()?.to_string(),
        had,
    })
}

fn token() -> String {
    use rand::RngCore;
    let mut b = [0u8; 18];
    rand::rng().fill_bytes(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// Compared in the same time wherever they differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

/// The type a player is told: one of these, never what a file claims beyond them.
pub fn media_type(mime: &str) -> Option<&'static str> {
    const TYPES: [&str; 17] = [
        "video/mp4",
        "video/webm",
        "video/quicktime",
        "video/x-matroska",
        "video/x-m4v",
        "video/ogg",
        "video/3gpp",
        "audio/mpeg",
        "audio/mp4",
        "audio/x-m4a",
        "audio/aac",
        "audio/ogg",
        "audio/opus",
        "audio/wav",
        "audio/x-wav",
        "audio/webm",
        "audio/flac",
    ];
    let mime = mime.split(';').next().unwrap_or("").trim();
    TYPES.into_iter().find(|t| t.eq_ignore_ascii_case(mime))
}

/// The part of a file a `Range` header asks for.
#[derive(Debug, PartialEq)]
pub enum Part {
    /// No range, or none this understands: all of it.
    All,
    /// From, to (not included).
    Some(u64, u64),
    /// Nothing of the file is in there.
    Outside,
}

pub fn part(range: Option<&str>, size: u64) -> Part {
    let Some((from, to)) = range
        .and_then(|r| r.trim().strip_prefix("bytes="))
        .and_then(|r| r.split_once('-'))
    else {
        return Part::All;
    };
    let (from, to) = (from.trim(), to.trim());
    // Digits only: `parse` alone would take "+5". Several ranges end up here too: a player
    // never asks for them, and all of the file is a right answer.
    let number = |s: &str| {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u64>().unwrap_or(u64::MAX))
    };
    match (number(from), number(to)) {
        (Some(a), Some(b)) if a > b => Part::All,
        (Some(a), _) if (to.is_empty() || number(to).is_some()) && a >= size => Part::Outside,
        (Some(a), Some(b)) => Part::Some(a, b.saturating_add(1).min(size)),
        (Some(a), None) if to.is_empty() => Part::Some(a, size),
        (None, Some(0)) if from.is_empty() => Part::Outside,
        (None, Some(_)) if from.is_empty() && size == 0 => Part::Outside,
        (None, Some(n)) if from.is_empty() => Part::Some(size.saturating_sub(n), size),
        _ => Part::All,
    }
}

/// The address space of one loopback port: `/media/<token>/<type>`.
pub fn path(item: &Item, mime: &str) -> Option<String> {
    Some(format!("/media/{}/{}", item.token, media_type(mime)?))
}

fn plain(status: StatusCode) -> Response<Body> {
    let mut r = Response::new(Body::empty());
    *r.status_mut() = status;
    r
}

/// Answer a player. `host` is this server's own address, exactly.
pub fn answer(
    shelf: &Shelf,
    host: &str,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
) -> Response<Body> {
    // Only addressed as this loopback port: a name pointed here from elsewhere gets nothing.
    if headers.get(header::HOST).and_then(|h| h.to_str().ok()) != Some(host) {
        return plain(StatusCode::MISDIRECTED_REQUEST);
    }
    if !matches!(*method, Method::GET | Method::HEAD) {
        return plain(StatusCode::METHOD_NOT_ALLOWED);
    }
    let found = path
        .strip_prefix("/media/")
        .and_then(|p| p.split_once('/'))
        .and_then(|(token, mime)| Some((shelf.by_token(token)?, media_type(mime)?)));
    let Some((item, mime)) = found else {
        return plain(StatusCode::NOT_FOUND);
    };
    let range = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let size = item.size;
    let (status, from, to) = match part(range, size) {
        Part::All => (StatusCode::OK, 0, size),
        Part::Some(a, b) => (StatusCode::PARTIAL_CONTENT, a, b),
        Part::Outside => {
            let mut r = plain(StatusCode::RANGE_NOT_SATISFIABLE);
            if let Ok(v) = format!("bytes */{size}").parse() {
                r.headers_mut().insert(header::CONTENT_RANGE, v);
            }
            return r;
        }
    };
    let mut r = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, to - from)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if status == StatusCode::PARTIAL_CONTENT {
        r = r.header(
            header::CONTENT_RANGE,
            format!("bytes {from}-{}/{size}", to - 1),
        );
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let using = item.using();
        Body::from_stream(futures::stream::try_unfold(
            (from, using),
            move |(at, using)| async move {
                if at >= to {
                    return Ok(None);
                }
                let bytes = using.0.read(at, to).await.map_err(std::io::Error::other)?;
                let next = at + bytes.len() as u64;
                Ok::<_, std::io::Error>(Some((bytes, (next, using))))
            },
        ))
    };
    r.body(body)
        .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR))
}

/// Serve the shelf on `listener` until the app ends.
pub async fn serve(shelf: Arc<Shelf>, listener: tokio::net::TcpListener) {
    let Ok(at) = listener.local_addr() else {
        return;
    };
    let host = at.to_string();
    let router = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let r = answer(&shelf, &host, req.method(), req.uri().path(), req.headers());
        async move { r }
    });
    let _ = axum::serve(listener, router).await;
}

#[cfg(test)]
#[path = "shelf_tests.rs"]
mod tests;
