//! Tessera replaces its own program with a published version and comes back.
//!
//! One way for everything that is a `tessera` program: the server
//! (`engine/updates.rs`), another computer (`tessera node`), and the command
//! line (`tessera update`). What a release is, and that it is real, is
//! `tessera-release`'s part; this is what is done with a proven one:
//!
//! 1. [`prepare`]: fetch the build, prove it, unpack it in Tessera's data,
//!    which no command of an agent sees, and run its `--version` there. A
//!    wrong processor or an old system shows now, before anything changed.
//! 2. [`stage`]: write a note (`note.rs`) that it is to be installed.
//! 3. [`again`]: start again, through systemd where that runs us.
//! 4. [`place`]: the program before finds the note as the first thing it
//!    does, when nothing of ours runs any more. It keeps itself as
//!    `<program>.previous`, puts the new one in its place and becomes it.
//! 5. [`trial`]: the new program finds the note next. Until it has been up
//!    for half a minute it is on trial: if it ends three times or hangs, it
//!    puts the one before back, whoever started it.
//!
//! A power cut leaves one of the two whole programs in place at any moment,
//! and the note says which one that is and what to make of it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tessera_proto::UpdateWay;
use tessera_release::{Problem, Signed, Source};

pub mod again;
mod note;
mod place;
pub mod trial;
mod way;
#[cfg(any(windows, test))]
pub mod windows;

pub use note::{Done, Pending, TRIES};
pub use way::{HAND_LINE, HAND_LINE_WINDOWS, by_hand, way};

/// Room left over beside what an update needs.
const SPARE: u64 = 32 << 20;
/// A program is at most this many times as big as its archive.
const UNPACKED: u64 = 4;

/// Who updates: a server and a machine on one computer may share the data
/// folder and the program, never their notes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Server,
    Node,
}

/// One Tessera's updates: its program, and the folder of its notes.
#[derive(Debug, Clone)]
pub struct Here {
    pub program: PathBuf,
    /// `<data>/updates`.
    pub dir: PathBuf,
    pub role: Role,
}

impl Here {
    pub fn new(data_dir: &Path, role: Role) -> Self {
        // (Running from beside its place, see `trial::put_back`.)
        let program = crate::platform::program();
        let program = match program.extension() {
            Some(e) if e == "previous" => program.with_extension(""),
            _ => program.to_path_buf(),
        };
        Self {
            program,
            dir: data_dir.join("updates"),
            role,
        }
    }

    /// The program before this one, kept until the next update.
    pub fn previous(&self) -> PathBuf {
        beside(&self.program, "previous")
    }

    /// The new one beside it, for the moment before it takes its place.
    fn next(&self) -> PathBuf {
        beside(&self.program, "next")
    }

    /// The new one, whole and proven, where no command sees it.
    fn fresh(&self) -> PathBuf {
        self.dir.join(match self.role {
            Role::Server => "tessera.new",
            Role::Node => "tessera.node-new",
        })
    }

    fn named(&self, name: &str) -> PathBuf {
        self.dir.join(match self.role {
            Role::Server => format!("{name}.json"),
            Role::Node => format!("{name}-node.json"),
        })
    }

    /// Whether the program file is a newer version than the one that runs:
    /// somebody replaced it, and only starting again is left.
    pub fn replaced(&self) -> bool {
        use std::sync::Mutex;
        type Seen = Option<(std::time::SystemTime, u64)>;
        static LAST: Mutex<Option<(Seen, bool)>> = Mutex::new(None);
        let seen = std::fs::metadata(&self.program)
            .ok()
            .and_then(|m| Some((m.modified().ok()?, m.len())));
        // (Asked for each look at the page: only a changed file is run.)
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((was, newer)) = &*last
            && *was == seen
        {
            return *newer;
        }
        let newer = trial::says(&self.program)
            .is_some_and(|v| tessera_release::newer(&v, env!("CARGO_PKG_VERSION")));
        *last = Some((seen, newer));
        newer
    }

