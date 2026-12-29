//! Bound private speech subprocesses, including their pipes and descendants.
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use super::Failure;

pub(super) const AUDIO_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const AUDIO_SECONDS: f64 = 120.0;
pub(super) const UNPACK_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub time: Duration,
    pub output: usize,
    pub memory: u64,
    pub files: u64,
    pub preparation: bool,
}
impl Limits {
    pub fn engine(time: Duration) -> Self {
        Self {
            time,
            output: 256 * 1024,
            memory: 2 * 1024 * 1024 * 1024,
            files: AUDIO_BYTES * 2,
            preparation: false,
        }
    }
}

struct Tree {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    job: crate::platform::windows::TreeJob,
}
impl Drop for Tree {
    fn drop(&mut self) {
        #[cfg(unix)]
        // SAFETY: our own child's dedicated process group, never another job.
        unsafe {
            libc::kill(-(self.pid as i32), libc::SIGKILL);
        }
        #[cfg(windows)]
        self.job.end();
    }
}

async fn bounded(mut pipe: impl AsyncRead + Unpin, cap: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            return Ok(bytes);
        }
        if bytes.len().saturating_add(n) > cap {
            return Err(std::io::Error::other(
                "speech engine output is larger than allowed",
            ));
        }
        bytes.extend_from_slice(&buf[..n]);
    }
}

pub(super) fn check_files(
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> std::io::Result<()> {
    let used = folder_bytes(tmp, &mut 4096)?;
    check(used).map_err(std::io::Error::other)?;
    if used > limits.files {
        return Err(std::io::Error::other(
            "speech engine files are larger than allowed",
        ));
    }
    Ok(())
}

pub(super) async fn watch_files(
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> std::io::Error {
    let mut interval = tokio::time::interval(Duration::from_millis(50));
    loop {
        interval.tick().await;
        if let Err(error) = check_files(tmp, limits, check) {
            return error;
        }
    }
}

pub(super) struct Child {
    tree: Option<Tree>,
    pub process: tokio::process::Child,
    #[cfg(test)]
    exit: Option<tokio::sync::oneshot::Receiver<()>>,
}

/// Watches a resident worker's scratch folder while it lives (see
/// [`watch_scratch`]); dropping it ends the watch.
pub(super) struct Watch(tokio::task::AbortHandle);

impl Drop for Watch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Everything a resident worker writes into `dir` together, at most `most`
/// bytes: each file has its own limit already, but a caller of the worker
/// could upload one file after another. Past that the worker is stopped,
/// and with it the folder; a fresh one starts when it is next needed. The
/// worker is stopped through a handle on that very process (a pidfd), so a
/// number the system reused for another program is never hit.
#[cfg(target_os = "linux")]
pub(super) fn watch_scratch(child: &Child, dir: &Path, most: u64) -> Option<Watch> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let pid = child.process.id()?;
    // SAFETY: a plain system call about our own child, not yet collected.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
    if fd < 0 {
        return None;
    }
    // SAFETY: a new descriptor that nothing else owns.
    let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    let dir = dir.to_owned();
    let task = tokio::spawn(async move {
        let mut look = tokio::time::interval(Duration::from_millis(250));
        loop {
            look.tick().await;
            if folder_bytes(&dir, &mut 4096).is_ok_and(|used| used <= most) {
                continue;
            }
            // SAFETY: a signal through our own process handle.
            unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd.as_raw_fd(),
                    libc::SIGKILL,
                    std::ptr::null::<libc::siginfo_t>(),
                    0u32,
                );
            }
            return;
        }
    });
    Some(Watch(task.abort_handle()))
}

impl Child {
    #[cfg(all(test, target_os = "linux"))]
    pub(super) fn hold_exit(&mut self) -> tokio::sync::oneshot::Sender<()> {
        let (send, receive) = tokio::sync::oneshot::channel();
        self.exit = Some(receive);
        send
    }

