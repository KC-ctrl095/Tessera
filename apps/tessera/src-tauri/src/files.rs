//! Files from a chat (shared by an agent, downloaded in a web view, or an
//! upload) saved on this device: into Downloads, or where the user picks
//! ("Save as…" on Linux).
//!
//! The file comes over the app's own (end-to-end encrypted) connection in
//! pieces (`media.rs`): what a player already got is not fetched again, and a
//! lost connection is waited for. A save belongs to the app, not to the page
//! that asked for it: it goes on while the page is away or built anew, and
//! after a restart. Only files saved here can be opened from the app afterwards.
//!
//! A file can also be opened straight away with this computer's app for it
//! (`file_open_with`: a copy in the app's cache, no save dialog), and a text
//! file shown in a window of its own (`file_window`). Only known documents
//! and media open as they are; programs never do, and anything else opens as
//! text (see [`opens_as`]): a file in a chat may come from a model or a web
//! page.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;

use crate::AppState;

/// What was saved where, so only those can be opened.
#[derive(Default)]
pub(crate) struct Saved(Mutex<HashSet<String>>);

/// The saves of this run by file: on their way, or how they ended.
#[derive(Default)]
pub(crate) struct Running(Mutex<HashMap<String, Arc<Save>>>);

/// One file being saved.
struct Save {
    id: String,
    name: String,
    mime: String,
    size: u64,
    private: bool,
    stop: tokio::sync::Notify,
    at: Mutex<At>,
    end: watch::Sender<Option<Result<Downloaded, String>>>,
}

/// How far a save is.
#[derive(Clone, Copy)]
struct At {
    received: u64,
    waiting: bool,
    since: Instant,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Downloaded {
    pub name: String,
    /// Where it was saved (a computer) or its `content://` address (Android).
    pub location: String,
    /// Shown to the user: "Downloads", or the folder.
    pub place: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    id: String,
    received: u64,
    size: u64,
    /// The connection is gone; it goes on when it is back.
    waiting: bool,
}

/// How a file's ID looks.
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric())
}

pub(crate) fn client(state: &AppState) -> Result<tessera_client::Client, String> {
    state
        .conn
        .lock()
        .as_ref()
        .map(|(_, c)| c.clone())
        .ok_or_else(|| "Not connected to a server.".to_string())
}

/// A name that is safe as the last part of a path here.
fn safe_name(name: &str) -> String {
    let n: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && !tessera_proto::hidden::unseen(*c))
        .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(120)
        .collect();
    let n = n.trim().trim_start_matches('.').to_string();
    if n.is_empty() { "download".into() } else { n }
}

/// A save as the page is told of it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveNow {
    id: String,
    name: String,
    mime: String,
    size: u64,
    received: u64,
    waiting: bool,
    saved: Option<Downloaded>,
    error: Option<String>,
}

/// Android closes the connection of an app in the background after a while. Not
/// while a save gets on: this long after its last step it counts as waiting.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const MOVING: Duration = Duration::from_secs(30);

impl Save {
    fn new(id: &str, name: &str, mime: &str, size: u64, private: bool) -> Arc<Self> {
        Arc::new(Self {
            id: id.into(),
            name: safe_name(name),
            mime: mime.into(),
            size,
            private,
            stop: tokio::sync::Notify::new(),
            at: Mutex::new(At {
                received: 0,
                waiting: false,
                since: Instant::now(),
            }),
            end: watch::Sender::new(None),
        })
    }

    fn running(&self) -> bool {
        self.end.borrow().is_none()
    }

    /// Runs it to its end. Stop ends `fetch`; the `copy` into its place then is done or fails, but
    /// is never left to run on its own.
    async fn run<T, F>(
        &self,
        fetch: impl Future<Output = Result<T, String>>,
        copy: impl FnOnce(T) -> F,
    ) -> bool
    where
        F: Future<Output = Result<Downloaded, String>>,
    {
        let fetched = tokio::select! {
            r = fetch => r,
            () = self.stop.notified() => Err("cancelled".into()),
        };
        let end = match fetched {
            Ok(f) => copy(f).await,
            Err(e) => Err(e),
        };
        let saved = end.is_ok();
        self.end.send_replace(Some(end));
        saved
    }

    async fn ended(&self) -> Result<Downloaded, String> {
        let mut end = self.end.subscribe();
        let end = end.wait_for(Option::is_some).await;
        end.map_err(|e| e.to_string())?
            .clone()
            .unwrap_or_else(|| Err("cancelled".into()))
    }

