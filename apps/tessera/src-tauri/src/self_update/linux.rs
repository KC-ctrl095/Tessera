//! Linux: the app's program is one file. The new one is unpacked in the
//! app's own data, which no command of an agent on this computer sees, and
//! asked there for its version (which also shows that this computer has the
//! libraries it needs).
//!
//! Then this process becomes a watcher ([`early`]): the same program, started
//! from the file it runs from already (`/proc/self/exe`), which nobody can
//! change or exchange. It puts the new one in its place ([`place`]), starts
//! it at once and waits for its page. If the new one ends or shows nothing in
//! time, the watcher puts itself back in the same way, and opens. Becoming it
//! (exec) keeps the process: a terminal or a service that started Tessera
//! sees it go on, and what the app started, such as a server on this
//! computer, is left alone.

use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Seek, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tessera_release::{File, Problem, Release, Source};

use super::{Note, Stage, fetch, progress};

const WATCH: &str = "--tessera-update-watch";
/// How long the new version may take to show its page. A slow old computer
/// needs ten to twenty seconds for its first start.
const OPENS_WITHIN: Duration = Duration::from_secs(45);
/// Asked for its version, a program answers at once, or loads its libraries
/// from a slow disk first.
const ANSWERS_WITHIN: Duration = Duration::from_secs(30);
/// The program this process runs, whatever lies at its name by now.
const OWN: &str = "/proc/self/exe";
/// What `--version` says before the number.
const NAME: &str = "Tessera";

/// The program that takes over when this app has ended.
static NEXT: Mutex<Option<Command>> = Mutex::new(None);

/// What says whether this app may replace its own program.
struct Place {
    exe: PathBuf,
    /// Runs from an AppImage, or closed in (Flatpak).
    bundled: bool,
    writable: bool,
}

/// Why this app can't replace its own program, if so.
pub(super) fn why_not() -> Option<String> {
    let Ok(exe) = std::env::current_exe() else {
        return Some("Tessera can't find its own program on this computer.".into());
    };
    let bundled = std::env::var_os("APPDIR").is_some_and(|d| !d.is_empty() && exe.starts_with(d))
        || Path::new("/.flatpak-info").exists();
    let writable = exe.parent().is_some_and(writable);
    refused(&Place {
        exe,
        bundled,
        writable,
    })
}

fn refused(place: &Place) -> Option<String> {
    let folder = place.exe.parent().unwrap_or(Path::new("/"));
    // Linux says so of a program whose file was replaced while it runs.
    if place.exe.as_os_str().as_bytes().ends_with(b" (deleted)") {
        return Some(
            "Another version was put in place while Tessera was open. Close Tessera and open it again."
                .into(),
        );
    }
    let system = ["/usr", "/opt", "/nix", "/gnu", "/snap", "/app", "/bin"];
    let own = Path::new("/usr/local");
    if place.bundled
        || (system.iter().any(|s| place.exe.starts_with(s)) && !place.exe.starts_with(own))
    {
        return Some(
            "Tessera came as a package on this computer. Update it where you got it.".into(),
        );
    }
    let built = folder
        .components()
        .rev()
        .skip(1)
        .any(|c| c.as_os_str() == "target")
        && [Some(OsStr::new("release")), Some(OsStr::new("debug"))].contains(&folder.file_name());
    if built {
        return Some("This Tessera was built from source. Build the new version there.".into());
    }
    if !place.writable {
        return Some(format!(
            "Tessera isn't allowed to replace its own program in {}. Update it the way it was installed.",
            folder.display()
        ));
    }
    None
}

