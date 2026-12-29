//! Settings → Updates, this app's own part: it takes a published version by
//! itself. The page hands on what the server read (`latest.json` and its
//! signature); here nothing of that is believed. The signature is proven
//! with the key built into this app, only a later version than this one is
//! taken, and only this platform's own build, straight from where releases
//! are published and proven by its hash (crates/release).
//!
//! What then happens is each system's own: Linux replaces the program and
//! starts it again ([`linux`]), Windows runs the setup ([`windows`]), Android
//! hands the package to the system ([`android`]).
//!
//! Only the app's own page reaches the two commands (see `machine.rs`).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Webview};
use tessera_release::{File, Problem, Release, Source, newer};

use crate::start_job::{OneJob, Waited, wait};

#[cfg(any(target_os = "android", test))]
#[path = "self_update/android.rs"]
mod android;
#[cfg(target_os = "linux")]
#[path = "self_update/linux.rs"]
pub mod linux;
#[cfg(any(windows, test))]
#[path = "self_update/windows.rs"]
mod windows;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const EVENT: &str = "tessera://app-update";

/// How this app takes a new version.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)] // Each system has its own.
enum Way {
    /// It replaces its own program and starts again (Linux).
    Itself,
    /// The setup does it, for the app and the server beside it (Windows).
    Setup,
    /// The system installs it, and may ask (Android).
    System,
    /// Not from here; `why` says it.
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)] // Android closes the app by itself.
enum Stage {
    Downloading,
    Installing,
    Restarting,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
struct Progress {
    stage: Stage,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<u8>,
}

#[derive(Debug, Serialize)]
pub(crate) struct State {
    version: &'static str,
    /// As releases name it (`linux-x86_64-desktop`).
    platform: String,
    way: Way,
    /// The server this app uses runs on this computer and comes along.
    brings_server: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    why: Option<String>,
    /// An update that is under way, for a page that was loaded anew.
    #[serde(skip_serializing_if = "Option::is_none")]
    running: Option<Progress>,
    /// Why the update before this start of the app didn't stay.
    #[serde(skip_serializing_if = "Option::is_none")]
    failed: Option<String>,
}

/// What one start of the app leaves for the next about an update.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Note {
    from: String,
    to: String,
    /// The new version was tried and didn't open (Linux).
    didnt_open: bool,
    /// How the window stood, for the one that takes its place.
    #[cfg(desktop)]
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<Stood>,
    /// Android may end the app while the person allows it to install: the
    /// release to go on with, until then (unix seconds).
    #[serde(skip_serializing_if = "Option::is_none")]
    go_on: Option<GoOn>,
}

/// The main window's place on the screen, as the app's settings count it.
#[cfg(desktop)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Stood {
    at: Option<(f64, f64)>,
    size: (f64, f64),
    maximized: bool,
    fullscreen: bool,
}

#[cfg(desktop)]
impl Stood {
    fn now(app: &AppHandle) -> Option<Self> {
        let w = app.get_webview_window("main")?;
        let scale = w.scale_factor().ok()?;
        let size = w.inner_size().ok()?.to_logical::<f64>(scale);
        Some(Self {
            // Wayland tells no program where its window is.
            at: w
                .outer_position()
                .ok()
                .map(|p| p.to_logical::<f64>(scale))
                .map(|p| (p.x, p.y)),
            size: (size.width, size.height),
            maximized: w.is_maximized().unwrap_or(false),
            fullscreen: w.is_fullscreen().unwrap_or(false),
        })
    }

    fn again(&self, main: &mut tauri::utils::config::WindowConfig) {
        main.maximized = self.maximized;
        main.fullscreen = self.fullscreen;
        // Of a window that fills the screen only that is known.
        if !self.maximized && !self.fullscreen {
            (main.width, main.height) = self.size;
            (main.x, main.y) = self.at.unzip();
            // Somebody made it so: also across two screens.
            main.prevent_overflow = None;
            main.center = false;
        }
    }
}

/// What a new window leaves free of the room above the taskbar, in physical
/// pixels: a title bar can be higher than Tauri counts it.
#[cfg(desktop)]
pub(crate) const LEFT_FREE: (u32, u32) = (16, 32);