    fn told(&self) -> SaveNow {
        let at = *self.at.lock();
        let end = self.end.borrow().clone();
        let (saved, error) = match end {
            None => (None, None),
            Some(Ok(d)) => (Some(d), None),
            Some(Err(e)) => (None, Some(e)),
        };
        SaveNow {
            id: self.id.clone(),
            name: self.name.clone(),
            mime: self.mime.clone(),
            size: self.size,
            received: at.received,
            waiting: at.waiting,
            saved,
            error,
        }
    }
}

impl Running {
    /// The save of this file that is on its way, or `new` (then `true`).
    fn begin(&self, new: Arc<Save>) -> (Arc<Save>, bool) {
        let mut all = self.0.lock();
        if let Some(s) = all.get(&new.id).filter(|s| s.running()) {
            return (s.clone(), false);
        }
        all.insert(new.id.clone(), new.clone());
        (new, true)
    }

    /// A save is on its way.
    fn any(&self) -> bool {
        self.0.lock().values().any(|s| s.running())
    }

    /// A save got a step further lately.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn moving(&self) -> bool {
        self.0.lock().values().any(|s| {
            let at = *s.at.lock();
            s.running() && !at.waiting && at.since.elapsed() < MOVING
        })
    }

    fn list(&self) -> Vec<SaveNow> {
        let all = self.0.lock();
        all.values()
            .map(|s| s.told())
            .filter(|s| s.error.as_deref() != Some("cancelled"))
            .collect()
    }
}

/// Download shared file `id` (of `size` bytes) and save it on this device, in
/// Downloads or (`ask`, on Linux) where the user picks. What an earlier try or
/// the player got is not fetched again. A `private` chat's file leaves no copy.
/// One that is already on its way is joined.
#[allow(clippy::too_many_arguments)] // the page's names, one by one
#[tauri::command]
pub(crate) async fn file_download(
    app: AppHandle,
    running: State<'_, Running>,
    id: String,
    name: String,
    mime: String,
    size: u64,
    ask: Option<bool>,
    private: Option<bool>,
) -> Result<Downloaded, String> {
    if !valid_id(&id) {
        return Err("not a file of this server".into());
    }
    let new = Save::new(&id, &name, &mime, size, private.unwrap_or(false));
    let (save, new) = running.begin(new);
    if new {
        let (save, ask) = (save.clone(), ask.unwrap_or(false));
        tauri::async_runtime::spawn(async move {
            download(&app, &save, ask).await;
        });
    }
    save.ended().await
}

/// Go on with a save that an earlier run of the app didn't finish; `item`: what it had.
pub(crate) fn go_on(app: &AppHandle, note: crate::media::Note, item: Arc<crate::media::Item>) {
    let new = Save::new(&note.id, &note.name, &note.mime, note.size, false);
    let (save, new) = app.state::<Running>().begin(new);
    if new {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // What it had stays while its save looks for it.
            let using = item.using();
            let saved = download(&app, &save, false).await;
            drop(using);
            crate::media::let_go(&app, &save.id, saved, false);
        });
    }
}

/// The saves of this run, for a page that was built after they began.
#[tauri::command]
pub(crate) async fn file_saves(app: AppHandle) -> Result<Vec<SaveNow>, String> {
    crate::media::start(&app).await;
    Ok(app.state::<Running>().list())
}

/// Stop downloading file `id`; what is here of it stays for the next try.
/// One that is already being put into its place is finished.
#[tauri::command]
pub(crate) fn file_download_stop(running: State<'_, Running>, id: String) {
    if let Some(s) = running.0.lock().get(&id) {
        s.stop.notify_one();
    }
}

/// A save counts as work: a phone that is put away goes on with it, as it does with an agent's.
fn tell(app: &AppHandle) {
    let some = app.state::<Running>().any();
    app.state::<crate::notify::Notifier>().saving(some);
}

/// Whether it was saved.
async fn download(app: &AppHandle, save: &Save, ask: bool) -> bool {
    tell(app);
    let fetch = async {
        let target = Target::pick(app, &save.name, ask).await?;
        // Where the user was asked, or in a private chat, nothing is noted for later.
        let keep = !ask && !save.private;
        Ok((target, whole(app, save, keep).await?))
    };
    let copy = |(target, item): (Target, Arc<crate::media::Item>)| async move {
        let _using = item.using();
        target
            .save(app, &item.path, save.name.clone(), &save.mime)
            .await
    };
    let saved = save.run(fetch, copy).await;
    tell(app);
    crate::media::settled(app, &save.id);
    crate::media::let_go(app, &save.id, saved, save.private);
    saved
}