    /// The program file has been what it is for `ms`.
    pub(crate) fn settled(&self, ms: u64) -> bool {
        std::fs::metadata(&self.program)
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|e| e.as_millis() >= u128::from(ms)))
    }

    /// What an update cut short left lying around (never while one runs).
    pub fn tidy(&self) {
        if self.pending().is_some() {
            return;
        }
        // Another Tessera of this program may be at it right now.
        let Ok(_alone) = hold(self) else {
            return;
        };
        let _ = std::fs::remove_file(self.next());
        let _ = std::fs::remove_file(self.fresh());
        #[cfg(windows)]
        self.tidy_setup();
        for e in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if e.file_name().to_string_lossy().ends_with(self.part()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    /// How a download that isn't whole yet ends.
    fn part(&self) -> &'static str {
        match self.role {
            Role::Server => ".part",
            Role::Node => ".node-part",
        }
    }
}

/// `<program>.<what>` in the same folder (so a rename is all it takes).
fn beside(program: &Path, what: &str) -> PathBuf {
    let mut name = program.file_name().unwrap_or_default().to_os_string();
    name.push(".");
    name.push(what);
    program.with_file_name(name)
}

/// Why an update stopped before anything was changed.
#[derive(Debug, Clone, PartialEq)]
pub struct Stopped {
    /// In words for the person.
    pub message: String,
    /// The same version may go well another time (no connection, no room).
    pub retry: bool,
}

impl From<Problem> for Stopped {
    fn from(p: Problem) -> Self {
        Self {
            retry: !matches!(p, Problem::NotForThis(_) | Problem::TooNew),
            message: p.to_string(),
        }
    }
}

fn stopped(message: impl Into<String>) -> Stopped {
    Stopped {
        message: message.into(),
        retry: true,
    }
}

/// A new program ready to take its place.
#[derive(Debug)]
pub struct Ready {
    pub version: String,
    /// The version of the program file it replaces.
    from: String,
    /// The SHA-256 of the new program, as the proven archive holds it.
    /// `None`: the program file is that version already (another Tessera
    /// that shares it was updated, or somebody did it by hand), so starting
    /// again is all.
    sha256: Option<String>,
}

/// Start the program file as it lies there now: another Tessera that shares
/// it (or somebody by hand) made it newer.
pub fn follow(here: &Here) -> Result<(), Stopped> {
    let version = trial::says(&here.program).ok_or_else(|| stopped("It doesn't run."))?;
    let ready = Ready {
        version,
        from: env!("CARGO_PKG_VERSION").into(),
        sha256: None,
    };
    stage(here, &ready, true, false)
}

/// Fetch `signed`'s build for this computer, prove it, unpack it in our data
/// and see that it runs here. Nothing that runs is touched, and nothing lies
/// where a command could change it.
/// `percent` hears how far the download is.
pub async fn prepare(
    source: &Source,
    signed: &Signed,
    here: &Here,
    mut percent: impl FnMut(u8),
) -> Result<Ready, Stopped> {
    let release = &signed.release;
    let mine = env!("CARGO_PKG_VERSION");
    let there = version_of(&here.program).await;
    let ready = |sha256| Ready {
        version: release.version.clone(),
        from: there.clone().unwrap_or_else(|_| mine.into()),
        sha256,
    };
    if there.as_ref() == Ok(&release.version) {
        return Ok(ready(None));
    }
    // (Asked again once it is here, in `stage`.)
    place::in_the_way(here)?;
    let file = release.file(&tessera_release::cli_platform())?;
    let folder = here.program.parent().unwrap_or(Path::new("/"));
    std::fs::create_dir_all(&here.dir).map_err(Problem::from)?;
    room(&here.dir, folder, file.size)?;
    // One at a time beside one program.
    let _alone = hold(here)?;
    let archive = here.dir.join(format!("{}{}", file.name, here.part()));
    percent(0);
    let mut told = 0;
    tessera_release::download(source, release, file, &archive, |have| {
        let now = (have * 100 / file.size.max(1)).min(100) as u8;
        if now != told {
            told = now;
            percent(now);
        }
    })
    .await?;
    let fresh = here.fresh();
    let _ = std::fs::remove_file(&fresh);
    let unpacked = {
        let (archive, fresh) = (archive.clone(), fresh.clone());
        tokio::task::spawn_blocking(move || {
            tessera_release::unpack(&archive, program_name(), &fresh)
        })
        .await
        .map_err(|e| stopped(e.to_string()))
    };
    let _ = std::fs::remove_file(&archive);
    let sha256 = unpacked??;
    if !starts_programs(&here.dir) {
        // Whether it runs shows when it does.
        return Ok(ready(Some(sha256)));
    }
    match version_of(&fresh).await {
        Ok(v) if v == release.version => Ok(ready(Some(sha256))),
        other => {
            let _ = std::fs::remove_file(&fresh);
            let why = match other {
                Ok(v) => format!("it says it is {v}"),
                Err(e) => e,
            };
            Err(Stopped {
                message: format!(
                    "Tessera {} doesn't run on this computer, so nothing was changed ({why}).",
                    release.version
                ),
                retry: false,
            })
        }
    }
}