/// Before the window is made: it is never larger than there is room for, or
/// on many a laptop the message box would be under the taskbar. Windows would
/// also open each window a little further down than the last, so there it
/// opens in the middle. After an update it opens the way it stood, not at its
/// first size and then with a jump.
#[cfg(desktop)]
pub(crate) fn configure(context: &mut tauri::Context<tauri::Wry>) {
    use tauri::utils::config::{PreventOverflowConfig, PreventOverflowMargin};
    let windows = &mut context.config_mut().app.windows;
    let Some(main) = windows.iter_mut().find(|w| w.label == "main") else {
        return;
    };
    let (width, height) = LEFT_FREE;
    main.prevent_overflow = Some(PreventOverflowConfig::Margin(PreventOverflowMargin {
        width,
        height,
    }));
    main.center = cfg!(windows);
    let stood = crate::own_folder()
        .and_then(|dir| Note::read(&dir))
        .and_then(|note| note.window);
    if let Some(stood) = stood {
        stood.again(main);
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct GoOn {
    manifest: String,
    signature: String,
    until: u64,
}

impl Note {
    fn new(to: &str) -> Self {
        Self {
            from: VERSION.into(),
            to: to.into(),
            ..Self::default()
        }
    }

    #[cfg(desktop)]
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    fn with_window(self, app: &AppHandle) -> Self {
        Self {
            window: Stood::now(app),
            ..self
        }
    }

    /// What an app of `version` that finds this note has to say.
    fn failed(&self, version: &str) -> Option<String> {
        if self.to == version || self.go_on.is_some() {
            None
        } else if self.didnt_open {
            Some(format!(
                "Tessera {} didn't open on this computer, so {version} is back.",
                self.to
            ))
        } else {
            Some(format!(
                "The update to Tessera {} didn't finish. This is still {version}.",
                self.to
            ))
        }
    }

    fn file(dir: &Path) -> PathBuf {
        dir.join("update.json")
    }

    fn read(dir: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(Self::file(dir)).ok()?).ok()
    }

    fn write(&self, dir: &Path) -> Result<(), Problem> {
        let data = serde_json::to_vec(self).map_err(|e| Problem::Disk(e.to_string()))?;
        crate::private_file::write(&Self::file(dir), &data).map_err(Problem::from)
    }

    fn gone(dir: &Path) {
        let _ = std::fs::remove_file(Self::file(dir));
    }
}

static JOB: OneJob<Result<(), String>> = OneJob::new();
static NOW: Mutex<Option<Progress>> = Mutex::new(None);
static FAILED: Mutex<Option<String>> = Mutex::new(None);
/// The note of a finished update stays until the page is there: on Linux
/// whoever started this version waits for it to go.
static OPENING: AtomicBool = AtomicBool::new(false);

/// This app's platform as releases name it.
pub(crate) fn platform() -> String {
    if cfg!(target_os = "android") {
        tessera_release::android_platform()
    } else {
        tessera_release::desktop_platform()
    }
}

/// Where this app keeps its own files.
fn dir(app: &AppHandle) -> PathBuf {
    let file = &app.state::<crate::AppState>().file;
    file.parent().unwrap_or(Path::new(".")).to_path_buf()
}

/// Where a build is kept until it is in place: the app's own cache. It is
/// empty: what an update left there that was cut short goes first. (Linux
/// has its own place for that, see there.)
#[cfg(any(target_os = "android", windows))]
fn workshop(app: &AppHandle) -> Result<PathBuf, Problem> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| Problem::Disk(e.to_string()))?
        .join("update");
    let _ = std::fs::remove_dir_all(&dir);
    Ok(dir)
}

/// The app starts: what became of the last update.
pub(crate) fn begin(app: &AppHandle) {
    // Where the system ends the app to replace it nobody tidied up after it.
    #[cfg(target_os = "android")]
    let _ = workshop(app);
    #[cfg(windows)]
    windows::tidy(app);
    let dir = dir(app);
    #[cfg(target_os = "linux")]
    linux::tidy(&dir);
    let Some(note) = Note::read(&dir) else { return };
    *FAILED.lock() = note.failed(VERSION);
    if note.to == VERSION {
        OPENING.store(true, Ordering::Release);
        // Where nobody waits for the page the note has done its work.
        if !cfg!(target_os = "linux") {
            opened(app);
        }
        return;
    }
    Note::gone(&dir);
    #[cfg(target_os = "android")]
    if let Some(go_on) = note.go_on.filter(|g| android::still(g.until)) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if android::allowed(&app).await {
                let _ = start(&app, go_on.manifest, go_on.signature).await;
            }
        });
    }
}

/// The page is there and asks: this version works.
pub(crate) fn opened(app: &AppHandle) {
    if OPENING.swap(false, Ordering::AcqRel) {
        Note::gone(&dir(app));
    }
}

fn progress(app: &AppHandle, stage: Stage, percent: Option<u8>) {
    let now = Some(Progress { stage, percent });
    if std::mem::replace(&mut *NOW.lock(), now) != now {
        let _ = app.emit(EVENT, now);
    }
}