/// All of the file, on this device.
async fn whole(
    app: &AppHandle,
    save: &Save,
    keep: bool,
) -> Result<Arc<crate::media::Item>, String> {
    let note = crate::media::note(app, &save.id, &save.name, &save.mime, save.size);
    // Twice: the cache may be cleared while it comes.
    for _ in 0..2 {
        let item = crate::media::item(app, &save.id, Some(save.size)).await?;
        if let Some(note) = note.as_ref().filter(|_| keep) {
            // Without it only a restart would end the save.
            let _ = item.keep(note);
        }
        item.all(|p| {
            *save.at.lock() = At {
                received: p.received,
                waiting: p.waiting,
                since: Instant::now(),
            };
            let _ = app.emit(
                "tessera://download",
                Progress {
                    id: save.id.clone(),
                    received: p.received,
                    size: save.size,
                    waiting: p.waiting,
                },
            );
        })
        .await?;
        if item.is_here() {
            return Ok(item);
        }
    }
    Err("this device keeps clearing the app's cache".into())
}

/// Where a file goes on this device.
struct Target {
    /// What the user picked.
    #[cfg(desktop)]
    picked: Option<PathBuf>,
}

impl Target {
    /// `ask`: the user picks the place, where this computer has a dialog for it.
    async fn pick(app: &AppHandle, name: &str, ask: bool) -> Result<Self, String> {
        let _ = (app, name, ask);
        #[cfg(target_os = "linux")]
        if ask {
            let picked = pick_target(app, name).await.ok_or("cancelled")?;
            return Ok(Self {
                picked: Some(picked),
            });
        }
        Ok(Self {
            #[cfg(desktop)]
            picked: None,
        })
    }

    /// A copy of `from` there.
    #[cfg(mobile)]
    async fn save(
        self,
        app: &AppHandle,
        from: &Path,
        name: String,
        mime: &str,
    ) -> Result<Downloaded, String> {
        use tessera_background::BackgroundExt;
        // The app's screen may be gone while the save went on: Android needs it for this.
        while !crate::notify::reachable(app) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let saved = app
            .background()
            .save_download(&from.display().to_string(), &name, mime)
            .await?;
        app.state::<Saved>().0.lock().insert(saved.uri.clone());
        Ok(Downloaded {
            name: saved.name,
            location: saved.uri,
            place: "Downloads".into(),
        })
    }

    #[cfg(desktop)]
    async fn save(
        self,
        app: &AppHandle,
        from: &Path,
        name: String,
        _mime: &str,
    ) -> Result<Downloaded, String> {
        let from = from.to_path_buf();
        let to = match self.picked {
            Some(to) => {
                let to2 = to.clone();
                blocking(move || put(&from, &to2).map(|()| to)).await
            }
            None => {
                let dir = downloads_folder(app).ok_or("there is no Downloads folder here")?;
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let name = name.clone();
                blocking(move || put_beside(&from, &dir, &name)).await
            }
        }
        .map_err(|e| format!("couldn't save {name}: {e}"))?;
        let location = to.display().to_string();
        app.state::<Saved>().0.lock().insert(location.clone());
        let last = |p: Option<&std::ffi::OsStr>| p.map(|n| n.to_string_lossy().into_owned());
        Ok(Downloaded {
            name: last(to.file_name()).unwrap_or(name),
            // "Downloads", not the whole path.
            place: last(to.parent().and_then(Path::file_name)).unwrap_or_default(),
            location,
        })
    }
}

/// File work, off the threads that answer the page.
#[cfg(desktop)]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> std::io::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)))
}

/// A complete copy of `from` in `dir` under a name of its own, to be renamed.
#[cfg(desktop)]
fn part(from: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let part = dir.join(format!(".tessera-{:016x}.part", rand::random::<u64>()));
    let mut out = std::fs::File::create_new(&part)?;
    let copied = std::fs::File::open(from)
        .and_then(|mut from| std::io::copy(&mut from, &mut out))
        .and_then(|_| out.sync_all());
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    mark_from_web(&part);
    Ok(part)
}

/// What Windows is told of a file that came from a chat (its name moves with the file).
#[cfg(windows)]
use tessera_core::util::mark_from_web;
#[cfg(all(desktop, not(windows)))]
fn mark_from_web(_: &Path) {}

#[cfg(all(desktop, not(windows)))]
use std::fs::rename as put_in_place;
#[cfg(windows)]
use tessera_core::platform::put_in_place;

/// Copy `from` to `to`, which is there only when it is complete. It takes the place of one the
/// user chose to replace.
#[cfg(desktop)]
fn put(from: &Path, to: &Path) -> std::io::Result<()> {
    let part = part(from, to.parent().unwrap_or(Path::new(".")))?;
    put_in_place(&part, to).inspect_err(|_| {
        let _ = std::fs::remove_file(&part);
    })
}

