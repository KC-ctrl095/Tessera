//! What differs on Windows, in one place: the shell for commands, starting
//! programs without a console window, stopping a whole tree of processes,
//! asking a server to stop, plain paths. Linux and macOS behaviour stays
//! where it always was; the helpers here do nothing there unless they say
//! otherwise.

#[cfg(any(windows, test))]
pub(crate) mod atomic_write;
#[cfg(windows)]
pub mod private_file;
pub mod shell;
#[cfg(windows)]
pub mod windows;

use std::path::{Path, PathBuf};

/// The shell agent commands run in on this Windows computer, chosen once.
#[cfg(windows)]
pub fn shell() -> &'static shell::Shell {
    static S: std::sync::OnceLock<shell::Shell> = std::sync::OnceLock::new();
    S.get_or_init(|| {
        let s = shell::choose(
            &|k| std::env::var(k).ok().filter(|v| !v.is_empty()),
            &|p| Path::new(p).is_file(),
            &|name| find_program(name).map(|p| p.display().to_string()),
        );
        tracing::info!("commands run in {} ({})", s.name(), s.program);
        s
    })
}

/// Lets the PowerShell of every Windows write down where its commands are.
/// To find one it reads all modules on the computer, and in an account where
/// nobody used it yet that takes 20 seconds. It keeps what it found only if
/// it runs on for a while, which an agent's commands don't: each one would
/// begin with the same search. This one stays. It writes only once, often in
/// the middle of its search, so another one goes on from there, until one
/// finds everything written down and ends at once.
#[cfg(windows)]
pub async fn powershell_learns_its_commands() {
    // A name nobody has. Found missing at once, everything is written down.
    const LOOK: &str = "$t = [Diagnostics.Stopwatch]::StartNew(); try { tessera-looks-for-nothing } catch {}; if ($t.Elapsed.TotalSeconds -gt 3) { [Threading.Thread]::Sleep(20000); exit 3 }";
    let Some(system) = std::env::var_os("SystemRoot").map(PathBuf::from) else {
        return;
    };
    let program = system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    for _ in 0..6 {
        let mut cmd = tokio::process::Command::new(&program);
        cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", LOOK])
            .current_dir(&system)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(windows::CREATE_NO_WINDOW | windows::IDLE_PRIORITY_CLASS)
            .kill_on_drop(true);
        // With what an agent's commands get, and no more: PowerShell keeps the
        // list where one variable says, and looks where another one does.
        crate::tools::bash::withhold_env(&mut cmd);
        let Ok(mut child) = cmd.spawn() else { return };
        let ended = tokio::time::timeout(std::time::Duration::from_secs(300), child.wait()).await;
        if !matches!(ended, Ok(Ok(status)) if status.code() == Some(3)) {
            return;
        }
    }
}

/// What the model is told about the shell, on Windows only (the base
/// prompt elsewhere stays as it is).
pub fn shell_hint() -> &'static str {
    #[cfg(windows)]
    {
        shell().hint()
    }
    #[cfg(not(windows))]
    {
        ""
    }
}

/// Start a program without a console window of its own. A server started
/// at sign-in has no console, and every console program it starts would
/// otherwise open a window on the user's desktop. Nothing elsewhere.
pub fn no_window(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    #[cfg(windows)]
    cmd.creation_flags(windows::CREATE_NO_WINDOW);
    cmd
}

/// [`no_window`] for `std::process::Command`.
pub fn no_window_std(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows::CREATE_NO_WINDOW);
    }
    cmd
}

/// Agent work on Windows: no window, a process group of its own and below
/// normal priority, so it can't starve the server (what `setsid` and
/// `nice` do on Linux, where the callers' `pre_exec` does it instead).
pub fn agent_process(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    #[cfg(windows)]
    cmd.creation_flags(
        windows::CREATE_NO_WINDOW
            | windows::CREATE_NEW_PROCESS_GROUP
            | windows::BELOW_NORMAL_PRIORITY_CLASS,
    );
    cmd
}

/// What Linux says about a process in this file of `/proc`. Its name in there is cut off after 15 bytes, also in the
/// middle of a letter: that isn't clean text, and everything else in the file still counts.
#[cfg(target_os = "linux")]
pub(crate) fn proc_text(pid: impl std::fmt::Display, file: &str) -> std::io::Result<String> {
    let read = std::fs::read(format!("/proc/{pid}/{file}"))?;
    Ok(String::from_utf8_lossy(&read).into_owned())
}