#[tauri::command]
pub(crate) async fn app_update_state(app: AppHandle, webview: Webview) -> Result<State, String> {
    crate::from_the_app(&webview)?;
    // Without a key and a place to look there is nothing to install.
    let (way, why) = match Source::current() {
        Ok(_) => way(),
        Err(e) => (Way::None, Some(e.to_string())),
    };
    #[cfg(windows)]
    let brings_server = way == Way::Setup && windows::brings_server(&app).await;
    #[cfg(not(windows))]
    let brings_server = {
        let _ = &app;
        false
    };
    Ok(State {
        version: VERSION,
        platform: platform(),
        way,
        brings_server,
        why,
        running: *NOW.lock(),
        failed: FAILED.lock().clone(),
    })
}

fn way() -> (Way, Option<String>) {
    #[cfg(target_os = "linux")]
    let (way, why) = (Way::Itself, linux::why_not());
    #[cfg(windows)]
    let (way, why) = (Way::Setup, windows::why_not());
    #[cfg(target_os = "android")]
    let (way, why) = (Way::System, None::<String>);
    #[cfg(not(any(target_os = "linux", target_os = "android", windows)))]
    let (way, why) = (
        Way::None,
        Some("Get the new version for this device from the release page.".to_string()),
    );
    if why.is_some() {
        (Way::None, why)
    } else {
        (way, None)
    }
}

/// Take the release the page hands on. A second press waits for the first
/// one's end. It comes back when there is nothing more to say here: the app
/// is about to go, or it failed, in words for the person.
#[tauri::command]
pub(crate) async fn app_update_start(
    app: AppHandle,
    webview: Webview,
    manifest: String,
    signature: String,
) -> Result<(), String> {
    crate::from_the_app(&webview)?;
    start(&app, manifest, signature).await
}

async fn start(app: &AppHandle, manifest: String, signature: String) -> Result<(), String> {
    let (mut job, _) = JOB.join_or_begin(|| {
        let app = app.clone();
        async move {
            *FAILED.lock() = None;
            let done = take(&app, &manifest, &signature).await;
            if done.is_err() {
                *NOW.lock() = None;
            }
            done
        }
    });
    match wait(&mut job, std::future::pending()).await {
        Waited::Done(done) => done,
        _ => {
            *NOW.lock() = None;
            Err("The update ended unexpectedly. Try again.".into())
        }
    }
}

async fn take(app: &AppHandle, manifest: &str, signature: &str) -> Result<(), String> {
    if let (Way::None, why) = way() {
        return Err(why.unwrap_or_default());
    }
    let source = Source::current().map_err(|e| e.to_string())?;
    let (release, file) = wanted(&source, manifest, signature, VERSION, &platform())?;
    #[cfg(target_os = "linux")]
    return linux::install(app, &source, &release, &file).await;
    #[cfg(windows)]
    return windows::install(app, &source, &release, &file).await;
    #[cfg(target_os = "android")]
    return android::install(app, &source, &release, &file, (manifest, signature)).await;
    #[cfg(not(any(target_os = "linux", target_os = "android", windows)))]
    {
        let _ = (app, release, file);
        Err("Get the new version for this device from the release page.".into())
    }
}

/// The release if it is proven and later than `version`, and its build for
/// `platform`.
fn wanted(
    source: &Source,
    manifest: &str,
    signature: &str,
    version: &str,
    platform: &str,
) -> Result<(Release, File), String> {
    let release = source
        .prove(manifest, signature)
        .map_err(|e| e.to_string())?
        .release;
    if !newer(&release.version, version) {
        return Err(format!(
            "This app is {version} already, {} isn't newer.",
            release.version
        ));
    }
    let file = release.file(platform).map_err(|e| e.to_string())?.clone();
    Ok((release, file))
}

/// Fetch the build, telling the page how far it is.
async fn fetch(
    app: &AppHandle,
    source: &Source,
    release: &Release,
    file: &File,
    to: &Path,
) -> Result<(), Problem> {
    progress(app, Stage::Downloading, Some(0));
    if let Some(dir) = to.parent() {
        std::fs::create_dir_all(dir)?;
    }
    tessera_release::download(source, release, file, to, |have| {
        progress(app, Stage::Downloading, Some(percent(have, file.size)));
    })
    .await
}

fn percent(have: u64, size: u64) -> u8 {
    (have.saturating_mul(100) / size.max(1)).min(100) as u8
}

#[cfg(test)]
#[path = "self_update/tests.rs"]
mod tests;