/// Copy `from` into `dir` as `name`, or `name (1)`… where that is taken: whatever others put
/// there meanwhile is never replaced. Returns where it is.
#[cfg(desktop)]
fn put_beside(from: &Path, dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    let part = part(from, dir)?;
    let placed = loop {
        let to = unique(dir, name);
        // Making the name ours first: a rename alone would replace what is there.
        match std::fs::File::create_new(&to) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => break Err(e),
            Ok(_) => {
                break put_in_place(&part, &to)
                    .inspect_err(|_| {
                        let _ = std::fs::remove_file(&to);
                    })
                    .map(|()| to);
            }
        }
    };
    placed.inspect_err(|_| {
        let _ = std::fs::remove_file(&part);
    })
}

/// The most the page may hand over to save in one go (a note as Markdown).
const SAVE_MAX: usize = 32 << 20;

/// Save something the page made or already has (base64 `data`) on this device,
/// like a download.
#[tauri::command]
pub(crate) async fn file_save(
    app: AppHandle,
    name: String,
    mime: String,
    data: String,
    ask: Option<bool>,
) -> Result<Downloaded, String> {
    if data.len() > SAVE_MAX / 3 * 4 + 4 {
        return Err("that is too big to save from here".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    let name = safe_name(&name);
    let target = Target::pick(&app, &name, ask.unwrap_or(false)).await?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("downloads");
    let tmp = dir.join(format!("save-{:016x}", rand::random::<u64>()));
    crate::private_file::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    let saved = target.save(&app, &tmp, name, &mime).await;
    let _ = std::fs::remove_file(&tmp);
    saved
}

/// Open a file saved here (`reveal`: show it in its folder instead).
#[tauri::command]
pub(crate) async fn file_open(
    app: AppHandle,
    location: String,
    mime: Option<String>,
    reveal: Option<bool>,
) -> Result<(), String> {
    if !app.state::<Saved>().0.lock().contains(&location) {
        return Err("Only files saved from Tessera can be opened here.".into());
    }
    let _ = (&mime, &reveal);
    #[cfg(mobile)]
    {
        use tessera_background::BackgroundExt;
        app.background()
            .open_download(&location, mime.as_deref().unwrap_or("*/*"))
            .await
    }
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        // Showing it in its folder is always fine.
        if reveal.unwrap_or(false) {
            return app
                .opener()
                .reveal_item_in_dir(&location)
                .map_err(|e| e.to_string());
        }
        // Opening it: as [`opens_as`] says (a phone's app chooser goes by the
        // file's type and runs nothing; Android has no such rule to apply).
        let path = match opens_as(&location) {
            Opens::Never => return Err(NEVER_OPENED.into()),
            Opens::Shown => location,
            Opens::AsText => text_copy(&app, &location)?,
        };
        app.opener()
            .open_path(&path, None::<&str>)
            .map_err(|e| e.to_string())
    }
}

/// A copy of a saved file named `….txt` in the app's cache, so it opens as
/// text (its own name could make the system run it).
#[cfg(desktop)]
fn text_copy(app: &AppHandle, from: &str) -> Result<String, String> {
    let meta = std::fs::metadata(from).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("That isn't a file.".into());
    }
    if meta.len() > VIEW_MAX as u64 {
        return Err(
            "Tessera opens this kind of file only as text, and it is too big for that. Use Show in folder."
                .into(),
        );
    }
    let name = Path::new(from)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let dir = open_root(app)?.join(format!("t{:016x}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let to = dir.join(format!("{}.txt", safe_name(&name)));
    std::fs::copy(from, &to).map_err(|e| e.to_string())?;
    Ok(to.display().to_string())
}

/// Where copies opened with this computer's apps go (`open/` in the app's
/// cache), emptied of copies older than a day.
#[cfg(desktop)]
fn open_root(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("open");
    prune(&root);
    Ok(root)
}

/// What opening a file with this device's app would do.
#[cfg_attr(mobile, allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Opens {
    /// A known document or media file: its app shows it.
    Shown,
    /// Anything else (code, scripts, web pages, unknown kinds): opened as
    /// text, with `.txt` added, so the system can't run it.
    AsText,
    /// A program or installer: never opened from Tessera.
    Never,
}

/// Said when a program is not opened.
#[cfg_attr(mobile, allow(dead_code))]
const NEVER_OPENED: &str = "Tessera doesn't open programs or installers. Download it and open it yourself if you trust it.";

/// Programs, installers and shortcuts that systems run when they are opened.
#[cfg_attr(mobile, allow(dead_code))]
#[rustfmt::skip]
const PROGRAMS: &[&str] = &[
    "exe", "msi", "msix", "msixbundle", "appx", "appxbundle", "msp", "com", "scr", "pif", "cpl",
    "dll", "sys", "drv", "ocx", "lnk", "url", "website", "appref-ms", "application", "gadget",
    "hta", "reg", "inf", "scf", "msc", "diagcab", "settingcontent-ms", "library-ms", "jar",
    "jnlp", "app", "pkg", "mpkg", "dmg", "deb", "rpm", "apk", "aab", "xapk", "appimage", "snap",
    "flatpak", "flatpakref", "flatpakrepo", "run", "bin", "elf", "out", "desktop", "workflow",
    "action", "scpt", "xpi", "crx", "pyc", "pyo", "class",
];

/// Documents and media that open as they are (their apps show them, they
/// don't run anything). Everything else opens as text: an allow-list, since a
/// list of what's dangerous always misses something (help files, add-ins,
/// disk images that mount, documents with macros, web pages and pictures
/// with scripts in the default browser…).
#[cfg_attr(mobile, allow(dead_code))]
#[rustfmt::skip]
const SHOWN: &[&str] = &[
    "txt", "md", "log", "csv", "tsv", "json", "yaml", "yml", "toml", "ini", "conf", "xml", "pdf",
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "heic", "mp3", "wav", "ogg", "flac", "m4a",
    "mp4", "webm", "mkv", "mov", "docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "epub",
];

/// What opening `name` would do, by the last extension of its own name
/// (none: as text).
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn opens_as(name: &str) -> Opens {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    // Windows drops dots and spaces at the end of a name: "x.exe." is x.exe.
    let base = base.trim_end_matches(['.', ' ']);
    let Some((_, ext)) = base.rsplit_once('.') else {
        return Opens::AsText;
    };
    let ext = ext.to_ascii_lowercase();
    if PROGRAMS.contains(&ext.as_str()) {
        Opens::Never
    } else if SHOWN.contains(&ext.as_str()) {
        Opens::Shown
    } else {
        Opens::AsText
    }
}

/// The most the page may hand over for a window or to open (an attached
/// file's text), and the biggest saved file opened as text.
#[cfg_attr(mobile, allow(dead_code))]
const VIEW_MAX: usize = 16 << 20;

/// Open a file from a chat with this computer's app for it, without asking
/// where to save it: shared file `id` (fetched over the app's connection), or
/// `data` the page already has (base64: an attached file's text). The copy
/// goes into the app's cache (`open/`, emptied of copies older than a day)
/// and is opened from there. Only known documents and media keep their name;
/// anything else gets `.txt` added so it opens as text; programs are refused
/// (see [`opens_as`]).
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn file_open_with(
    app: AppHandle,
    id: Option<String>,
    name: String,
    size: Option<u64>,
    data: Option<String>,
    private: Option<bool>,
) -> Result<Downloaded, String> {
    use tauri_plugin_opener::OpenerExt;
    let mut name = safe_name(&name);
    match opens_as(&name) {
        Opens::Never => return Err(NEVER_OPENED.into()),
        Opens::AsText => name.push_str(".txt"),
        Opens::Shown => {}
    }
    let root = open_root(&app)?;
    let to = match (id.as_deref(), data) {
        (Some(id), _) => {
            if !valid_id(id) {
                return Err("not a file of this server".into());
            }
            let dir = root.join(id);
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let to = dir.join(&name);
            // A shared file never changes: a copy from before is the same file.
            if !to.is_file() {
                let item = crate::media::item(&app, id, size).await?;
                let all = item.all(|_| {}).await;
                let using = item.using();
                let copied = match all {
                    Ok(()) => {
                        let (from, to) = (item.path.clone(), to.clone());
                        blocking(move || put(&from, &to))
                            .await
                            .map_err(|e| e.to_string())
                    }
                    Err(e) => Err(e),
                };
                drop(using);
                crate::media::let_go(&app, id, copied.is_ok(), private.unwrap_or(false));
                copied?;
            }
            to
        }
        (None, Some(data)) => {
            if data.len() > VIEW_MAX / 3 * 4 + 4 {
                return Err("that is too big to open from here".into());
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data.as_bytes())
                .map_err(|e| e.to_string())?;
            let dir = root.join(format!("t{:016x}", rand::random::<u64>()));
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let to = dir.join(&name);
            tokio::fs::write(&to, &bytes)
                .await
                .map_err(|e| e.to_string())?;
            mark_from_web(&to);
            to
        }
        (None, None) => return Err("nothing to open".into()),
    };
    let location = to.display().to_string();
    app.state::<Saved>().0.lock().insert(location.clone());
    app.opener()
        .open_path(&location, None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(Downloaded {
        name,
        location,
        place: String::new(),
    })
}

/// Copies opened more than a day ago go (their apps have long read them).
#[cfg(desktop)]
fn prune(root: &Path) {
    let Ok(list) = std::fs::read_dir(root) else {
        return;
    };
    let day = std::time::Duration::from_secs(24 * 3600);
    for e in list.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > day);
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Text files shown in windows of their own, by window label (`file-…`),
/// while the window is open.
#[derive(Default)]
pub(crate) struct Views(Mutex<std::collections::HashMap<String, View>>);

/// What a file window shows.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct View {
    pub name: String,
    pub mime: String,
    pub text: String,
}

/// Show a text file in a window of its own (the app's own page, which asks
/// for it with [`file_window_take`]). Nothing is written to disk. Answers
/// `true` (an app without this command answers nothing).
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn file_window(
    app: AppHandle,
    views: State<'_, Views>,
    name: String,
    mime: Option<String>,
    text: String,
) -> Result<bool, String> {
    if text.len() > VIEW_MAX {
        return Err("that is too big for a window; download it instead".into());
    }
    let label = format!("file-{:016x}", rand::random::<u64>());
    let title: String = name.chars().filter(|c| !c.is_control()).take(120).collect();
    views.0.lock().insert(
        label.clone(),
        View {
            name,
            mime: mime.unwrap_or_default(),
            text,
        },
    );
    let built =
        tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
            .title(format!("{title} — Tessera"))
            .inner_size(900.0, 720.0)
            .min_inner_size(360.0, 300.0)
            .prevent_overflow_with_margin(tauri::PhysicalSize::<u32>::from(
                crate::self_update::LEFT_FREE,
            ))
            .background_color(tauri::window::Color(11, 11, 12, 255))
            .disable_drag_drop_handler()
            .visible(!cfg!(windows))
            .build();
    match built {
        #[cfg(windows)]
        Ok(window) => {
            let _ = into_the_room(&window);
            let _ = window.show();
        }
        #[cfg(target_os = "linux")]
        Ok(window) => {
            let file = window.clone();
            let _ =
                window.run_on_main_thread(move || crate::linux_window::draw_without_notes(&file));
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        Ok(_) => {}
        Err(e) => {
            views.0.lock().remove(&label);
            return Err(e.to_string());
        }
    }
    Ok(true)
}

/// Windows opens each window a little further down than the last, also so far
/// that its end is under the taskbar. Before it is seen, it goes back up.
#[cfg(windows)]
fn into_the_room(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let room = monitor.work_area();
    let (at, size) = (window.outer_position()?, window.outer_size()?);
    window.set_position(tauri::PhysicalPosition::new(
        back(at.x, size.width, room.position.x, room.size.width),
        back(at.y, size.height, room.position.y, room.size.height),
    ))
}

/// Where something of `size` that stands at `at` has to go to end within
/// `room`, which begins at `start`.
#[cfg(all(desktop, any(windows, test)))]
fn back(at: i32, size: u32, start: i32, room: u32) -> i32 {
    at.min(start + room as i32 - size as i32).max(start)
}

/// The file this window shows (none for other windows).
#[tauri::command]
pub(crate) fn file_window_take(
    window: tauri::WebviewWindow,
    views: State<'_, Views>,
) -> Option<View> {
    views.0.lock().get(window.label()).cloned()
}

/// A file window closed: its text goes.
pub(crate) fn window_closed(app: &AppHandle, label: &str) {
    if let Some(v) = app.try_state::<Views>() {
        v.0.lock().remove(label);
    }
}

/// The main window closed: its file windows go with it (else the app would
/// stay open with only them).
#[cfg(desktop)]
pub(crate) fn close_windows(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label.starts_with("file-") {
            let _ = w.destroy();
        }
    }
}

/// `name` in `dir`, or `name (1)`… if taken.
#[cfg_attr(mobile, allow(dead_code))]
fn unique(dir: &Path, name: &str) -> PathBuf {
    let mut p = dir.join(name);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    let mut n = 1;
    // A link to nothing takes the name, too.
    while p.symlink_metadata().is_ok() {
        p = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    p
}

/// Linux: the system's save dialog (the desktop portal where there is one).
#[cfg(target_os = "linux")]
async fn pick_target(app: &AppHandle, name: &str) -> Option<PathBuf> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let window = app.get_webview_window("main")?;
    let folder = downloads_folder(app);
    let name = name.to_string();
    app.run_on_main_thread(move || {
        use gtk::prelude::*;
        let parent = window.gtk_window().ok();
        let dialog = gtk::FileChooserNative::new(
            Some("Save file"),
            parent.as_ref(),
            gtk::FileChooserAction::Save,
            Some("Save"),
            Some("Cancel"),
        );
        dialog.set_do_overwrite_confirmation(true);
        if let Some(f) = folder.filter(|f| f.is_dir()) {
            let _ = dialog.set_current_folder(f);
        }
        dialog.set_current_name(&name);
        let path = (dialog.run() == gtk::ResponseType::Accept)
            .then(|| dialog.filename())
            .flatten();
        dialog.destroy();
        let _ = tx.send(path);
    })
    .ok()?;
    rx.await.ok().flatten()
}

/// The user's Downloads folder (`~/Downloads` where the desktop doesn't
/// name one), or their home.
#[cfg(desktop)]
fn downloads_folder(app: &AppHandle) -> Option<PathBuf> {
    app.path().download_dir().ok().or_else(|| {
        let home = app.path().home_dir().ok()?;
        let d = home.join("Downloads");
        Some(if d.is_dir() { d } else { home })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_inside_the_folder() {
        assert_eq!(safe_name("../../.bashrc"), "bashrc");
        assert_eq!(safe_name("a/b\\c:d?.txt"), "cd.txt");
        assert_eq!(safe_name(" "), "download");
        assert_eq!(safe_name("photo_\u{202e}gpj.exe"), "photo_gpj.exe");
        assert_eq!(safe_name("report (final).pdf"), "report (final).pdf");
    }

    #[test]
    fn a_window_goes_back_into_the_room_there_is() {
        // 728 high above the taskbar: where it would end below, it goes up.
        assert_eq!(back(26, 690, 0, 728), 26);
        assert_eq!(back(78, 690, 0, 728), 38);
        // Never out at the top, and a second screen begins elsewhere.
        assert_eq!(back(78, 900, 40, 728), 40);
        assert_eq!(back(-1700, 900, -1920, 1920), -1700);
        assert_eq!(back(-500, 900, -1920, 1920), -900);
    }

    #[test]
    fn only_known_documents_open_as_they_are() {
        // Programs and installers: never.
        for n in [
            "setup.exe",
            "Install.MSI",
            "run.AppImage",
            "a.desktop",
            "x.lnk",
            "b.jar",
            "c.apk",
            "report.pdf.exe",
            "setup.exe.",
            "setup.exe. ",
            "setup.exe . .",
        ] {
            assert_eq!(opens_as(n), Opens::Never, "{n:?}");
        }
        // Known documents and media: as they are (any case, after Windows' trailing dots and spaces).
        for n in [
            "notes.txt",
            "report.pdf",
            "data.csv",
            "photo.JPG",
            "page.md",
            "/tmp/x/y.log",
            "C:\\Users\\me\\Downloads\\deck.pptx",
            "clip.mkv",
            "song.flac",
            "report.pdf.",
            "report.pdf ",
            "IMG_0001.HEIC",
            "book.epub",
        ] {
            assert_eq!(opens_as(n), Opens::Shown, "{n:?}");
        }
        // Everything else as text: scripts, code, web pages, pictures that can hold scripts, help
        // files, add-ins, remote desktop and sandbox files, disk images that mount when opened,
        // web queries, search connectors, documents with macros, archives, no extension at all.
        for n in [
            "fix.bat",
            "deploy.sh",
            "tool.ps1",
            "main.py",
            "app.js",
            "a.vbs",
            "lib.rs",
            "index.html",
            "page.htm",
            "logo.svg",
            "manual.chm",
            "addin.xll",
            "work.rdp",
            "disk.iso",
            "disk.img",
            "disk.vhd",
            "disk.vhdx",
            "box.wsb",
            "query.iqy",
            "sheet.slk",
            "find.search-ms",
            "find.searchConnector-ms",
            "budget.docm",
            "budget.xlsm",
            "budget.pptm",
            "archive.tar.gz",
            "archive.zip",
            "README",
            ".bashrc",
            "Makefile",
            "unknown.xyz",
            "report.pdf.html",
        ] {
            assert_eq!(opens_as(n), Opens::AsText, "{n:?}");
        }
        // The extension that counts is the last one, of the file's own name.
        assert_eq!(opens_as("archive.exe/readme.txt"), Opens::Shown);
        assert_eq!(opens_as("docs.pdf\\run"), Opens::AsText);
        assert_eq!(opens_as("readme.txt.exe"), Opens::Never);
    }

    #[cfg(desktop)]
    #[test]
    fn a_saved_file_is_there_only_when_it_is_complete() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("clip.mp4"));
        std::fs::write(&from, b"all of it").unwrap();
        put(&from, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"all of it");
        // It says where it came from, under its own name, however it was put there.
        #[cfg(windows)]
        for saved in [
            to.clone(),
            put_beside(&from, dir.path(), "clip.mp4").unwrap(),
        ] {
            let mark = format!("{}:Zone.Identifier", saved.display());
            assert!(std::fs::read_to_string(mark).unwrap().contains("ZoneId=3"));
            if saved != to {
                std::fs::remove_file(saved).unwrap();
            }
        }
        assert!(put_beside(&dir.path().join("none"), dir.path(), "b.mp4").is_err());
        let missing = put(&dir.path().join("none"), &dir.path().join("b.mp4"));
        assert!(missing.is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[cfg(desktop)]
    #[test]
    fn files_of_one_name_saved_at_once_are_all_there() {
        let dir = tempfile::tempdir().unwrap();
        let to = dir.path().join("Downloads");
        std::fs::create_dir(&to).unwrap();
        std::fs::write(to.join("output.mp4"), b"was here").unwrap();
        let bytes = |n: u8| vec![n; 3_000_000 + usize::from(n) * 100_000];
        for n in 0..8 {
            std::fs::write(dir.path().join(n.to_string()), bytes(n)).unwrap();
        }
        let gate = std::sync::Barrier::new(8);
        let places: Vec<PathBuf> = std::thread::scope(|s| {
            let saves: Vec<_> = (0..8u8)
                .map(|n| {
                    let (from, to, gate) = (dir.path().join(n.to_string()), &to, &gate);
                    s.spawn(move || {
                        gate.wait();
                        put_beside(&from, to, "output.mp4").unwrap()
                    })
                })
                .collect();
            saves.into_iter().map(|s| s.join().unwrap()).collect()
        });
        for (n, p) in (0..8).zip(&places) {
            assert!(std::fs::read(p).unwrap() == bytes(n), "{}", p.display());
        }
        assert_eq!(std::fs::read(to.join("output.mp4")).unwrap(), b"was here");
        assert_eq!(std::fs::read_dir(&to).unwrap().count(), 9);
        assert!(places.contains(&to.join("output (8).mp4")));
    }

    fn saved_at(place: &str) -> Downloaded {
        Downloaded {
            name: "clip.mp4".into(),
            location: place.into(),
            place: "Downloads".into(),
        }
    }

    #[tokio::test]
    async fn stop_counts_until_the_file_is_put_into_its_place() {
        // While it comes: stopped, and nothing is put anywhere.
        let save = Save::new("a1", "clip.mp4", "video/mp4", 9, false);
        let s = save.clone();
        let run = tokio::spawn(async move {
            s.run(std::future::pending::<Result<(), String>>(), |()| async {
                unreachable!()
            })
            .await
        });
        tokio::task::yield_now().await;
        save.stop.notify_one();
        assert!(!run.await.unwrap());
        assert_eq!(save.ended().await.unwrap_err(), "cancelled");

        // Too late: it is being copied, so it is saved, and says so.
        let save = Save::new("a1", "clip.mp4", "video/mp4", 9, false);
        let (go, copied) = tokio::sync::oneshot::channel::<()>();
        let s = save.clone();
        let run = tokio::spawn(async move {
            s.run(std::future::ready(Ok(())), |()| async {
                copied.await.unwrap();
                Ok(saved_at("/d/clip.mp4"))
            })
            .await
        });
        tokio::task::yield_now().await;
        save.stop.notify_one();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(save.running());
        go.send(()).unwrap();
        assert!(run.await.unwrap());
        assert_eq!(save.ended().await.unwrap().location, "/d/clip.mp4");
    }

    #[tokio::test]
    async fn a_new_page_joins_the_save_that_is_on_its_way() {
        let running = Running::default();
        let new = || Save::new("a1", "clip.mp4", "video/mp4", 9, false);
        let (first, began) = running.begin(new());
        assert!(began && running.moving());
        let (second, began) = running.begin(new());
        assert!(!began && Arc::ptr_eq(&first, &second));
        first.at.lock().received = 4;
        let now = &running.list()[0];
        assert_eq!((now.received, now.saved.is_none()), (4, true));
        // Without a connection it is not what keeps the app connected.
        first.at.lock().waiting = true;
        assert!(!running.moving());
        first
            .run(std::future::ready(Ok(())), |()| async {
                Ok(saved_at("/d"))
            })
            .await;
        // A page that comes later still learns where it is.
        assert_eq!(second.ended().await.unwrap().location, "/d");
        assert_eq!(running.list()[0].saved.as_ref().unwrap().location, "/d");
        assert!(running.begin(new()).1, "saved once more, when asked again");
    }

    #[test]
    fn taken_names_get_a_number() {
        let dir = std::env::temp_dir().join(format!("tessera-files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), b"").unwrap();
        std::fs::write(dir.join("a (1).txt"), b"").unwrap();
        assert_eq!(unique(&dir, "a.txt"), dir.join("a (2).txt"));
        assert_eq!(unique(&dir, "b"), dir.join("b"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