/// Whether the kernel itself answers for this file of `/proc`: some containers are shown one that somebody made up.
#[cfg(target_os = "linux")]
pub(crate) fn kernels_own(file: &std::fs::File) -> bool {
    const PROC_SUPER_MAGIC: i64 = 0x9fa0;
    // SAFETY: a zeroed struct the call fills in.
    unsafe {
        let mut about: libc::statfs = std::mem::zeroed();
        libc::fstatfs(std::os::fd::AsRawFd::as_raw_fd(file), &mut about) == 0
            && about.f_type as i64 == PROC_SUPER_MAGIC
    }
}

/// Whether a program of Tessera's runs as process `pid`. A number that was
/// written down may belong to something else by now.
#[cfg(unix)]
pub fn runs_tessera(pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    if let Ok(name) = proc_text(pid, "comm") {
        return name.trim().starts_with("tessera");
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer and its size; it is filled up to what is returned.
        let len = unsafe {
            libc::proc_pidpath(
                pid as libc::c_int,
                path.as_mut_ptr().cast(),
                path.len() as u32,
            )
        };
        let path = std::ffi::OsStr::from_bytes(&path[..len.max(0) as usize]);
        Path::new(path)
            .file_name()
            .is_some_and(|name| name.as_bytes().starts_with(b"tessera"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Signal 0 checks without sending anything; EPERM means it exists.
        // SAFETY: no signal is sent.
        let there = unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
        there || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

/// Ctrl+C, the SIGTERM `kill` and service managers send, or the end of the
/// terminal it was started in (unless `nohup` told it to outlive that).
#[cfg(unix)]
pub async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    async fn came(kind: SignalKind) {
        match signal(kind) {
            Ok(mut on) => {
                on.recv().await;
            }
            Err(_) => std::future::pending().await,
        }
    }
    let closed = async {
        if ignored(libc::SIGHUP) {
            std::future::pending::<()>().await;
        }
        came(SignalKind::hangup()).await;
        let_go_of_terminal();
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = came(SignalKind::terminate()) => {}
        _ = closed => {}
    }
}

#[cfg(unix)]
fn ignored(signal: libc::c_int) -> bool {
    // SAFETY: a zeroed struct the call fills in; nothing is changed.
    unsafe {
        let mut now: libc::sigaction = std::mem::zeroed();
        libc::sigaction(signal, std::ptr::null(), &mut now) == 0
            && now.sa_sigaction == libc::SIG_IGN
    }
}

/// Nobody reads what is printed there any more, and printing it would fail.
/// (A file or a pipe it writes to instead stays.)
#[cfg(unix)]
fn let_go_of_terminal() {
    use std::os::fd::AsRawFd;
    let Ok(nowhere) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/null")
    else {
        return;
    };
    for fd in 0..=2 {
        // SAFETY: a zeroed struct the call fills in, and descriptors that are
        // this process's own.
        unsafe {
            let mut about: libc::stat = std::mem::zeroed();
            if libc::fstat(fd, &mut about) == 0 && about.st_mode & libc::S_IFMT == libc::S_IFCHR {
                libc::dup2(nowhere.as_raw_fd(), fd);
            }
        }
    }
}

/// How a child process starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start<'a> {
    /// Agent work: as [`agent_process`] says.
    Agent,
    /// Agent work for this chat (a helper's is its chat's): Linux shares the processor between the chats.
    Chat(&'a str),
    /// A helper (a browser, cloudflared): without a window, and it ends
    /// with this process however this process ends, so a crashed or stuck
    /// server leaves nothing behind that would get in the next one's way.
    Quiet,
}

/// Whether a Windows computer is kept awake for a server running in the
/// background, by the power line status Windows reports: 0 on battery, 1
/// plugged in, 255 unknown (some desktops; they have no battery to save).
pub fn stays_awake(ac_line_status: u8) -> bool {
    ac_line_status != 0
}

/// Retry a failed keep-awake request on the next poll. A failure never
/// changes the last state Windows successfully accepted.
pub fn update_awake(
    current: &mut Option<bool>,
    want: bool,
    request: impl FnOnce() -> bool,
) -> Option<bool> {
    if *current == Some(want) {
        return None;
    }
    let ok = request();
    if ok {
        *current = Some(want);
    }
    Some(ok)
}

/// Start `cmd` so that stopping it later reaches everything it started.
/// On Windows: suspended, put in a Job Object of its own, then let run, so
/// nothing it starts can slip out before the job holds it (`kill_group`
/// then ends the job). On Linux in a control group of its own, where the
/// server has any to give (`groups.rs`). Elsewhere just `spawn`.
pub fn spawn(
    cmd: &mut tokio::process::Command,
    start: Start,
) -> std::io::Result<tokio::process::Child> {
    #[cfg(windows)]
    {
        let flags = match start {
            Start::Agent | Start::Chat(_) => {
                windows::CREATE_NO_WINDOW
                    | windows::CREATE_NEW_PROCESS_GROUP
                    | windows::BELOW_NORMAL_PRIORITY_CLASS
            }
            Start::Quiet => windows::CREATE_NO_WINDOW,
        };
        let job = match start {
            Start::Agent | Start::Chat(_) => windows::Job::Agent,
            Start::Quiet => windows::Job::Helper,
        };
        windows::spawn_in_job(cmd, flags, job)
    }
    #[cfg(target_os = "linux")]
    {
        crate::groups::spawn(cmd, start)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = start;
        cmd.spawn()
    }
}

/// Interpret LockFileEx without mistaking permission or disk errors for
/// another server. ERROR_LOCK_VIOLATION is the only contention result.
pub fn windows_lock_result(result: std::io::Result<()>) -> std::io::Result<bool> {
    match result {
        Ok(()) => Ok(true),
        Err(e) if e.raw_os_error() == Some(33) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Compare Windows policy paths across slash and extended-length spellings.
/// Never use this result for filesystem operations: stripping the namespace
/// can change DOS names and long-path behavior. Case folding is conservative
/// for protected roots; callers must not fold allowed exceptions.
pub fn windows_policy_path(path: &str, fold_case: bool) -> String {
    let mut path = path.replace('\\', "/");
    if path
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("//?/UNC/") || p.eq_ignore_ascii_case("//./UNC/"))
    {
        path = format!("//{}", &path[8..]);
    } else if path.starts_with("//?/") || path.starts_with("//./") {
        path = path[4..].to_string();
    }
    if fold_case { path.to_lowercase() } else { path }
}

/// Explicit program paths use either separator on Windows. A drive-relative
/// path (`C:tools\ls.exe`) is still a path, not a name to search on PATH.
pub fn program_is_path(name: &str, windows: bool) -> bool {
    name.contains('/') || (windows && name.contains(['\\', ':']))
}

/// A program by name the way Windows finds it (`.exe`, `.cmd`, `.bat`… per
/// `PATHEXT`, through `PATH`): `npx` is `npx.cmd` there, which starting a
/// bare `npx` would miss. Elsewhere: the first match on `PATH`.
pub fn find_program(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if program_is_path(name, cfg!(windows)) || p.is_absolute() {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        windows_extensions(name, &pathext)
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&std::env::var_os("PATH")?).find_map(|dir| {
        exts.iter()
            .map(|e| dir.join(format!("{name}{e}")))
            .find(|c| c.is_file())
    })
}

/// This program's own file, as it was called when it started. Asked of the
/// system later it may be gone: an update puts another file in its place,
/// and Linux then calls the one that runs "tessera (deleted)". `main` asks
/// first, before anything can have changed.
pub fn program() -> &'static Path {
    static PROGRAM: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    PROGRAM.get_or_init(|| {
        let exe = std::env::current_exe().unwrap_or_else(|_| "tessera".into());
        canonicalize(&exe).unwrap_or(exe)
    })
}

/// The suffixes to try for `name` on Windows: none if it already has one
/// of `PATHEXT`'s, else each of them (lowercase; Windows doesn't mind).
pub fn windows_extensions(name: &str, pathext: &str) -> Vec<String> {
    let exts: Vec<String> = pathext
        .split(';')
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| e.starts_with('.') && e.len() > 1)
        .collect();
    let lower = name.to_ascii_lowercase();
    if exts.iter().any(|e| lower.ends_with(e.as_str())) {
        vec![String::new()]
    } else {
        exts
    }
}

/// A Windows path without the `\\?\` prefix `canonicalize` adds, when the
/// plain form means the same file: programs (cmd above all) and people read
/// `C:\Users\…` but not `\\?\C:\Users\…`. Other paths stay as they are.
pub fn plain_windows_path(p: &str) -> Option<String> {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        let plain = format!(r"\\{rest}");
        return safe_plain(&plain[2..]).then_some(plain);
    }
    let rest = p.strip_prefix(r"\\?\")?;
    let b = rest.as_bytes();
    let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\';
    (drive && safe_plain(&rest[3..])).then(|| rest.to_string())
}

/// Whether the parts of a path keep their meaning without `\\?\`: short
/// enough, no device names, no names ending in a dot or space (which Win32
/// would trim), no `.` or `..`.
fn safe_plain(rest: &str) -> bool {
    const DEVICES: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9", "conin$",
        "conout$",
    ];
    rest.len() < 250
        && rest.split('\\').filter(|c| !c.is_empty()).all(|c| {
            let stem = c
                .split('.')
                .next()
                .unwrap_or(c)
                .trim_end()
                .to_ascii_lowercase();
            c != "."
                && c != ".."
                && !c.ends_with('.')
                && !c.ends_with(' ')
                && !DEVICES.contains(&stem.as_str())
        })
}

/// Git Bash's spelling of a Windows path (`/c/Users/ann`) as Windows
/// writes it (`C:\Users\ann`); `None` for anything else.
pub fn git_bash_path(p: &str) -> Option<String> {
    let rest = p.strip_prefix('/')?;
    let mut chars = rest.chars();
    let drive = chars.next().filter(char::is_ascii_alphabetic)?;
    let tail = chars.as_str();
    if !(tail.is_empty() || tail.starts_with('/')) {
        return None;
    }
    Some(format!(
        "{}:\\{}",
        drive.to_ascii_uppercase(),
        tail.trim_start_matches('/').replace('/', "\\")
    ))
}

/// Whether `p` is already its own canonical form, asked of the kernel in one
/// question instead of one for each folder on the way: `Some(true)`, it is
/// there and no part of it is a link; `Some(false)`, a part is missing and
/// none before it is a link. `None`: that can't be said here (a link on the
/// way, a `..`, no right to look, an older kernel), it has to be resolved.
#[cfg(target_os = "linux")]
pub(crate) fn without_links(p: &Path) -> Option<bool> {
    use std::os::{fd::FromRawFd as _, unix::ffi::OsStrExt as _};
    #[cfg(test)]
    counted::note_here("paths resolved");
    fn ask(p: &Path) -> Option<bool> {
        let name = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
        let mut how: libc::open_how = unsafe { std::mem::zeroed() };
        how.flags = (libc::O_PATH | libc::O_CLOEXEC) as u64;
        how.resolve = libc::RESOLVE_NO_SYMLINKS;
        let fd = unsafe {
            let size = std::mem::size_of_val(&how);
            libc::syscall(libc::SYS_openat2, libc::AT_FDCWD, name.as_ptr(), &how, size)
        };
        if fd >= 0 {
            drop(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd as i32) });
            return Some(true);
        }
        // The kernel goes from left to right: a link would have ended it before.
        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT | libc::ENOTDIR) => Some(false),
            _ => None,
        }
    }
    // Not every kernel has this question (Linux 5.6), some containers refuse
    // it, and one that shows a program other folders than there are may pass
    // it on as it stands: whoever answers has to find this program's own file.
    static ANSWERED: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
        let own = std::env::current_exe().and_then(std::fs::canonicalize);
        own.is_ok_and(|own| ask(&own) == Some(true))
    });
    let parts = p.as_os_str().as_bytes().strip_prefix(b"/")?;
    let mut each = parts.split(|b| *b == b'/');
    let written_out = parts.is_empty() || each.all(|part| !matches!(part, b"" | b"." | b".."));
    (written_out && *ANSWERED).then(|| ask(p)).flatten()
}