fn writable(dir: &Path) -> bool {
    let Ok(dir) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a path that ends with a zero byte.
    unsafe { libc::access(dir.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

/// What the disk of `dir` says about itself.
fn disk(dir: &Path) -> Option<libc::statvfs> {
    let dir = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut s = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a path that ends with a zero byte, and room for the answer,
    // which is only read when the call says it wrote it.
    unsafe { (libc::statvfs(dir.as_ptr(), s.as_mut_ptr()) == 0).then(|| s.assume_init()) }
}

/// Bytes this person can still write in `dir`.
fn free(dir: &Path) -> Option<u64> {
    disk(dir).map(|s| s.f_bavail * s.f_frsize)
}

/// Some keep their data on a disk where programs can't be started.
fn starts_programs(dir: &Path) -> bool {
    disk(dir).is_none_or(|s| s.f_flag & libc::ST_NOEXEC == 0)
}

/// Where a build is kept until it is in its place: in the app's own data
/// `dir`, which the sandbox hides from the commands of agents.
fn workshop(dir: &Path) -> PathBuf {
    dir.join("update")
}

/// The new program there, proven and tried.
fn fresh(dir: &Path) -> PathBuf {
    workshop(dir).join("tessera-desktop")
}

pub(super) fn tidy(dir: &Path) {
    let _ = std::fs::remove_dir_all(workshop(dir));
}

pub(super) async fn install(
    app: &AppHandle,
    source: &Source,
    release: &Release,
    file: &File,
) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = super::dir(app);
    let work = workshop(&dir);
    tidy(&dir);
    let done = async {
        // Unpacked it is about three times the size, and that twice for a
        // moment: here and beside the program, mostly on the same disk.
        let needs = file.size * 7;
        for folder in [Some(dir.as_path()), exe.parent()].into_iter().flatten() {
            if let Some(free) = free(folder).filter(|free| *free < needs) {
                return Err(Problem::NoRoom(needs, free).to_string());
            }
        }
        let pack = work.join("tessera-desktop.tar.gz");
        fetch(app, source, release, file, &pack)
            .await
            .map_err(|e| e.to_string())?;
        progress(app, Stage::Installing, None);
        let new = fresh(&dir);
        let to = new.clone();
        let sha256 = tauri::async_runtime::spawn_blocking(move || {
            let sha256 = tessera_release::unpack(&pack, "tessera-desktop", &to);
            let _ = std::fs::remove_file(&pack);
            sha256
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        // (Where programs can't start from the data folder it shows later.)
        if starts_programs(&work) {
            starts(&new, &release.version).await?;
        }
        Note::new(&release.version)
            .with_window(app)
            .write(&dir)
            .map_err(|e| e.to_string())?;
        let mut next = Command::new(OWN);
        next.arg0(&exe).arg(WATCH).arg(&dir).arg(&exe).arg(sha256);
        next.args(std::env::args_os().skip(1));
        crate::linux_renderer::choose_again(&mut next);
        Ok(next)
    }
    .await;
    let next = done.inspect_err(|_| tidy(&dir))?;
    progress(app, Stage::Restarting, None);
    // The node this app runs has ended before the new one looks for it.
    crate::machine::stop(app).await;
    *NEXT.lock() = Some(next);
    app.exit(0);
    Ok(())
}

/// Whether the new program runs here at all, and is what it should be.
async fn starts(new: &Path, version: &str) -> Result<(), String> {
    let no = |why: String| {
        format!("Tessera {version} doesn't start on this computer{why} Nothing was changed.")
    };
    for attempt in 0.. {
        let mut cmd = tokio::process::Command::new(new);
        cmd.arg("--version");
        match crate::cli_run::run(&mut cmd, None, ANSWERS_WITHIN).await {
            Ok(ran) if ran.success => {
                let said = String::from_utf8_lossy(&ran.stdout);
                return if said.trim() == format!("{NAME} {version}") {
                    Ok(())
                } else {
                    Err(Problem::Damaged.to_string())
                };
            }
            Ok(ran) => {
                return Err(no(match missing(&String::from_utf8_lossy(&ran.stderr)) {
                    Some(library) => format!(": it needs {library}, which isn't installed."),
                    None => ".".into(),
                }));
            }
            // Something the app started just now still holds the file it was
            // written through: gone in a moment.
            Err(crate::cli_run::RunError::Start(e))
                if e.raw_os_error() == Some(libc::ETXTBSY) && attempt < 20 =>
            {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(_) => return Err(no(".".into())),
        }
    }
    unreachable!()
}

/// The library the loader didn't find ("… libfoo.so.1: cannot open shared object file …").
fn missing(stderr: &str) -> Option<&str> {
    stderr
        .split("error while loading shared libraries: ")
        .nth(1)?
        .split(':')
        .next()
        .filter(|l| l.len() < 80 && l.contains(".so"))
}

/// `from` becomes the program `exe`. A command of an agent may be able to
/// write into the folder of `exe`, so a name there proves nothing: the file
/// is a new one, what goes into it is counted (and has to be `sha256`), and
/// right before it gets the program's name and right after that both are
/// looked at once more through the handle it was written with. Whoever still has it open for writing then keeps it from starting,
/// and what runs can't be written to.
fn place(from: &Path, exe: &Path, sha256: Option<&str>) -> io::Result<()> {
    let changed = || io::Error::other("the new program was changed on its way");
    let mut name = OsString::from(".");
    name.push(exe.file_name().unwrap_or_default());
    name.push(".new");
    let new = exe.with_file_name(name);
    let one = || {
        let mut from = std::fs::File::open(from)?;
        let _ = std::fs::remove_file(&new);
        let mut to = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o755)
            .open(&new)?;
        let written = copy(&mut from, &mut to)?;
        if sha256.is_some_and(|s| s != written) {
            return Err(changed());
        }
        to.sync_all()?;
        let mine = to.metadata()?;
        let mut is_mine = |name: &Path| {
            to.rewind()?;
            let same = copy(&mut to, &mut io::sink())? == written;
            let there = std::fs::symlink_metadata(name)?;
            Ok::<_, io::Error>(same && (there.dev(), there.ino()) == (mine.dev(), mine.ino()))
        };
        if !is_mine(&new)? {
            return Err(changed());
        }
        std::fs::rename(&new, exe)?;
        is_mine(exe)
    };
    // Somebody was in between those two steps: what lies there now is theirs,
    // and mustn't stay for the next start either.
    let mut done = one();
    for _ in 0..9 {
        if !matches!(done, Ok(false)) {
            break;
        }
        done = one();
    }
    if matches!(done, Ok(false)) {
        let _ = std::fs::remove_file(exe);
    }
    if done.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    done?.then_some(()).ok_or_else(changed)
}

/// Copies, and says what (SHA-256).
fn copy(from: &mut impl Read, to: &mut impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut piece = vec![0; 1 << 20];
    loop {
        let n = from.read(&mut piece)?;
        if n == 0 {
            return Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        hash.update(&piece[..n]);
        to.write_all(&piece[..n])?;
    }
}

/// The app has ended: the watcher takes over this process, if an update asked for it.
pub fn hand_over(app: &AppHandle) {
    let Some(mut next) = NEXT.lock().take() else {
        return;
    };
    app.cleanup_before_exit();
    let e = next.exec();
    eprintln!("Tessera: couldn't start the new version: {e}");
}

/// Before anything of the app starts: `--version`, and the watch over a new version.
pub fn early() {
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        Some(a) if a == "--version" => {
            println!("{NAME} {}", super::VERSION);
            std::process::exit(0);
        }
        Some(a) if a == WATCH => {
            let (Some(dir), Some(exe), Some(sha256)) = (args.next(), args.next(), args.next())
            else {
                std::process::exit(2);
            };
            std::process::exit(watch(
                Path::new(&dir),
                Path::new(&exe),
                &sha256.to_string_lossy(),
                &args.collect::<Vec<_>>(),
            ));
        }
        _ => {}
    }
}

#[derive(Debug, PartialEq)]
enum Seen {
    Opened,
    /// Ended by itself, in order: somebody closed it before its page was there.
    Closed,
    Failed,
}

fn watch(dir: &Path, exe: &Path, sha256: &str, args: &[OsString]) -> i32 {
    if let Err(e) = place(&fresh(dir), exe, Some(sha256)) {
        eprintln!("Tessera: the new version wasn't installed: {e}");
        return back(dir, exe, args, false);
    }
    let mut app = match Command::new(exe).args(args).spawn() {
        Ok(app) => app,
        Err(_) => return back(dir, exe, args, true),
    };
    tidy(dir);
    let busy = || {
        crate::profile_owner::Owner::acquire(dir)
            .is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock)
    };
    match look(&mut app, dir, busy, OPENS_WITHIN) {
        Seen::Opened if stays() => {
            use std::os::unix::process::ExitStatusExt;
            app.wait().map_or(1, |s| {
                s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0))
            })
        }
        Seen::Opened => 0,
        Seen::Closed => {
            Note::gone(dir);
            0
        }
        Seen::Failed => {
            end(&mut app);
            back(dir, exe, args, true)
        }
    }
}

/// What becomes of the new version. `busy`: some Tessera has this profile
/// open. That may be another one than `app`, which then had to end: the
/// person opened Tessera in the same moment.
fn look(app: &mut Child, dir: &Path, busy: impl Fn() -> bool, within: Duration) -> Seen {
    let began = Instant::now();
    let mut quiet: Option<Instant> = None;
    while began.elapsed() < within {
        if !Note::file(dir).exists() {
            return Seen::Opened;
        }
        if let Ok(Some(status)) = app.try_wait() {
            if busy() {
                quiet = None;
            } else if !status.success() {
                return Seen::Failed;
            } else if quiet.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(5) {
                // Not at once: it may have started itself again (linux_renderer.rs).
                return Seen::Closed;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Seen::Failed
}

fn end(app: &mut Child) {
    // SAFETY: plain kill(2) of a child that wasn't waited for yet, or is gone.
    if !matches!(app.try_wait(), Ok(Some(_))) {
        unsafe { libc::kill(app.id() as i32, libc::SIGTERM) };
        for _ in 0..30 {
            if matches!(app.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = app.kill();
        let _ = app.wait();
    }
}

/// This version opens again, in its old place. `tried`: the new one had its
/// chance, and didn't open.
fn back(dir: &Path, exe: &Path, args: &[OsString], tried: bool) -> i32 {
    let mut note = Note::read(dir).unwrap_or_default();
    note.didnt_open = tried;
    let _ = note.write(dir);
    tidy(dir);
    let mine = |a: &Path| std::fs::metadata(a).map(|m| (m.dev(), m.ino())).ok();
    let there = mine(exe).is_some_and(|m| Some(m) == mine(Path::new(OWN)));
    // (Without room for it, it opens all the same.)
    let program = if there || place(Path::new(OWN), exe, None).is_ok() {
        exe
    } else {
        Path::new(OWN)
    };
    let e = Command::new(program).args(args).exec();
    eprintln!("Tessera: couldn't start the version before: {e}");
    1
}

/// A service ends with its first process, and a terminal waits for it: then
/// this one, which has that place, stays as long as the app does.
fn stays() -> bool {
    let service = std::fs::read_to_string("/proc/self/cgroup").is_ok_and(|c| in_a_service(&c));
    // SAFETY: plain calls about this process's own standard input.
    let terminal = unsafe { libc::isatty(0) == 1 && libc::tcgetpgrp(0) == libc::getpgrp() };
    service || terminal
}

fn in_a_service(cgroup: &str) -> bool {
    cgroup
        .lines()
        .any(|l| l.starts_with("0::") && l.ends_with(".service"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stands(exe: &str) -> Place {
        Place {
            exe: exe.into(),
            bundled: false,
            writable: true,
        }
    }

    #[test]
    fn only_a_program_that_is_the_persons_own_is_replaced() {
        for own in [
            "/home/sam/.local/bin/tessera-desktop",
            "/usr/local/bin/tessera-desktop",
            "/home/sam/target/tessera-desktop",
            "/home/sam/apps/tessera",
        ] {
            assert_eq!(refused(&stands(own)), None, "{own}");
        }
        let why = |p: &Place| refused(p).unwrap();
        for package in [
            "/usr/bin/tessera-desktop",
            "/opt/tessera/t",
            "/nix/store/x/bin/t",
        ] {
            assert!(why(&stands(package)).contains("package"), "{package}");
        }
        let image = Place {
            bundled: true,
            ..stands("/tmp/.mount_x/usr/bin/tessera-desktop")
        };
        assert!(why(&image).contains("package"));
        assert!(why(&stands("/home/sam/src/target/release/tessera-app")).contains("source"));
        assert!(
            why(&stands(
                "/home/sam/src/target/x86_64-unknown-linux-gnu/debug/t"
            ))
            .contains("source")
        );
        assert!(
            why(&stands("/home/sam/.local/bin/tessera-desktop (deleted)"))
                .contains("open it again")
        );
        let locked = Place {
            writable: false,
            ..stands("/srv/tools/tessera-desktop")
        };
        assert!(why(&locked).contains("its own program in /srv/tools."));
    }

    #[test]
    fn a_missing_library_is_named() {
        let said = "tessera-desktop: error while loading shared libraries: libwebkit2gtk-4.1.so.0: cannot open shared object file: No such file or directory\n";
        assert_eq!(missing(said), Some("libwebkit2gtk-4.1.so.0"));
        assert_eq!(missing("Segmentation fault"), None);
    }

    #[test]
    fn a_program_gets_its_place_whole_or_not_at_all() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, new) = (dir.path().join("tessera-desktop"), dir.path().join("fresh"));
        std::fs::write(&exe, "one").unwrap();
        std::fs::write(&new, "two").unwrap();
        // Not what the archive held: the one there stays, nothing is left.
        assert!(place(&new, &exe, Some(&"0".repeat(64))).is_err());
        assert_eq!(std::fs::read(&exe).unwrap(), b"one");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        let two = copy(&mut &b"two"[..], &mut io::sink()).unwrap();
        // What somebody left at the name in between isn't written through.
        let own = dir.path().join("own");
        std::fs::write(&own, "mine").unwrap();
        std::os::unix::fs::symlink(&own, dir.path().join(".tessera-desktop.new")).unwrap();
        place(&new, &exe, Some(&two)).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"two");
        assert_eq!(std::fs::read(&own).unwrap(), b"mine");
        assert_eq!(exe.metadata().unwrap().mode() & 0o777, 0o755);
        // The way back takes the program that runs, whatever its name holds.
        place(Path::new(OWN), &exe, None).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), std::fs::read(OWN).unwrap());
    }

    /// Another process puts its own file in the place of the new one, or
    /// writes into it, as fast as it can: it is never taken for the new one.
    #[test]
    fn nobody_gets_another_program_in_on_the_way() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, new) = (dir.path().join("tessera-desktop"), dir.path().join("fresh"));
        let good = vec![7u8; 8 << 20];
        std::fs::write(&new, &good).unwrap();
        let sha256 = copy(&mut &good[..], &mut io::sink()).unwrap();
        let at = dir.path().display().to_string();
        for other in [
            "echo other > o; while :; do ln -f o l; mv -f l .tessera-desktop.new; done",
            "while :; do [ -e .tessera-desktop.new ] && echo other 1<> .tessera-desktop.new; done",
        ] {
            let mut other = sh(&format!("cd '{at}' && {other} 2>/dev/null"));
            let mut stopped = 0;
            for _ in 0..40 {
                let _ = std::fs::remove_file(&exe);
                std::fs::write(&exe, "before").unwrap();
                match place(&new, &exe, Some(&sha256)) {
                    // (Written into again after that, it can't start.)
                    Ok(()) => assert_eq!(exe.metadata().unwrap().len(), good.len() as u64),
                    // The one that was there stays: nobody else's lies at its name.
                    Err(_) => {
                        assert_eq!(std::fs::read(&exe).unwrap(), b"before");
                        stopped += 1;
                    }
                }
            }
            end(&mut other);
            assert!(stopped > 0, "it never got in the way");
        }
    }

    fn sh(script: &str) -> Child {
        Command::new("/bin/sh")
            .args(["-c", script])
            .spawn()
            .unwrap()
    }

    #[test]
    fn the_watcher_sees_what_became_of_the_new_version() {
        let dir = tempfile::tempdir().unwrap();
        let note = || Note::new("9.0.0").write(dir.path()).unwrap();
        let file = Note::file(dir.path()).display().to_string();
        let short = Duration::from_secs(1);
        let long = Duration::from_secs(20);

        note();
        let mut app = sh(&format!("sleep 0.3; rm '{file}'; sleep 5"));
        assert_eq!(look(&mut app, dir.path(), || true, long), Seen::Opened);
        end(&mut app);

        // It crashes, or hangs without a page.
        note();
        assert_eq!(
            look(&mut sh("exit 101"), dir.path(), || false, long),
            Seen::Failed
        );
        assert_eq!(
            look(&mut sh("kill -SEGV $$"), dir.path(), || false, long),
            Seen::Failed
        );
        let mut app = sh("sleep 30");
        assert_eq!(look(&mut app, dir.path(), || true, short), Seen::Failed);
        let began = Instant::now();
        end(&mut app);
        assert!(began.elapsed() < Duration::from_secs(3));

        // Closed by the person before its page was there.
        assert_eq!(
            look(&mut sh("exit 0"), dir.path(), || false, long),
            Seen::Closed
        );

        // Another Tessera has the profile and opens: this one had to end.
        let mut other = sh(&format!("sleep 1; rm '{file}'"));
        assert_eq!(
            look(&mut sh("exit 101"), dir.path(), || true, long),
            Seen::Opened
        );
        other.wait().unwrap();
    }

    #[test]
    fn a_service_is_told_from_a_window_of_the_desktop() {
        let own = "/user.slice/user-1000.slice/user@1000.service";
        assert!(in_a_service(&format!(
            "0::{own}/app.slice/tessera.service\n"
        )));
        assert!(!in_a_service(&format!(
            "0::{own}/app.slice/app-tessera-12.scope\n"
        )));
        assert!(!in_a_service(
            "0::/user.slice/user-1000.slice/session-2.scope\n"
        ));
        assert!(!in_a_service("1:name=systemd:/x.service\n"));
    }

    #[tokio::test]
    async fn a_program_that_says_another_version_is_not_used() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = |script: &str| {
            let p = dir.path().join("new");
            std::fs::write(&p, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let good = program(r#"[ "$1" = --version ] && echo "Tessera 9.0.0""#);
        assert_eq!(starts(&good, "9.0.0").await, Ok(()));
        assert!(
            starts(&good, "9.0.1")
                .await
                .unwrap_err()
                .contains("damaged")
        );
        let lacks = program(
            "echo 'x: error while loading shared libraries: libsoup-3.0.so.0: cannot open' >&2; exit 127",
        );
        let said = starts(&lacks, "9.0.0").await.unwrap_err();
        assert!(
            said.contains("it needs libsoup-3.0.so.0") && said.ends_with("Nothing was changed.")
        );
        assert!(starts(&program("exit 1"), "9.0.0").await.is_err());
    }
}
