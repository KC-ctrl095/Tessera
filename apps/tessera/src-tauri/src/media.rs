//! Videos and recordings of a chat, played while they arrive: the page asks for an address
//! on this device's loopback, and the player there gets the file's pieces as they come over
//! the app's encrypted connection. Saving takes the same pieces (`files.rs`), so nothing is
//! fetched twice.
//!
//! Nothing listens before the first video. An address holds a random token, is good for one
//! file, and ends when the app leaves that server; a connection that is closed for a while (a
//! phone in the pocket) only makes it wait. The pieces are in a folder only this user can read,
//! emptied at every start but for a save that wasn't finished. A private chat's videos are never
//! played from here: the page keeps those in its own memory.

use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt as _;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use tauri::{AppHandle, Manager, State};
use tessera_client::{Client, ConnState};
use tessera_proto::{ErrorCode, FileChunk, Request};
use tokio::sync::OnceCell;

use crate::AppState;

mod shelf;
pub(crate) use shelf::{Item, Note};
use shelf::{Left, PIECE, Server, Shelf, Trouble};

/// What the kept files may take together.
const MOST: u64 = if cfg!(mobile) { 512 << 20 } else { 1 << 30 };
/// How often a closed connection is looked for.
const LOOK: Duration = Duration::from_secs(1);

/// The shelf, and the port its server listens on.
#[derive(Default)]
pub(crate) struct Media {
    shelf: OnceCell<Arc<Shelf>>,
    port: OnceCell<u16>,
    /// Saves an earlier run didn't finish, until they are taken up.
    left: Mutex<Vec<Left>>,
}

/// The saved server a file is on, however often the app connects to it anew.
#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Whose {
    id: String,
    key: String,
}

/// How things are with that server.
enum Now {
    /// The app has another one, or none.
    Left,
    /// Its connection is closed for now (a phone closes it in the background).
    Away,
    Here(Client),
}

impl Whose {
    /// The server the app is set to.
    fn active(state: &AppState) -> Option<Self> {
        let config = state.config.lock();
        let id = config.active.as_ref()?;
        let s = config.servers.iter().find(|s| s.id == *id)?;
        Some(Self {
            id: s.id.clone(),
            key: s.server_key.clone(),
        })
    }

    fn now(&self, state: &AppState) -> Now {
        // One paired before servers had keys gets its key later.
        if Self::active(state)
            .is_none_or(|s| s.id != self.id || !(self.key.is_empty() || s.key == self.key))
        {
            return Now::Left;
        }
        match state.conn.lock().as_ref() {
            Some((id, c)) if *id == self.id => Now::Here(c.clone()),
            _ => Now::Away,
        }
    }

    /// How a [`Note`] names it.
    fn name(&self) -> String {
        format!("{}:{}", self.id, self.key)
    }
}

/// A file's server, looked up in the app each time.
struct Paired {
    now: Box<dyn Fn() -> Now + Send + Sync>,
}

impl Paired {
    fn new(app: &AppHandle, whose: Whose) -> Arc<Self> {
        let app = app.clone();
        Arc::new(Self {
            now: Box::new(move || {
                app.try_state::<AppState>()
                    .map_or(Now::Left, |state| whose.now(&state))
            }),
        })
    }
}

impl Server for Paired {
    fn read(&self, id: &str, offset: u64) -> BoxFuture<'static, Result<FileChunk, Trouble>> {
        let now = (self.now)();
        let id = id.to_string();
        async move {
            let Now::Here(client) = now else {
                return Err(Trouble::Lost("not connected".into()));
            };
            let req = Request::ReadSharedFile {
                id,
                offset,
                len: PIECE as u32,
            };
            let v = client.call(req).await.map_err(|e| match e.code {
                ErrorCode::NotFound | ErrorCode::BadRequest | ErrorCode::Unauthorized => {
                    Trouble::No(e.message)
                }
                _ => Trouble::Lost(e.message),
            })?;
            serde_json::from_value(v).map_err(|e| Trouble::No(e.to_string()))
        }
        .boxed()
    }

    fn link(&self) -> Option<(u64, u64)> {
        match (self.now)() {
            Now::Here(c) => c.connected_epoch().map(|n| (c.instance_id(), n)),
            _ => None,
        }
    }

    fn back(self: Arc<Self>) -> BoxFuture<'static, bool> {
        async move {
            loop {
                match (self.now)() {
                    Now::Left => return false,
                    Now::Away => tokio::time::sleep(LOOK).await,
                    // In turns, so that a server the app has left is noticed.
                    Now::Here(c) => {
                        let connected = c.wait_connected(Duration::from_secs(5)).await.is_ok();
                        if connected && c.connected_epoch().is_some() {
                            return true;
                        }
                        if c.status().state != ConnState::Connected {
                            continue;
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }
            }
        }
        .boxed()
    }

    fn current(&self) -> bool {
        !matches!((self.now)(), Now::Left)
    }
}

async fn shelf(app: &AppHandle) -> Result<Arc<Shelf>, String> {
    let media = app.state::<Media>();
    media
        .shelf
        .get_or_try_init(|| async {
            let mut dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
            // A profile of its own keeps its files there, too.
            #[cfg(desktop)]
            if let Some(own) = std::env::var_os("TESSERA_APP_DATA") {
                dir = std::path::Path::new(&own).join("cache");
            }
            dir.push("media");
            let (shelf, left) = Shelf::new(dir, MOST)
                .map_err(|e| format!("couldn't keep files on this device: {e}"))?;
            *media.left.lock() = left;
            Ok(Arc::new(shelf))
        })
        .await
        .cloned()
}