/// `std::fs::canonicalize`, giving plain `C:\…` paths on Windows.
pub fn canonicalize(p: &Path) -> std::io::Result<PathBuf> {
    #[cfg(target_os = "linux")]
    if without_links(p) == Some(true) {
        return Ok(p.to_path_buf());
    }
    #[cfg(test)]
    counted::note("resolved by parts", p);
    let c = std::fs::canonicalize(p)?;
    #[cfg(windows)]
    if let Some(plain) = c.to_str().and_then(plain_windows_path) {
        return Ok(PathBuf::from(plain));
    }
    Ok(c)
}

/// For tests that count how often something was done.
#[cfg(test)]
pub(crate) mod counted {
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    type Asked = Vec<(&'static str, PathBuf, usize)>;
    static BELOW: parking_lot::Mutex<Asked> = parking_lot::Mutex::new(Vec::new());
    thread_local!(static HERE: RefCell<BTreeMap<&'static str, usize>> = const { RefCell::new(BTreeMap::new()) });

    pub fn note(what: &str, at: &Path) {
        for (_, _, n) in (BELOW.lock().iter_mut()).filter(|a| a.0 == what && at.starts_with(&a.1)) {
            *n += 1;
        }
    }
    /// How often at `dir` or below it, since this was asked last.
    pub fn since(what: &'static str, dir: &Path) -> usize {
        let mut all = BELOW.lock();
        if let Some((_, _, n)) = all.iter_mut().find(|a| a.0 == what && a.1 == dir) {
            return std::mem::take(n);
        }
        all.push((what, dir.into(), 0));
        0
    }

    /// The same for what the test's own thread does.
    pub fn note_here(what: &'static str) {
        let _ = HERE.try_with(|all| *all.borrow_mut().entry(what).or_default() += 1);
    }
    pub fn here(what: &str) -> usize {
        HERE.with_borrow_mut(|all| all.remove(what).unwrap_or(0))
    }
}

/// What follows the network share `remote` (`\\server\share`) in `path`,
/// compared without case, or `None` when `path` isn't on that share.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn unc_rest<'a>(path: &'a str, remote: &str) -> Option<&'a str> {
    let remote = remote.trim_end_matches('\\');
    if !remote.starts_with(r"\\") || remote.len() <= 2 {
        return None;
    }
    let head = path.get(..remote.len())?;
    let rest = &path[remote.len()..];
    (head.eq_ignore_ascii_case(remote) && (rest.is_empty() || rest.starts_with('\\')))
        .then(|| rest.trim_start_matches('\\'))
}

/// Open or start a file that was only just written. A virus scanner may still
/// hold it, which Windows says as "in use" (32, 33) or "access denied" (5):
/// tried again `times` after a `pause`, then the reason stands.
pub fn once_let_go<T>(
    times: u32,
    pause: std::time::Duration,
    mut go: impl FnMut() -> std::io::Result<T>,
) -> std::io::Result<T> {
    for _ in 0..times {
        match go() {
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) => std::thread::sleep(pause),
            other => return other,
        }
    }
    go()
}