    /// Consume the child so even a cancelled stop can't leave it in a slot.
    /// Normally exit is immediate. A stalled exit belongs to a reaper, not
    /// the next phrase waiting for this worker's slot.
    pub async fn stop(mut self) -> Option<std::process::ExitStatus> {
        self.tree.take();
        let _ = self.process.start_kill();
        let mut exit = Box::pin(async move {
            #[cfg(test)]
            if let Some(exit) = self.exit {
                let _ = exit.await;
            }
            self.process.wait().await.ok()
        });
        match tokio::time::timeout(Duration::from_millis(200), &mut exit).await {
            Ok(status) => status,
            Err(_) => {
                tokio::spawn(exit);
                None
            }
        }
    }
}
fn folder_bytes(path: &Path, remaining: &mut usize) -> std::io::Result<u64> {
    let mut size = 0u64;
    for entry in std::fs::read_dir(path)? {
        if *remaining == 0 {
            return Err(std::io::Error::other("too many speech engine files"));
        }
        *remaining -= 1;
        let entry = entry?;
        let meta = entry.path().symlink_metadata()?;
        size = size.saturating_add(if meta.is_dir() {
            folder_bytes(&entry.path(), remaining)?
        } else {
            meta.len()
        });
    }
    Ok(size)
}

pub(super) async fn run(
    bin: &Path,
    args: &[String],
    stdin: Option<String>,
    tmp: &Path,
    limits: Limits,
) -> Result<Vec<u8>, Failure> {
    run_checked(bin, args, stdin, tmp, limits, &|used| {
        super::space::admit(
            super::space::available(tmp)?,
            limits.files.saturating_sub(used),
        )
    })
    .await
}

pub(super) async fn spawn(
    bin: &Path,
    args: &[String],
    tmp: &Path,
    limits: Limits,
    input: bool,
    warm: bool,
) -> Result<Child, Failure> {
    spawn_with(bin, args, tmp, limits, input, warm, Extra::default()).await
}

/// What a resident engine may need beyond the shared rules (`pocket.rs`).
#[derive(Default, Clone, Copy)]
pub(super) struct Extra<'a> {
    /// Set after the environment is cleared.
    pub env: &'a [(&'a str, &'a str)],
    /// A resident engine whose start line the caller reads, then drains.
    pub stderr: bool,
    /// Linux: the engine can't open connections (it only listens).
    #[cfg_attr(
        not(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )),
        allow(dead_code)
    )]
    pub no_outgoing: bool,
    /// Linux: the only files the engine may open (Landlock). Without
    /// Landlock on this computer the engine isn't started.
    #[cfg_attr(
        not(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )),
        allow(dead_code)
    )]
    pub files: Option<Files<'a>>,
}

/// The files of an engine that is confined to them: it may run `program`,
/// read `read` (single files) and the system's shared libraries, and read
/// and write beneath `write` (folders). Nothing else opens.
#[derive(Clone, Copy)]
#[cfg_attr(
    not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )),
    allow(dead_code)
)]
pub(super) struct Files<'a> {
    pub program: &'a Path,
    pub read: &'a [&'a Path],
    pub write: &'a [&'a Path],
}

/// Whether this computer can confine an engine to its files.
pub(super) fn can_confine() -> bool {
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    {
        confine::abi() >= 1
    }
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )))]
    false
}