/// With the app: what an earlier run left on this device goes, and the saves it didn't finish go on.
pub(crate) async fn start(app: &AppHandle) {
    let Ok(shelf) = shelf(app).await else {
        return;
    };
    let left = std::mem::take(&mut *app.state::<Media>().left.lock());
    for l in left {
        let whose = Whose::active(&app.state::<AppState>()).filter(|w| w.name() == l.note.server);
        let item = match whose {
            Some(w) if shelf.get(&l.note.id).is_none() => {
                let (shelf, server) = (shelf.clone(), Paired::new(app, w));
                let note = l.note.clone();
                tokio::task::spawn_blocking(move || {
                    let item = shelf.take_up(&l, server);
                    if item.is_err() {
                        shelf.drop_left(&l);
                    }
                    item.ok()
                })
                .await
                .ok()
                .flatten()
                .map(|i| (i, note))
            }
            _ => {
                shelf.drop_left(&l);
                None
            }
        };
        if let Some((item, note)) = item {
            crate::files::go_on(app, note, item);
        }
    }
}

/// File `id` of the server the app is set to, with what is already here of it.
/// Without its `size` the server is asked.
pub(crate) async fn item(
    app: &AppHandle,
    id: &str,
    size: Option<u64>,
) -> Result<Arc<Item>, String> {
    let shelf = shelf(app).await?;
    let state = app.state::<AppState>();
    let size = match size {
        Some(size) => size,
        None => {
            let req = Request::ReadSharedFile {
                id: id.into(),
                offset: 0,
                len: 1,
            };
            let c: FileChunk = crate::files::client(&state)?
                .call_as(req)
                .await
                .map_err(|e| e.message)?;
            c.size
        }
    };
    let whose = Whose::active(&state).ok_or("Not connected to a server.")?;
    let item = shelf.item(id, size, Paired::new(app, whose))?;
    let _using = item.using();
    shelf.sweep();
    Ok(item)
}

/// The note for saving file `id`, should the app end before it is done.
pub(crate) fn note(app: &AppHandle, id: &str, name: &str, mime: &str, size: u64) -> Option<Note> {
    Some(Note {
        server: Whose::active(&app.state::<AppState>())?.name(),
        id: id.into(),
        name: name.into(),
        mime: mime.into(),
        size,
    })
}

/// A save of file `id` came to its end: nothing of it goes on after a restart.
pub(crate) fn settled(app: &AppHandle, id: &str) {
    if let Some(i) = app.state::<Media>().shelf.get().and_then(|s| s.get(id)) {
        i.settled();
    }
}

/// File `id` is `copied` to where it was wanted, or won't be.
pub(crate) fn let_go(app: &AppHandle, id: &str, copied: bool, private: bool) {
    if let Some(s) = app.state::<Media>().shelf.get() {
        s.let_go(id, copied, private);
    }
}

/// The app connects, or has left a server: files of one it has left go.
pub(crate) fn sweep(app: &AppHandle) {
    if let Some(s) = app.state::<Media>().shelf.get() {
        s.sweep();
    }
}

/// NVIDIA's own driver divides by zero when WebKitGTK draws a video with more than 8 bits a
/// colour or stored as RGB, and the app's whole page ends with it.
#[cfg(target_os = "linux")]
fn ends_the_page(deep: bool) -> bool {
    deep && std::path::Path::new("/proc/driver/nvidia/version").exists()
}
#[cfg(not(target_os = "linux"))]
fn ends_the_page(_deep: bool) -> bool {
    false
}

/// Where the page's player finds file `id`. `whole`: it plays, so get the rest as well.
/// [`media_rest`] takes that back.
/// `deep`: its colours are more than 8 bits each.
#[tauri::command]
pub(crate) async fn media_open(
    app: AppHandle,
    media: State<'_, Media>,
    id: String,
    mime: String,
    size: u64,
    whole: Option<bool>,
    deep: Option<bool>,
) -> Result<String, String> {
    if !crate::files::valid_id(&id) {
        return Err("not a file of this server".into());
    }
    if shelf::media_type(&mime).is_none() {
        return Err("not a video or a recording".into());
    }
    if ends_the_page(deep.unwrap_or(false)) {
        return Err("this computer's graphics driver can't show it".into());
    }
    let shelf = shelf(&app).await?;
    if !shelf.fits(size) {
        return Err("too big to watch here".into());
    }
    let item = item(&app, &id, Some(size)).await?;
    if whole.unwrap_or(false) {
        item.plays(true);
    }
    let port = media
        .port
        .get_or_try_init(|| async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| e.to_string())?;
            let port = listener.local_addr().map_err(|e| e.to_string())?.port();
            tauri::async_runtime::spawn(shelf::serve(shelf.clone(), listener));
            Ok::<_, String>(port)
        })
        .await?;
    let path = shelf::path(&item, &mime).ok_or("not a video or a recording")?;
    Ok(format!("http://127.0.0.1:{port}{path}"))
}

/// Nobody watches file `id` any more: the rest of it need not come.
#[tauri::command]
pub(crate) fn media_rest(media: State<'_, Media>, id: String) {
    if let Some(i) = media.shelf.get().and_then(|s| s.get(&id)) {
        i.plays(false);
    }
}

#[cfg(test)]
#[path = "media/paired_tests.rs"]
mod tests;