/// Put a file or folder that is written whole in its place. On Windows whoever
/// looks at either of them just then (a virus scanner, an editor, another
/// writer) keeps it from moving: they let go in a moment.
pub fn put_in_place(from: &Path, to: &Path) -> std::io::Result<()> {
    let go = || std::fs::rename(from, to);
    if !cfg!(windows) {
        return go();
    }
    once_let_go(HELD.0, HELD.1, go)
}

/// How often, and how long after each other, to try again for that: a second.
pub(crate) const HELD: (u32, std::time::Duration) = (20, std::time::Duration::from_millis(50));

/// Quote one argument for a Windows command line the way the Microsoft C
/// runtime (and every program that parses its command line like it) reads
/// it back: unchanged unless it has spaces, tabs or quotes.
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']) {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut slashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
                out.push('"');
                slashes = 0;
                continue;
            }
            _ => {}
        }
        if c != '\\' {
            out.extend(std::iter::repeat_n('\\', slashes));
            slashes = 0;
            out.push(c);
        }
    }
    out.extend(std::iter::repeat_n('\\', slashes * 2));
    out.push('"');
    out
}

/// Split a Windows command line into arguments the way the Microsoft C
/// runtime does (for reading back the background entry Tessera wrote).
pub fn split_windows_args(line: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut have = false;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let start = i;
            while i < chars.len() && chars[i] == '\\' {
                i += 1;
            }
            let n = i - start;
            if i < chars.len() && chars[i] == '"' {
                cur.extend(std::iter::repeat_n('\\', n / 2));
                if n % 2 == 1 {
                    cur.push('"');
                    i += 1;
                }
            } else {
                cur.extend(std::iter::repeat_n('\\', n));
            }
            have = true;
            continue;
        }
        if c == '"' {
            // `""` inside quotes is a literal quote.
            if in_quotes && chars.get(i + 1) == Some(&'"') {
                cur.push('"');
                i += 2;
                continue;
            }
            in_quotes = !in_quotes;
            have = true;
            i += 1;
            continue;
        }
        if (c == ' ' || c == '\t') && !in_quotes {
            if have {
                args.push(std::mem::take(&mut cur));
                have = false;
            }
            i += 1;
            continue;
        }
        cur.push(c);
        have = true;
        i += 1;
    }
    if have {
        args.push(cur);
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder on a network share maps onto a drive whose share it is
    /// (Windows' mapped drives), without regard to case, and only at a
    /// folder boundary.
    #[test]
    fn a_share_path_maps_to_the_rest_below_its_share() {
        let share = r"\\nas\Projects";
        assert_eq!(unc_rest(r"\\nas\Projects\app\src", share), Some(r"app\src"));
        assert_eq!(unc_rest(r"\\NAS\projects\app", share), Some("app"));
        assert_eq!(unc_rest(r"\\nas\Projects", share), Some(""));
        assert_eq!(
            unc_rest(r"\\nas\Projects\app", r"\\nas\Projects\"),
            Some("app")
        );
        assert_eq!(unc_rest(r"\\nas\ProjectsOld\app", share), None);
        assert_eq!(unc_rest(r"\\other\Projects\app", share), None);
        assert_eq!(unc_rest(r"C:\Projects\app", share), None);
        assert_eq!(unc_rest(r"\\nas\Projects\app", "Z:"), None);
        assert_eq!(unc_rest(r"\\n", share), None);
    }

    #[test]
    fn windows_program_paths_are_not_searched_as_bare_names() {
        for name in [
            r".\tools\ls.exe",
            r"C:\Tools\ls.exe",
            r"~\tools\ls.exe",
            "C:ls.exe",
            "tools/ls",
        ] {
            assert!(program_is_path(name, true), "{name}");
        }
        assert!(!program_is_path("rust-analyzer", true));
        assert!(!program_is_path(r"tools\ls", false));
        assert!(!program_is_path("my:tool", false));
        assert!(program_is_path("./tools/ls", false));
    }

    #[test]
    fn failed_keep_awake_requests_retry_without_claiming_success() {
        let mut state = None;
        assert_eq!(update_awake(&mut state, true, || false), Some(false));
        assert_eq!(state, None);
        assert_eq!(update_awake(&mut state, true, || true), Some(true));
        assert_eq!(state, Some(true));
        assert_eq!(
            update_awake(&mut state, true, || panic!("already set")),
            None
        );
        assert_eq!(update_awake(&mut state, false, || false), Some(false));
        assert_eq!(state, Some(true));
        assert_eq!(update_awake(&mut state, false, || true), Some(true));
        assert_eq!(state, Some(false));
    }

    #[test]
    fn windows_lock_errors_are_not_contention() {
        assert!(windows_lock_result(Ok(())).unwrap());
        assert!(!windows_lock_result(Err(std::io::Error::from_raw_os_error(33))).unwrap());
        for code in [5, 6, 50, 112, 1117] {
            assert_eq!(
                windows_lock_result(Err(std::io::Error::from_raw_os_error(code)))
                    .unwrap_err()
                    .raw_os_error(),
                Some(code)
            );
        }
        assert!(windows_lock_result(Err(std::io::Error::other("lock failed"))).is_err());
    }

    #[test]
    fn a_server_keeps_windows_awake_unless_on_battery() {
        assert!(!stays_awake(0), "on battery: Windows sleeps as usual");
        assert!(stays_awake(1), "plugged in");
        assert!(stays_awake(255), "unknown (a desktop without a battery)");
    }

    #[test]
    fn verbatim_prefixes_come_off_only_when_safe() {
        assert_eq!(
            plain_windows_path(r"\\?\C:\Users\Ann Lee\project").as_deref(),
            Some(r"C:\Users\Ann Lee\project")
        );
        assert_eq!(
            plain_windows_path(r"\\?\UNC\nas\share\docs").as_deref(),
            Some(r"\\nas\share\docs")
        );
        assert_eq!(plain_windows_path(r"C:\already\plain"), None);
        // Names Win32 would read differently keep the prefix.
        assert_eq!(plain_windows_path(r"\\?\C:\x\nul.txt"), None);
        assert_eq!(plain_windows_path(r"\\?\C:\x\trailing."), None);
        assert_eq!(plain_windows_path(r"\\?\C:\x\space "), None);
        assert_eq!(
            plain_windows_path(&format!(r"\\?\C:\{}", "a".repeat(300))),
            None
        );
        // Volume GUID paths aren't drive paths.
        assert_eq!(plain_windows_path(r"\\?\Volume{0a1b}\folder"), None);
    }

    #[test]
    fn git_bash_paths_become_windows_paths() {
        assert_eq!(
            git_bash_path("/c/Users/Ann Lee/x.txt").as_deref(),
            Some(r"C:\Users\Ann Lee\x.txt")
        );
        assert_eq!(git_bash_path("/d").as_deref(), Some(r"D:\"));
        assert_eq!(git_bash_path("/d/").as_deref(), Some(r"D:\"));
        assert_eq!(git_bash_path("/home/ann"), None);
        assert_eq!(git_bash_path("/tmp"), None);
        assert_eq!(git_bash_path("c/x"), None);
        assert_eq!(git_bash_path(r"C:\x"), None);
    }

    #[test]
    fn extensions_follow_pathext() {
        let pathext = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1";
        assert_eq!(
            windows_extensions("npx", pathext),
            vec![".com", ".exe", ".bat", ".cmd", ".vbs", ".js", ".ps1"]
        );
        assert_eq!(windows_extensions("npx.cmd", pathext), vec![""]);
        assert_eq!(windows_extensions("Claude.EXE", pathext), vec![""]);
        assert_eq!(windows_extensions("x", ";;bad;.EXE"), vec![".exe"]);
    }

    #[test]
    fn windows_arguments_survive_a_round_trip() {
        let cases = [
            "plain",
            "",
            r"C:\Users\Ann Lee\AppData\Local\Programs\Tessera\tessera.exe",
            r#"say "hi""#,
            r"trailing\",
            r"two\\",
            r#"quote\"inside"#,
            "tab\there",
            r"\\server\share\x y",
        ];
        for c in cases {
            let line = format!("prog {} end", quote_windows_arg(c));
            let back = split_windows_args(&line);
            assert_eq!(back, vec!["prog", c, "end"], "{c:?} → {line}");
        }
        assert_eq!(quote_windows_arg("serve"), "serve");
        assert_eq!(
            quote_windows_arg(r"C:\Program Files\x"),
            r#""C:\Program Files\x""#
        );
        assert_eq!(quote_windows_arg(r"a b\"), r#""a b\\""#);
    }

    #[test]
    fn a_program_just_written_is_started_once_the_scanner_lets_go() {
        use std::{io::Error, time::Duration};
        let go = |answers: &[Option<i32>]| {
            let mut asked = 0;
            let r = once_let_go(3, Duration::ZERO, || {
                asked += 1;
                match answers.get(asked - 1).copied().flatten() {
                    Some(code) => Err(Error::from_raw_os_error(code)),
                    None => Ok(()),
                }
            });
            (r.map_err(|e| e.raw_os_error()), asked)
        };
        assert_eq!(go(&[None]), (Ok(()), 1));
        assert_eq!(go(&[Some(32), Some(5)]), (Ok(()), 3));
        // Held for good: the reason, in the end.
        assert_eq!(go(&[Some(32); 9]), (Err(Some(32)), 4));
        // Found to be a virus, or not there: no use in asking again.
        assert_eq!(go(&[Some(225)]), (Err(Some(225)), 1));
        assert_eq!(go(&[Some(2)]), (Err(Some(2)), 1));
    }

    #[test]
    fn command_lines_split_like_windows_does() {
        assert_eq!(
            split_windows_args(
                r#""C:\Program Files\T\tessera-service.exe" --log "C:\a b\server.log" serve --bind 127.0.0.1:7878"#
            ),
            vec![
                r"C:\Program Files\T\tessera-service.exe",
                "--log",
                r"C:\a b\server.log",
                "serve",
                "--bind",
                "127.0.0.1:7878"
            ]
        );
        assert_eq!(split_windows_args(r#"a "" b"#), vec!["a", "", "b"]);
        assert_eq!(split_windows_args(r#""a""b""#), vec![r#"a"b"#]);
    }
}