/// Processor seconds the process `pid` has used so far, where the system
/// says (Linux).
pub(super) fn cpu_seconds(pid: u32) -> Option<f64> {
    #[cfg(target_os = "linux")]
    {
        let stat = crate::platform::proc_text(pid, "stat").ok()?;
        // After the name (which may hold anything): state, then numbers;
        // user and system time are the 12th and 13th of those.
        let mut rest = stat.rsplit_once(')')?.1.split_whitespace().skip(11);
        let ticks = rest.next()?.parse::<f64>().ok()? + rest.next()?.parse::<f64>().ok()?;
        // SAFETY: a plain query of a system constant.
        let per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        (per_second > 0).then_some(ticks / per_second as f64)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

/// Landlock for an engine Tessera runs but didn't write: the rules are
/// prepared here (every path opened before the engine exists) and entered
/// between fork and exec, so the engine never runs without them.
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod confine {
    use super::Files;
    use std::io::{Error, Read as _, Result};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    const EXECUTE: u64 = 1;
    const WRITE_FILE: u64 = 1 << 1;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    /// Removing and making entries of every kind.
    const CHANGE: u64 = 0b1_1111_1111 << 4;
    const REFER: u64 = 1 << 13;
    const TRUNCATE: u64 = 1 << 14;
    const RULE_PATH_BENEATH: libc::c_int = 1;
    /// Where a system keeps the shared libraries every program loads.
    const SYSTEM: [&str; 4] = ["/usr/lib", "/usr/lib64", "/lib", "/lib64"];

    #[repr(C, packed)]
    struct PathBeneath {
        allowed_access: u64,
        parent_fd: i32,
    }

    pub(super) struct Rules {
        handled: u64,
        allow: Vec<(OwnedFd, u64)>,
    }

    /// The Landlock version of this kernel; below 1 there is none.
    pub(super) fn abi() -> i64 {
        // SAFETY: the documented version query; no pointer is read.
        unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<u8>(),
                0usize,
                1u32,
            )
        }
    }

    fn open(path: &Path) -> Result<OwnedFd> {
        let path = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(Error::other)?;
        // SAFETY: a NUL-terminated path; the descriptor is ours alone.
        let fd = unsafe { libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: just opened, owned by nobody else.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// What the system must run to run `program`: the loader an ELF
    /// program names, or the interpreter in a script's first line.
    pub(super) fn loader(program: &Path) -> Option<PathBuf> {
        let mut head = Vec::new();
        std::fs::File::open(program)
            .ok()?
            .take(64 * 1024)
            .read_to_end(&mut head)
            .ok()?;
        if let Some(line) = head.strip_prefix(b"#!") {
            let line = line.split(|b| *b == b'\n').next()?;
            let name = std::str::from_utf8(line).ok()?.split_whitespace().next()?;
            return Some(PathBuf::from(name));
        }
        // 64-bit little-endian ELF: find the PT_INTERP program header.
        if head.get(..6)? != b"\x7fELF\x02\x01" {
            return None;
        }
        let u16_at = |at: usize| Some(u16::from_le_bytes(head.get(at..at + 2)?.try_into().ok()?));
        let u64_at = |at: usize| Some(u64::from_le_bytes(head.get(at..at + 8)?.try_into().ok()?));
        let (table, size, count) = (
            u64_at(0x20)? as usize,
            u16_at(0x36)? as usize,
            u16_at(0x38)?,
        );
        for i in 0..count as usize {
            let at = table.checked_add(i.checked_mul(size)?)?;
            if head.get(at..at + 4)? == 3u32.to_le_bytes() {
                let (from, len) = (u64_at(at + 8)? as usize, u64_at(at + 0x20)? as usize);
                let name = head.get(from..from.checked_add(len)?)?;
                let name = name.split(|b| *b == 0).next()?;
                return Some(PathBuf::from(std::ffi::OsStr::from_bytes(name)));
            }
        }
        None
    }

    impl Rules {
        pub(super) fn new(files: &Files<'_>) -> Result<Self> {
            let abi = abi();
            if abi < 1 {
                return Err(Error::other("this computer has no Landlock"));
            }
            let mut write = WRITE_FILE | CHANGE;
            if abi >= 2 {
                write |= REFER;
            }
            if abi >= 3 {
                write |= TRUNCATE;
            }
            let mut allow = vec![(open(files.program)?, READ_FILE | EXECUTE)];
            // The system runs the program's loader, not the program alone
            // (and for a script its interpreter, and that one's loader).
            let mut next = loader(files.program);
            for _ in 0..3 {
                let Some(needed) = next else { break };
                allow.push((open(&needed)?, READ_FILE | EXECUTE));
                next = loader(&needed);
            }
            for file in files.read {
                allow.push((open(file)?, READ_FILE));
            }
            for folder in files.write {
                allow.push((open(folder)?, READ_FILE | READ_DIR | write));
            }
            // Shared libraries (and nothing a person keeps): readable, not
            // runnable as programs.
            for folder in SYSTEM {
                if let Ok(fd) = open(Path::new(folder)) {
                    allow.push((fd, READ_FILE | READ_DIR));
                }
            }
            if let Ok(fd) = open(Path::new("/etc/ld.so.cache")) {
                allow.push((fd, READ_FILE));
            }
            Ok(Self {
                handled: EXECUTE | READ_FILE | READ_DIR | write,
                allow,
            })
        }

        /// Enter the rules in the calling process, for good.
        ///
        /// # Safety
        /// Async-signal-safe: system calls only, nothing is allocated. For
        /// the child between fork and exec.
        pub(super) unsafe fn enter(&self) -> Result<()> {
            unsafe {
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    return Err(Error::last_os_error());
                }
                let rules = libc::syscall(
                    libc::SYS_landlock_create_ruleset,
                    &self.handled as *const u64,
                    std::mem::size_of::<u64>(),
                    0u32,
                ) as i32;
                if rules < 0 {
                    return Err(Error::last_os_error());
                }
                for (fd, access) in &self.allow {
                    let rule = PathBeneath {
                        allowed_access: *access,
                        parent_fd: fd.as_raw_fd(),
                    };
                    if libc::syscall(
                        libc::SYS_landlock_add_rule,
                        rules,
                        RULE_PATH_BENEATH,
                        &rule as *const PathBeneath,
                        0u32,
                    ) != 0
                    {
                        return Err(Error::last_os_error());
                    }
                }
                if libc::syscall(libc::SYS_landlock_restrict_self, rules, 0u32) != 0 {
                    return Err(Error::last_os_error());
                }
                libc::close(rules);
                Ok(())
            }
        }
    }
}

/// For an engine that only answers on its own listening socket: nothing
/// leaves through it. Refused are `connect`, io_uring (which would bypass
/// the filter), every socket that isn't a plain stream socket (protocol 0
/// or TCP: a datagram socket sends to any address without connecting, and
/// so may an SCTP stream socket where that module loads) and sending with
/// fast open (a TCP socket's way to send without `connect`).
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn no_outgoing_filter() -> (Vec<libc::sock_filter>, [usize; 2]) {
    const fn ins(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }
    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xc000003e;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xc00000b7;
    const LOAD: u16 = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
    const AND: u16 = (libc::BPF_ALU | libc::BPF_AND | libc::BPF_K) as u16;
    const EQ: u16 = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
    const GE: u16 = (libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K) as u16;
    const ANY: u16 = (libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K) as u16;
    const RET: u16 = (libc::BPF_RET | libc::BPF_K) as u16;
    const ALLOW: u32 = libc::SECCOMP_RET_ALLOW;
    let deny = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    // The low half of a system call's argument (little-endian on both).
    const fn arg(n: u32) -> u32 {
        16 + 8 * n
    }
    let mut rules = vec![
        ins(LOAD, 0, 0, 4), // seccomp_data.arch
        ins(EQ, 1, 0, ARCH),
        ins(RET, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        ins(LOAD, 0, 0, 0),         // seccomp_data.nr
        ins(GE, 0, 1, 0x4000_0000), // No alternate syscall ABI.
        ins(RET, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        ins(EQ, 0, 1, libc::SYS_connect as u32),
        ins(RET, 0, 0, deny),
        ins(EQ, 0, 1, libc::SYS_io_uring_setup as u32),
        ins(RET, 0, 0, deny),
        // socket(family, type, protocol): the type without its flag bits
        // must be a stream, the protocol the family's own (0) or TCP.
        ins(EQ, 0, 9, libc::SYS_socket as u32),
        ins(LOAD, 0, 0, arg(1)),
        ins(AND, 0, 0, 0xf),
        ins(EQ, 1, 0, libc::SOCK_STREAM as u32),
        ins(RET, 0, 0, deny),
        ins(LOAD, 0, 0, arg(2)),
        ins(EQ, 2, 0, 0),
        ins(EQ, 1, 0, libc::IPPROTO_TCP as u32),
        ins(RET, 0, 0, deny),
        ins(RET, 0, 0, ALLOW),
    ];
    // The flags argument of each way to send.
    for (call, flags) in [
        (libc::SYS_sendto, 3),
        (libc::SYS_sendmsg, 2),
        (libc::SYS_sendmmsg, 3),
    ] {
        rules.extend([
            ins(EQ, 0, 4, call as u32),
            ins(LOAD, 0, 0, arg(flags)),
            ins(ANY, 0, 1, libc::MSG_FASTOPEN as u32),
            ins(RET, 0, 0, deny),
            ins(RET, 0, 0, ALLOW),
        ]);
    }
    // The worker's own process number is set in once it exists.
    let own = crate::sandbox::speech::never_rules(&mut rules, 0);
    rules.push(ins(RET, 0, 0, ALLOW));
    (rules, own)
}

/// Resident workers are all started from one thread that lives as long as
/// the server. `PR_SET_PDEATHSIG` is tied to the thread that started the
/// child, not to the process: started from a runtime thread, a worker was
/// killed whenever that thread later ended (a store call hands the thread's
/// work to another one, and the idle thread ends ten seconds later).
///
/// All resident starts, including the live decoder, await the same
/// one-shot for at most [`resident::WAIT`]. If the caller has gone away
/// when the start completes, the starter stops the program itself.
#[cfg(target_os = "linux")]
mod resident {
    use std::sync::mpsc;
    use std::time::Duration;
    use tokio::process::{Child, Command};
    use tokio::sync::oneshot;

    type Started = std::io::Result<Child>;
    type Job = (Command, tokio::runtime::Handle, oneshot::Sender<Started>);

    /// Starting a program takes milliseconds; this is for a stuck system.
    pub(super) const WAIT: Duration = Duration::from_secs(10);

    static STARTER: parking_lot::Mutex<Option<mpsc::Sender<Job>>> = parking_lot::Mutex::new(None);

    fn starter() -> std::io::Result<mpsc::Sender<Job>> {
        let (jobs, waiting) = mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("voice-workers".into())
            .spawn(move || {
                for (mut cmd, runtime, started) in waiting {
                    // The child is watched by the runtime that asked for it.
                    let _context = runtime.enter();
                    if let Err(Ok(child)) = started.send(cmd.spawn()) {
                        end(child);
                    }
                }
            })?;
        Ok(jobs)
    }

    /// A program nobody waits for: it and anything it started (its own
    /// process group) end now; the runtime collects it.
    fn end(mut child: Child) {
        if let Some(pid) = child.id() {
            // SAFETY: the dedicated process group of a child just started.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = child.start_kill();
    }

    /// A start asked of the long-lived thread.
    pub(super) struct Pending(oneshot::Receiver<Started>);

    impl Pending {
        pub async fn wait(self) -> Started {
            match tokio::time::timeout(WAIT, self.0).await {
                Ok(Ok(started)) => started,
                Ok(Err(_)) => Err(std::io::Error::other("the worker thread ended")),
                Err(_) => Err(std::io::Error::other("the worker thread didn't answer")),
            }
        }
    }

    /// Ask the long-lived thread to start `cmd`. Needs a runtime, as
    /// `Command::spawn` does.
    pub(super) fn spawn(cmd: Command) -> std::io::Result<Pending> {
        let runtime = tokio::runtime::Handle::try_current().map_err(std::io::Error::other)?;
        let (started, result) = oneshot::channel();
        let mut job = (cmd, runtime, started);
        let mut slot = STARTER.lock();
        // A thread that is gone (it can't be: it only starts programs) is
        // replaced once rather than failing every voice from then on.
        for _ in 0..2 {
            let jobs = match slot.as_ref() {
                Some(jobs) => jobs.clone(),
                None => slot.insert(starter()?).clone(),
            };
            match jobs.send(job) {
                Ok(()) => return Ok(Pending(result)),
                Err(mpsc::SendError(back)) => {
                    job = back;
                    *slot = None;
                }
            }
        }
        Err(std::io::Error::other("can't start the worker thread"))
    }
}

/// How a speech program that runs in the folder `here` is told of `path`. On
/// Windows most of them take their arguments in the system's own 8-bit
/// letters and end at once below a folder called `Zoë`. All they read and
/// write is in the voice folder, as `here` is, so the way there from `here`
/// has only Tessera's own names in it.
pub(super) fn told(here: &Path, path: &Path) -> String {
    let way = if cfg!(windows) { way(here, path) } else { None };
    way.as_deref()
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned()
}

/// The way from the folder `here` to `path`, both written from the root;
/// `None` where there is none (another drive).
pub(super) fn way(here: &Path, path: &Path) -> Option<PathBuf> {
    let shared = here
        .components()
        .zip(path.components())
        .take_while(|(a, b)| a == b)
        .count();
    let up = here.components().count() - shared;
    (shared > 0).then(|| {
        let way: PathBuf = std::iter::repeat_n(Component::ParentDir, up)
            .chain(path.components().skip(shared))
            .collect();
        // (An empty name means no folder to anybody, not this one.)
        if way.as_os_str().is_empty() {
            ".".into()
        } else {
            way
        }
    })
}

/// The addresses the stacks of a speech program's threads take, used or not:
/// 8 MB each, for two threads on every processor this computer has.
#[cfg(unix)]
pub(super) fn stacks() -> u64 {
    // SAFETY: a plain query of a system constant.
    let processors = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_CONF) };
    processors.max(1) as u64 * 16 * 1024 * 1024
}

/// Start a speech program under the shared rules (`warm`: a resident
/// worker, started from the long-lived thread).
pub(super) async fn spawn_with(
    bin: &Path,
    args: &[String],
    tmp: &Path,
    limits: Limits,
    input: bool,
    warm: bool,
    extra: Extra<'_>,
) -> Result<Child, Failure> {
    use std::process::Stdio;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args)
        .current_dir(tmp)
        .env_clear()
        .env("TMPDIR", tmp)
        .env("TMP", tmp)
        .env("TEMP", tmp)
        // glibc sets addresses aside for every thread, 64 MB each: Piper,
        // which starts two threads for each processor core, ran out of them
        // on a computer with 16. The limit is there for the memory.
        .env("MALLOC_ARENA_MAX", "2")
        .envs(extra.env.iter().copied())
        .stdin(if input { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        // Never propagate engine diagnostics; they can contain private words.
        .stderr(if warm && !extra.stderr {
            Stdio::null()
        } else {
            Stdio::piped()
        })
        .kill_on_drop(true);
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    let mut filter = extra.no_outgoing.then(no_outgoing_filter);
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    let rules = match &extra.files {
        Some(files) => Some(confine::Rules::new(files).map_err(|e| {
            Failure::NotReady(format!("the engine can't be confined to its files: {e}"))
        })?),
        None => None,
    };
    #[cfg(unix)]
    {
        cmd.process_group(0);
        #[cfg(target_os = "linux")]
        let parent = std::process::id() as libc::pid_t;
        let stacks = stacks();
        // SAFETY: async-signal-safe calls only between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                #[cfg(target_os = "linux")]
                if warm {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    // Close the race if the server died between fork and prctl.
                    if libc::getppid() != parent {
                        return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                    }
                }
                crate::tools::bash::yield_to_server();
                if limits.preparation {
                    super::prepare::idle_priority();
                }
                for (resource, value) in [
                    (libc::RLIMIT_AS, limits.memory + stacks),
                    (libc::RLIMIT_FSIZE, limits.files),
                    (libc::RLIMIT_CPU, limits.time.as_secs().max(1)),
                    (libc::RLIMIT_CORE, 0),
                ] {
                    let limit = libc::rlimit {
                        rlim_cur: value as _,
                        rlim_max: value as _,
                    };
                    // (macOS refuses every limit on memory.)
                    if libc::setrlimit(resource, &limit) != 0
                        && !(cfg!(target_os = "macos") && resource == libc::RLIMIT_AS)
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                #[cfg(all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                ))]
                if let Some(rules) = &rules {
                    rules.enter()?;
                }
                #[cfg(all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                ))]
                if let Some((rules, own)) = &mut filter {
                    // Signals to itself only (written in place: no
                    // allocation between fork and exec).
                    let me = libc::getpid() as u32;
                    for at in *own {
                        rules[at].k = me;
                    }
                    if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    let program = libc::sock_fprog {
                        len: rules.len() as u16,
                        filter: rules.as_ptr().cast_mut(),
                    };
                    if libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    for k in ["SystemRoot", "windir"] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    #[cfg(windows)]
    let child = crate::platform::windows::spawn_in_job(
        &mut cmd,
        crate::platform::windows::CREATE_NO_WINDOW
            | if limits.preparation {
                windows_sys::Win32::System::Threading::IDLE_PRIORITY_CLASS
            } else {
                crate::platform::windows::BELOW_NORMAL_PRIORITY_CLASS
            },
        crate::platform::windows::Job::Voice {
            memory: limits.memory as usize,
        },
    );
    #[cfg(target_os = "linux")]
    if warm {
        let pending = resident::spawn(cmd).map_err(|e| started_not(bin, e))?;
        return adopt(bin, pending.wait().await);
    }
    #[cfg(not(windows))]
    let child = cmd.spawn();
    adopt(bin, child)
}

fn started_not(bin: &Path, e: std::io::Error) -> Failure {
    broke(bin, "didn't start", &e.to_string())
}

/// A speech program that let the person down: what they can do with that is
/// said to them, the program's name and how it ended to the log.
fn broke(bin: &Path, how: &str, why: &str) -> Failure {
    let name = bin.file_name().unwrap_or_default().to_string_lossy();
    tracing::warn!("{name} {how}: {why}");
    let what = match &name {
        n if n.starts_with("piper") => "The voice",
        n if n.starts_with("whisper") => "Dictation",
        _ => "It",
    };
    Failure::Failed(format!("{what} {how}. Try again."))
}

/// The started program, with its process tree (or job) to end it by.
fn adopt(bin: &Path, child: std::io::Result<tokio::process::Child>) -> Result<Child, Failure> {
    let child = child.map_err(|e| started_not(bin, e))?;
    let pid = child
        .id()
        .ok_or_else(|| Failure::Failed("speech engine has no process id".into()))?;
    let tree = Tree {
        #[cfg(unix)]
        pid,
        #[cfg(windows)]
        job: crate::platform::windows::take_job(pid)
            .ok_or_else(|| Failure::Failed("speech engine has no Windows job".into()))?,
    };
    Ok(Child {
        tree: Some(tree),
        process: child,
        #[cfg(test)]
        exit: None,
    })
}

pub(super) async fn run_checked(
    bin: &Path,
    args: &[String],
    stdin: Option<String>,
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> Result<Vec<u8>, Failure> {
    check(0).map_err(Failure::Failed)?;
    let started = tokio::time::Instant::now();
    let mut child = spawn(bin, args, tmp, limits, stdin.is_some(), false).await?;
    let mut input = child.process.stdin.take();
    let stdout = child.process.stdout.take().expect("piped stdout");
    let stderr = child.process.stderr.take().expect("piped stderr");

    let work = async {
        tokio::try_join!(
            async {
                if let (Some(text), Some(input)) = (stdin, input.as_mut()) {
                    input.write_all(text.as_bytes()).await?;
                }
                drop(input);
                Ok::<_, std::io::Error>(())
            },
            bounded(stdout, limits.output),
            async {
                bounded(stderr, limits.output.min(64 * 1024))
                    .await
                    .map(drop)
            },
            child.process.wait(),
        )
    };
    // One absolute deadline covers stdin, stdout drainage and exit.
    let result = tokio::time::timeout_at(started + limits.time, async {
        tokio::select! { out = work => out, bad = watch_files(tmp, limits, check) => Err(bad) }
    })
    .await;
    child.tree.take(); // also stops descendants after an otherwise successful exit
    if !matches!(&result, Ok(Ok(_))) {
        child.stop().await;
    }
    let (_, out, (), status) = result
        .map_err(|_| {
            let limit = format!("over {} ms", limits.time.as_millis());
            broke(bin, "took too long", &limit)
        })?
        .map_err(|e| match e.raw_os_error() {
            Some(_) => broke(bin, "stopped", &e.to_string()),
            // Words of our own: too large, too little space.
            None => Failure::Failed(e.to_string()),
        })?;
    check_files(tmp, limits, check)
        .map_err(|e| Failure::Failed(format!("can't check speech engine files: {e}")))?;
    if !status.success() {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt as _;
            if status.signal() == Some(libc::SIGILL) {
                // A build can require CPU features this machine lacks. Use the
                // OS signal, not the engine's potentially sensitive stderr.
                let name = bin.file_name().unwrap_or_default().to_string_lossy();
                return Err(Failure::Failed(format!(
                    "{name} stopped: Illegal instruction (this build may require CPU features unavailable here)"
                )));
            }
        }
        return Err(broke(bin, "stopped", &status.to_string()));
    }
    Ok(out)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    async fn sleeper(dir: &Path) -> Child {
        let sleep = super::super::which("sleep").expect("sleep for the worker fixture");
        spawn(
            &sleep,
            &["60".into()],
            dir,
            Limits::engine(Duration::from_secs(60)),
            false,
            true,
        )
        .await
        .unwrap()
    }

    /// A program whose start takes `ms` (between fork and exec) and then
    /// runs `script` in a shell.
    fn slow_start(ms: i64, script: &str) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.args(["-c", script]).process_group(0);
        // SAFETY: nanosleep only, between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                let wait = libc::timespec {
                    tv_sec: 0,
                    tv_nsec: ms * 1_000_000,
                };
                libc::nanosleep(&wait, std::ptr::null_mut());
                Ok(())
            });
        }
        cmd
    }

    impl crate::voice::Voice {
        pub(crate) fn delay_starter(&self) {
            drop(resident::spawn(slow_start(250, "exit 0")).unwrap());
        }
    }

    /// The kernel ends a child that asked to die with its parent when the
    /// thread that started it ends. A resident worker must not depend on
    /// which thread happened to start it.
    #[test]
    fn a_resident_worker_outlives_the_thread_that_asked_for_it() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let handle = runtime.handle().clone();
        let path = dir.path().to_owned();
        let mut child = std::thread::spawn(move || handle.block_on(sleeper(&path)))
            .join()
            .unwrap();
        // The asking thread has ended.
        std::thread::sleep(Duration::from_millis(300));
        let ended = child.process.try_wait().unwrap();
        runtime.block_on(child.stop());
        assert_eq!(ended, None, "the worker was ended with the thread");
    }

    /// A worker that is slow to start holds up nothing else: the caller
    /// awaits the starter thread, and the runtime (one thread here) goes on.
    #[test]
    fn waiting_for_the_starter_leaves_the_runtime_free() {
        use std::sync::atomic::{AtomicU32, Ordering};
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let ticks = std::sync::Arc::new(AtomicU32::new(0));
            let counted = ticks.clone();
            let ticker = tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    counted.fetch_add(1, Ordering::Relaxed);
                }
            });
            tokio::task::yield_now().await;
            let mut cmd = slow_start(600, "exec sleep 5");
            cmd.kill_on_drop(true);
            let child = resident::spawn(cmd).unwrap().wait().await;
            let n = ticks.load(Ordering::Relaxed);
            ticker.abort();
            assert!(child.is_ok());
            drop(child);
            assert!(
                n >= 10,
                "the runtime stood still while a worker started ({n} ticks)"
            );
        });
    }

    /// A worker may keep only so much in its scratch folder at once: file
    /// by file under each file's limit, it is still stopped past the total.
    #[test]
    fn a_worker_that_fills_its_folder_is_stopped() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        runtime.block_on(async {
            let sleep = super::super::which("sleep").unwrap();
            let limits = Limits::engine(Duration::from_secs(60));
            let mut child = spawn(&sleep, &["60".into()], dir.path(), limits, false, true)
                .await
                .unwrap();
            let _watch = watch_scratch(&child, dir.path(), 1_000_000).unwrap();
            std::fs::write(dir.path().join("one"), vec![0u8; 600_000]).unwrap();
            tokio::time::sleep(Duration::from_millis(700)).await;
            assert!(
                child.process.try_wait().unwrap().is_none(),
                "stopped while within its limit"
            );
            std::fs::write(dir.path().join("two"), vec![0u8; 600_000]).unwrap();
            let ended = tokio::time::timeout(Duration::from_secs(3), child.process.wait()).await;
            assert!(
                ended.is_ok(),
                "a worker past its folder's limit kept running"
            );
            child.stop().await;
        });
    }

    /// A caller that goes away while its worker starts leaves nothing
    /// running: the program and what it started end at once.
    #[test]
    fn a_start_nobody_waits_for_any_more_leaves_nothing_running() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        runtime.block_on(async {
            // What it starts writes the mark a moment after it runs.
            let script = format!("(sleep 0.3; touch '{}') & wait", marker.display());
            let pending = resident::spawn(slow_start(300, &script)).unwrap();
            drop(pending);
            tokio::time::sleep(Duration::from_millis(1_500)).await;
        });
        assert!(
            !marker.exists(),
            "a start nobody waited for went on running"
        );
    }

    /// The server's own case: a store call (`block_in_place`) hands the
    /// runtime thread's work to another thread; the old one idles in the
    /// blocking pool and ends (here after 100 ms; the server's default is
    /// ten seconds).
    #[test]
    fn a_resident_worker_survives_a_store_call_on_its_runtime_thread() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_keep_alive(Duration::from_millis(100))
            .enable_all()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_owned();
        let (ended, child) = runtime.block_on(async move {
            let mut child = tokio::spawn(async move {
                tokio::task::block_in_place(|| std::thread::sleep(Duration::from_millis(20)));
                let sleep = super::super::which("sleep").unwrap();
                let limits = Limits::engine(Duration::from_secs(60));
                spawn(&sleep, &["60".into()], &path, limits, false, true)
                    .await
                    .unwrap()
            })
            .await
            .unwrap();
            tokio::time::sleep(Duration::from_millis(1_500)).await;
            (child.process.try_wait().unwrap(), child)
        });
        runtime.block_on(child.stop());
        assert_eq!(ended, None, "the worker was ended by a store call");
    }
}