fn program_name() -> &'static str {
    if cfg!(windows) {
        "tessera.exe"
    } else {
        "tessera"
    }
}

/// Room for the download and what is in it, and for that beside the program.
fn room(downloads: &Path, programs: &Path, size: u64) -> Result<(), Problem> {
    let free = |at: &Path| crate::disk::available(at).unwrap_or(u64::MAX);
    let check = |needs: u64, free: u64| {
        (free >= needs)
            .then_some(())
            .ok_or(Problem::NoRoom(needs, free))
    };
    let unpacked = size * UNPACKED + SPARE;
    if one_disk(downloads, programs) {
        // (The download is gone before the second one comes.)
        check(unpacked + size * UNPACKED, free(downloads))
    } else {
        check(size + unpacked, free(downloads))?;
        check(unpacked, free(programs))
    }
}

#[cfg(unix)]
fn one_disk(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev(),
        _ => true,
    }
}

#[cfg(not(unix))]
fn one_disk(_: &Path, _: &Path) -> bool {
    true
}

/// Whether programs can be started from `folder` (some keep their data on a
/// disk where that is switched off).
#[cfg(unix)]
fn starts_programs(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(folder) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else {
        return true;
    };
    // SAFETY: a zeroed struct for the call to fill in, and a valid path.
    unsafe {
        let mut about: libc::statvfs = std::mem::zeroed();
        libc::statvfs(folder.as_ptr(), &mut about) != 0 || about.f_flag & NOEXEC == 0
    }
}
/// (`ST_NOEXEC`: glibc and musl have the number, macOS another flag.)
#[cfg(target_os = "linux")]
const NOEXEC: libc::c_ulong = 8;
#[cfg(all(unix, not(target_os = "linux")))]
const NOEXEC: libc::c_ulong = 0;
#[cfg(not(unix))]
fn starts_programs(_: &Path) -> bool {
    true
}

/// The version a `tessera` program says it is.
async fn version_of(program: &Path) -> Result<String, String> {
    let mut tries = 0;
    let out = loop {
        let mut cmd = tokio::process::Command::new(program);
        cmd.arg("--version")
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true);
        crate::platform::no_window(&mut cmd);
        match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
            Err(_) => return Err("it doesn't answer".into()),
            Ok(Ok(out)) => break out,
            // Something this process starts at the same moment can hold the
            // new file open for an instant longer (it is copied into every
            // child until that starts its own program).
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && tries < 40 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Ok(Err(e)) => return Err(e.to_string()),
        }
    };
    let said = String::from_utf8_lossy(&out.stdout);
    let mut words = said.split_whitespace();
    match (out.status.success(), words.next(), words.next()) {
        (true, Some("tessera"), Some(v)) => Ok(v.to_string()),
        _ => {
            let err = String::from_utf8_lossy(&out.stderr);
            let line = err.lines().find(|l| !l.trim().is_empty());
            Err(line.map_or_else(|| out.status.to_string(), |l| crate::util::one_line(l, 200)))
        }
    }
}

/// Note that the program that is `ready` is to run from the next start on.
/// Where it isn't in its place yet, that start puts it there ([`place`]).
pub fn stage(here: &Here, ready: &Ready, by_itself: bool, computers: bool) -> Result<(), Stopped> {
    if ready.sha256.is_some() {
        place::in_the_way(here)?;
    }
    here.note(&Pending {
        version: ready.version.clone(),
        from: match ready.sha256 {
            Some(_) => ready.from.clone(),
            None => env!("CARGO_PKG_VERSION").into(),
        },
        program: here.program.clone(),
        at: crate::util::now_ms(),
        by_itself,
        computers,
        shared: ready.sha256.is_none(),
        sha256: ready.sha256.clone(),
        starts: 0,
        trouble: None,
        back: None,
    })
    .map_err(|e| stopped(format!("The update couldn't be noted: {e}")))
}

/// Put it in its place now, for a program nobody runs in the background: no
/// note, no trial (it was seen to run, and there is nothing to come back).
pub fn install(here: &Here, ready: &Ready) -> Result<(), Stopped> {
    match &ready.sha256 {
        Some(sha256) => place::put(here, sha256, || Ok(())),
        None => Ok(()),
    }
}

/// A folder's own entries on disk, not only in memory.
fn synced(folder: Option<&Path>) {
    #[cfg(unix)]
    if let Some(f) = folder.and_then(|f| std::fs::File::open(f).ok()) {
        let _ = f.sync_all();
    }
    #[cfg(not(unix))]
    let _ = folder;
}

/// The newest release this data folder knows of, proven again: the file lies
/// where others may write.
pub fn known(data_dir: &Path) -> Option<Signed> {
    let bytes = std::fs::read(data_dir.join("updates").join(KNOWN)).ok()?;
    let p: Proof = serde_json::from_slice(&bytes).ok()?;
    tessera_release::prove(&p.manifest, &p.signature).ok()
}

/// Keep what was found, with its proof.
pub fn keep_known(data_dir: &Path, found: &Signed) -> anyhow::Result<()> {
    let proof = Proof {
        manifest: found.manifest.clone(),
        signature: found.signature.clone(),
    };
    let file = data_dir.join("updates").join(KNOWN);
    crate::config::write_atomic(&file, &serde_json::to_vec(&proof)?, false)
}

/// Why `found` can't be the newest, signed as it is: a newer one is known.
/// Somebody puts an old list back, or it is a mirror that stands still.
pub fn older(known: &Signed, found: &Signed) -> Option<String> {
    let (known, found) = (&known.release, &found.release);
    if !tessera_release::newer(&known.version, &found.version) {
        return None;
    }
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    // ("2026-12-24")
    let mut parts = (known.date.split('-').skip(1)).map(|n| n.parse::<usize>().ok());
    let day = match (parts.next().flatten(), parts.next().flatten()) {
        (Some(m @ 1..=12), Some(d)) => format!("{} {d}", MONTHS[m - 1]),
        _ => known.date.clone(),
    };
    Some(format!(
        "The list on GitHub is older than the one from {day}."
    ))
}

const KNOWN: &str = "latest.json";

#[derive(Serialize, Deserialize)]
struct Proof {
    manifest: String,
    signature: String,
}

/// The lock of [`hold`]. Given back in so many words: a command starting at
/// that moment has a copy of the open folder, and closing ours alone would
/// leave it locked until that copy is gone too.
#[cfg_attr(not(unix), allow(dead_code))]
struct Held(std::fs::File);

#[cfg(unix)]
impl Drop for Held {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // SAFETY: a valid descriptor.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

/// Nobody else replaces (or puts back) this program while this lives: a
/// server, a machine and a second server may share one. A lock on the folder
/// itself, so nothing is left lying in it. An agent's command can lock that
/// folder as well, for as long as it likes: it keeps nobody away.
fn hold(here: &Here) -> Result<Option<Held>, Stopped> {
    #[cfg(unix)]
    {
        let Some(folder) = here
            .program
            .parent()
            .and_then(|p| std::fs::File::open(p).ok())
        else {
            return Ok(None);
        };
        if locked(&folder) {
            return Ok(Some(Held(folder)));
        }
        #[cfg(target_os = "linux")]
        if !place::at_it(here, &folder) {
            return Ok(None);
        }
        Err(stopped(
            "Another Tessera on this computer is being updated right now. Try again in a few minutes.",
        ))
    }
    #[cfg(not(unix))]
    {
        let _ = here;
        Ok(None)
    }
}

/// Take the lock of an open file or folder now; where the file system has
/// none, there is nobody to keep out.
#[cfg(unix)]
fn locked(file: &std::fs::File) -> bool {
    use std::os::fd::AsRawFd;
    // SAFETY: a valid descriptor for as long as `file` lives.
    let r = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EWOULDBLOCK)
}

/// How this program takes a new version, once found out.
pub fn my_way() -> &'static UpdateWay {
    static WAY: std::sync::OnceLock<UpdateWay> = std::sync::OnceLock::new();
    WAY.get_or_init(|| way(crate::platform::program()))
}

#[cfg(all(test, unix))]
mod tests;
