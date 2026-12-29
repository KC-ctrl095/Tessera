//! Stopping everything a command started, on Linux.
//!
//! A command with a group of its own (`groups.rs`) is stopped as a whole: the kernel knows what is in it. What left
//! the group, and everything where there are no groups, is reached through retained process handles, as best it can.
//! There, numeric pid/start-tick tuples never authorize the handle-backed path.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::Stopped;
use super::watch::{self, Table};
use crate::groups::Group;
use crate::platform::proc_text;

#[cfg(test)]
#[derive(Default)]
pub(super) struct ProcReads {
    pub(super) scans: usize,
    pub(super) stats: HashMap<i32, usize>,
    pub(super) markers: HashMap<i32, usize>,
}
#[cfg(test)]
std::thread_local! {
    pub(super) static PROC_READS: std::cell::RefCell<ProcReads> = std::cell::RefCell::default();
}
pub(super) struct Proc {
    pub(super) ppid: i32,
    /// Its process group.
    pub(super) group: i32,
    pub(super) start: u64,
}

/// Only ENOENT/ESRCH mean disappearance. Permission, fd exhaustion and malformed
/// proc data are uncertainty, never evidence that a process was checked/gone.
fn proc_read<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => Ok(None),
        Err(error) => Err(error),
    }
}
/// Something couldn't be checked, so that the end of everything can't be promised. What, for the log.
#[track_caller]
fn unsure(incomplete: &mut bool, why: impl std::fmt::Display) {
    let line = std::panic::Location::caller().line();
    tracing::debug!("cleanup can't be sure (line {line}): {why}");
    #[cfg(test)]
    eprintln!("cleanup can't be sure (line {line}): {why}");
    *incomplete = true;
}
pub(super) fn stat(pid: i32) -> io::Result<Option<Proc>> {
    #[cfg(test)]
    PROC_READS.with_borrow_mut(|reads| *reads.stats.entry(pid).or_default() += 1);
    // Normal /proc stats fit in one page. Read them without metadata or
    // growable buffers, retaining the full-read path for long/partial records.
    let mut buffer = [0; 4096];
    let read = std::fs::File::open(format!("/proc/{pid}/stat")).and_then(|mut file| {
        loop {
            match file.read(&mut buffer) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                result => break result,
            }
        }
    });
    let Some(len) = proc_read(read)? else {
        return Ok(None);
    };
    // (A name is cut off after 15 bytes, also in the middle of a letter. Only the numbers behind it count.)
    let text = if len < buffer.len() && buffer[..len].ends_with(b"\n") {
        String::from_utf8_lossy(&buffer[..len])
    } else {
        let Some(whole) = proc_read(proc_text(pid, "stat"))? else {
            return Ok(None);
        };
        std::borrow::Cow::Owned(whole)
    };
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid process stat");
    let end = text.rfind(')').ok_or_else(invalid)?;
    let mut fields = text[end + 1..].split_whitespace();
    let state = fields.next().ok_or_else(invalid)?;
    if matches!(state, "Z" | "X" | "x") {
        return Ok(None); // exited, but tests check /proc disappearance separately
    }
    let mut number = || fields.next().and_then(|f| f.parse().ok());
    Ok(Some(Proc {
        ppid: number().ok_or_else(invalid)?,
        group: number().ok_or_else(invalid)?,
        start: fields
            .nth(16)
            .ok_or_else(invalid)?
            .parse()
            .map_err(|_| invalid())?,
    }))
}
/// Processor time of a process and of its children that ended, in seconds. `None`: it is gone.
fn spent(pid: i32) -> Option<f64> {
    let text = proc_text(pid, "stat").ok()?;
    // utime stime cutime cstime, fields 14 to 17; the name before them can hold anything.
    let times = text[text.rfind(')')? + 1..]
        .split_whitespace()
        .skip(11)
        .take(4);
    let ticks: f64 = times.filter_map(|field| field.parse::<f64>().ok()).sum();
    // SAFETY: a plain question about the system.
    let second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    (second > 0).then_some(ticks / second as f64)
}
/// How long its first thread was ready to run while others had the processor, in seconds.
fn delayed(pid: i32) -> Option<f64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/schedstat")).ok()?;
    Some(text.split(' ').nth(1)?.parse::<f64>().ok()? / 1e9)
}
/// What `read` says of each of these processes. One that is just being started refuses for a moment: all that
/// refused are asked again a few times, together, so that many that always refuse take no longer than one.
fn patiently<T>(pids: &[i32], read: impl Fn(i32) -> io::Result<T>) -> Vec<io::Result<T>> {
    let mut said: Vec<_> = pids.iter().map(|&pid| read(pid)).collect();
    for _ in 0..3 {
        let refused = |said: &io::Result<T>| matches!(said, Err(error) if error.kind() == io::ErrorKind::PermissionDenied);
        if !said.iter().any(refused) {
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
        for (said, &pid) in said.iter_mut().zip(pids).filter(|(said, _)| refused(said)) {
            *said = read(pid);
        }
    }
    said
}
fn marker_read<T>(
    result: io::Result<T>,
    verify_exited: impl FnOnce() -> io::Result<Option<Proc>>,
) -> io::Result<Option<T>> {
    match proc_read(result) {
        // Zombie /proc entries can deny environ after their pidfd reports
        // exit. Resolve that denial only with an independently verified exit;
        // a live process or unreadable stat still means unknown cleanup.
        Err(error) => {
            if matches!(verify_exited(), Ok(None)) {
                Ok(None)
            } else {
                Err(error)
            }
        }
        other => other,
    }
}
/// The real user a process runs as, from its world-readable status.
fn real_uid(pid: i32) -> Option<u32> {
    let status = proc_text(pid, "status").ok()?;
    let line = status.lines().find(|l| l.starts_with("Uid:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}
/// Whether each of these processes carries the marker. `None`: it is gone.
fn carry(pids: &[i32], marker: &str) -> Vec<io::Result<Option<bool>>> {
    #[cfg(test)]
    PROC_READS.with_borrow_mut(|reads| {
        for pid in pids {
            *reads.markers.entry(*pid).or_default() += 1;
        }
    });
    // SAFETY: no arguments, and it can't fail.
    let me = unsafe { libc::getuid() };
    let read = |pid| {
        // Another user's process (a system service) can't be one of ours, and its
        // environment is never readable: not an unchecked process. Our own
        // processes that hide their environment still count as unchecked.
        if real_uid(pid).is_some_and(|uid| uid != me) {
            return Ok(false);
        }
        let env = std::fs::read(format!("/proc/{pid}/environ"))?;
        Ok(env.split(|b| *b == 0).any(|kv| kv == marker.as_bytes()))
    };
    let said = patiently(pids, read).into_iter().zip(pids);
    said.map(|(said, &pid)| marker_read(said, || stat(pid)))
        .collect()
}

pub(super) fn processes() -> io::Result<Vec<i32>> {
    #[cfg(test)]
    PROC_READS.with_borrow_mut(|reads| reads.scans += 1);
    let mut found = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        if let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse().ok()) {
            found.push(pid);
        }
    }
    Ok(found)
}

/// Whether this number is a process that hasn't been reaped, and not one of its other threads.
pub(super) fn is_process(pid: i32) -> bool {
    // SAFETY: scalar arguments; the descriptor it gives is owned, and closed here.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd >= 0 {
        drop(unsafe { OwnedFd::from_raw_fd(fd as i32) });
        return true;
    }
    open_fallback(&io::Error::last_os_error())
        && proc_text(pid, "status")
            .is_ok_and(|status| status.lines().any(|l| l == format!("Tgid:\t{pid}")))
}

/// The job a process belongs to by its environment, as it stands there ("TESSERA_JOB=…").
pub(super) fn marker_of(pid: i32) -> Option<String> {
    #[cfg(test)]
    PROC_READS.with_borrow_mut(|reads| *reads.markers.entry(pid).or_default() += 1);
    let env = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
    let var = env.split(|b| *b == 0).find(|kv| {
        kv.strip_prefix(super::JOB_MARKER.as_bytes())
            .is_some_and(|rest| rest.starts_with(b"="))
    })?;
    String::from_utf8(var.to_vec()).ok()
}

const PER_TREE_HANDLES: usize = 64;
static HELD_HANDLES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
struct Pidfd(OwnedFd);
impl AsRawFd for Pidfd {
    fn as_raw_fd(&self) -> i32 {
        self.0.as_raw_fd()
    }
}
impl Drop for Pidfd {
    fn drop(&mut self) {
        HELD_HANDLES.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}
fn global_handle_limit() -> usize {
    let mut limit: libc::rlimit = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return 32;
    }
    (limit.rlim_cur / 8).clamp(4, 256) as usize
}
// `fetch_update` is `try_update` from Rust 1.99; the old name still builds
// on the older compilers Tessera supports.
#[allow(deprecated)]
fn open_pidfd(pid: i32) -> io::Result<Pidfd> {
    use std::sync::atomic::Ordering::Relaxed;
    HELD_HANDLES
        .fetch_update(Relaxed, Relaxed, |count| {
            (count < global_handle_limit()).then_some(count + 1)
        })
        .map_err(|_| io::Error::from_raw_os_error(libc::EMFILE))?;
    // SAFETY: scalar arguments; a successful syscall returns a new owned fd.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        HELD_HANDLES.fetch_sub(1, Relaxed);
        return Err(io::Error::last_os_error());
    }
    Ok(Pidfd(unsafe { OwnedFd::from_raw_fd(fd as i32) }))
}

fn send_pidfd(fd: &Pidfd, signal: i32) -> io::Result<()> {
    // SAFETY: owned process handle, scalar signal, null siginfo, no flags.
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn fd_alive(fd: &Pidfd) -> io::Result<bool> {
    ended_within(fd, Duration::ZERO).map(|ended| !ended)
}
fn ended_within(fd: &Pidfd, limit: Duration) -> io::Result<bool> {
    let until = Instant::now() + limit;
    loop {
        let mut p = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let left = until.saturating_duration_since(Instant::now());
        let result = unsafe { libc::poll(&mut p, 1, left.as_millis() as i32) };
        if result < 0 {
            let error = io::Error::last_os_error();
            // The server got a signal meanwhile, as at the end of every child.
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        return if p.revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
            Err(io::Error::other("process handle could not be checked"))
        } else {
            Ok(result != 0)
        };
    }
}

#[cfg(test)]
pub(super) fn real_capability_for_test() -> bool {
    match open_pidfd(std::process::id() as i32).and_then(|fd| send_pidfd(&fd, 0)) {
        Ok(()) => true,
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::ENOSYS | libc::EPERM | libc::EACCES | libc::EINVAL)
            ) =>
        {
            eprintln!("SKIP real-pidfd lifecycle case: capability unavailable: {error}");
            false
        }
        Err(error) => panic!("unexpected pidfd probe failure: {error}"),
    }
}
/// Production fallback classification applies ONLY to pidfd_open errors.
fn open_fallback(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EPERM))
}

enum Handle {
    Pidfd(Pidfd),
    /// Explicitly disclosed best-effort compatibility path, not pidfd authority.
    Numeric,
}

struct Held<H> {
    pid: i32,
    handle: H,
    marker_only: bool,
    // Diagnostic only. Never compared to authorize an edge or a signal.
    _start_tick: Option<u64>,
}

/// Narrow injected seam for adversarial interleavings. A candidate list is
/// untrusted until its child handle and still-live parent authenticate the edge.
trait Discovery {
    type Handle;
    fn live(&mut self, process: &Held<Self::Handle>) -> bool;
    fn children(&mut self, parent: i32) -> Vec<i32>;
    fn open(&mut self, pid: i32) -> io::Result<Self::Handle>;
    fn parent(&mut self, pid: i32) -> Option<i32>;
    fn start_tick(&mut self, pid: i32) -> Option<u64>;
    fn authority(&mut self, process: &Held<Self::Handle>) -> bool {
        self.live(process)
    }
    fn incomplete(&mut self) {}
}

fn discover<D: Discovery>(held: &mut Vec<Held<D::Handle>>, source: &mut D) {
    let mut next = 0;
    // Top-down, including children accepted this round. Every retained live
    // member seeds the next round, even if the original leader has died.
    while next < held.len() {
        if source.authority(&held[next]) {
            let parent = held[next].pid;
            for pid in source.children(parent) {
                if pid <= 1 || held.iter().any(|p| p.pid == pid && source.live(p)) {
                    continue;
                }
                if held.len() >= PER_TREE_HANDLES {
                    source.incomplete();
                    continue;
                }
                let handle = match source.open(pid) {
                    Ok(handle) => handle,
                    Err(error) => {
                        if error.raw_os_error() != Some(libc::ESRCH) {
                            source.incomplete();
                        }
                        continue;
                    }
                };
                let child = Held {
                    pid,
                    handle,
                    marker_only: false,
                    _start_tick: source.start_tick(pid),
                };
                // Open FIRST; re-read ppid, then test the held parent's handle.
                // A dead/recycled parent's numeric pid never grants authority.
                if source.parent(pid) == Some(parent)
                    && source.authority(&held[next])
                    && source.live(&child)
                {
                    held.push(child);
                }
            }
        }
        next += 1;
    }
}

struct Linux<'a> {
    marker: Option<&'a str>,
    numeric_fallback: bool,
    incomplete: bool,
    // Candidate data only. Authorization still uses fresh post-open reads.
    scan: Option<HashMap<i32, Option<Proc>>>,
}
impl<'a> Linux<'a> {
    fn new(marker: Option<&'a str>) -> Self {
        Self {
            marker,
            numeric_fallback: false,
            incomplete: false,
            scan: None,
        }
    }
    fn scan(&mut self) -> &HashMap<i32, Option<Proc>> {
        if self.scan.is_none() {
            let pids = self.checked(processes().map(Some)).unwrap_or_default();
            let mut scan = HashMap::with_capacity(pids.len());
            for pid in pids {
                scan.insert(pid, self.checked(stat(pid)));
            }
            self.scan = Some(scan);
        }
        self.scan.as_ref().unwrap()
    }
    #[track_caller]
    fn checked<T>(&mut self, result: io::Result<Option<T>>) -> Option<T> {
        match result {
            Ok(value) => value,
            Err(error) => {
                unsure(&mut self.incomplete, error);
                None
            }
        }
    }
    /// Those of them that carry the command's marker.
    #[track_caller]
    fn marked(&mut self, pids: &[i32]) -> Vec<i32> {
        let Some(marker) = self.marker else {
            return Vec::new();
        };
        let mut marked = Vec::new();
        for (said, &pid) in carry(pids, marker).into_iter().zip(pids) {
            if self.checked(said) == Some(true) {
                marked.push(pid);
            }
        }
        marked
    }
    #[track_caller]
    fn is_marked(&mut self, pid: i32) -> bool {
        !self.marked(&[pid]).is_empty()
    }
}
impl Discovery for Linux<'_> {
    type Handle = Handle;

    fn live(&mut self, process: &Held<Handle>) -> bool {
        let alive = match &process.handle {
            Handle::Pidfd(fd) => self.checked(fd_alive(fd).map(Some)) == Some(true),
            Handle::Numeric => {
                self.numeric_fallback = true;
                self.incomplete = true;
                self.checked(stat(process.pid))
                    .is_some_and(|p| Some(p.start) == process._start_tick)
                    && self.is_marked(process.pid)
            }
        };
        alive && (!process.marker_only || self.is_marked(process.pid))
    }

    fn authority(&mut self, process: &Held<Handle>) -> bool {
        matches!(process.handle, Handle::Pidfd(_)) && self.live(process)
    }
    fn incomplete(&mut self) {
        self.incomplete = true;
    }
    fn children(&mut self, parent: i32) -> Vec<i32> {
        let mut children = Vec::new();
        match proc_read(std::fs::read_dir(format!("/proc/{parent}/task"))) {
            Ok(Some(tasks)) => {
                for task in tasks {
                    match task {
                        Ok(task) => {
                            if let Some(text) = self.checked(proc_read(std::fs::read_to_string(
                                task.path().join("children"),
                            ))) {
                                for field in text.split_whitespace() {
                                    match field.parse::<i32>() {
                                        Ok(pid) => children.push(pid),
                                        Err(error) => unsure(&mut self.incomplete, error),
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            self.checked::<()>(proc_read(Err(error)));
                        }
                    }
                }
            }
            Ok(None) => {}
            Err(error) => unsure(&mut self.incomplete, error),
        }
        // Scan errors are uncertainty. These are candidates only; every child
        // still needs a held pidfd plus post-open ppid/live-parent validation.
        for (&pid, process) in self.scan() {
            if process.as_ref().is_some_and(|p| p.ppid == parent) {
                children.push(pid);
            }
        }
        children.sort_unstable();
        children.dedup();
        children
    }

    fn open(&mut self, pid: i32) -> io::Result<Handle> {
        match open_pidfd(pid) {
            Ok(fd) => Ok(Handle::Pidfd(fd)),
            Err(error) if open_fallback(&error) => {
                self.numeric_fallback = true;
                Ok(Handle::Numeric)
            }
            Err(error) => {
                let gone = io::Error::from_raw_os_error(libc::ESRCH);
                match error.raw_os_error() {
                    Some(libc::ESRCH) => Err(gone),
                    // Its number still names a group or a session, some kernels say then.
                    Some(libc::EINVAL) if matches!(stat(pid), Ok(None)) => Err(gone),
                    _ => {
                        unsure(
                            &mut self.incomplete,
                            format_args!("handle of {pid}: {error}"),
                        );
                        Err(error)
                    }
                }
            }
        }
    }

    fn parent(&mut self, pid: i32) -> Option<i32> {
        self.checked(stat(pid)).map(|p| p.ppid)
    }
    fn start_tick(&mut self, pid: i32) -> Option<u64> {
        self.checked(stat(pid)).map(|p| p.start)
    }
}

/// Candidates from the shared list. What is held was checked when it was taken in, and a live handle stays with
/// its process, so that its marker isn't read again on every look.
struct Watching<'a> {
    linux: Linux<'a>,
    table: &'a Table,
}
impl Discovery for Watching<'_> {
    type Handle = Handle;

    fn live(&mut self, process: &Held<Handle>) -> bool {
        match &process.handle {
            Handle::Pidfd(fd) => self.linux.checked(fd_alive(fd).map(Some)) == Some(true),
            Handle::Numeric => self.linux.live(process),
        }
    }
    fn authority(&mut self, process: &Held<Handle>) -> bool {
        matches!(process.handle, Handle::Pidfd(_)) && self.live(process)
    }
    fn incomplete(&mut self) {
        self.linux.incomplete();
    }
    fn children(&mut self, parent: i32) -> Vec<i32> {
        self.table.children(parent).to_vec()
    }
    fn open(&mut self, pid: i32) -> io::Result<Handle> {
        self.linux.open(pid)
    }
    fn parent(&mut self, pid: i32) -> Option<i32> {
        self.linux.parent(pid)
    }
    fn start_tick(&mut self, pid: i32) -> Option<u64> {
        self.linux.start_tick(pid)
    }
}

pub(super) struct Tree {
    /// All that a command started is in here, where it has a group. What is held then is what left it.
    group: Option<Arc<Group>>,
    held: Vec<Held<Handle>>,
    marker: Option<String>,
    numeric_fallback: bool,
    incomplete: bool,
    /// When the job's first process started (clock ticks since boot): a
    /// process that started earlier can't carry the job's marker, so marker
    /// discovery doesn't count it as unchecked. It only narrows the search;
    /// nothing is signalled because of it.
    since: Option<u64>,
    /// How far the shared list had come when it was last searched, and how many were held then.
    searched: Option<(u64, usize)>,
}

impl Tree {
    fn new(held: Vec<Held<Handle>>, since: Option<u64>) -> Self {
        Self {
            group: None,
            held,
            marker: None,
            numeric_fallback: false,
            incomplete: false,
            since,
            searched: None,
        }
    }
    pub(super) fn with_marker(mut self, marker: String) -> Self {
        self.marker = Some(marker);
        self
    }
    pub(super) fn has_group(&self) -> bool {
        self.group.is_some()
    }
    /// Processor time it used so far, in seconds: of all it started where it has a group, else of what runs and what
    /// that has waited for (`None` once nothing does).
    pub(super) fn used(&self) -> Option<f64> {
        match &self.group {
            Some(group) => group.used(),
            None => self.sum(spent),
        }
    }
    /// How long it was ready to run while others had the processor, in seconds.
    pub(super) fn held_up(&self) -> Option<f64> {
        let group = self.group.as_ref();
        let counted = group.and_then(|group| group.held_up());
        // (Not every system counts it for groups, and one that does can be told not to.)
        counted.or_else(|| match group {
            Some(group) => sum(group.members().ok()?.into_iter(), delayed),
            None => self.sum(delayed),
        })
    }
    /// One of its processes waits for connections on a port.
    pub(super) fn listens(&self) -> bool {
        let members = (self.group.as_ref()).and_then(|group| group.members().ok());
        let held = self.held.iter().map(|p| p.pid);
        listens(held.chain(members.into_iter().flatten()))
    }
    fn sum(&self, of: impl Fn(i32) -> Option<f64>) -> Option<f64> {
        sum(self.held.iter().map(|p| p.pid), of)
    }
    /// Take in what this command started, by the shared list. False: nothing of it is left; histories of commands
    /// that ended keep no handles.
    pub(super) fn observe(&mut self, table: &Table) -> bool {
        self.release_dead();
        if self.searched == Some((table.news, self.held.len())) {
            return !self.held.is_empty();
        }
        let mut source = Watching {
            linux: Linux::new(self.marker.as_deref()),
            table,
        };
        discover(&mut self.held, &mut source);
        let marked = self.marker.as_deref().map(|marker| table.marked(marker));
        for &pid in marked.unwrap_or_default() {
            if pid > 1
                && pid != std::process::id() as i32
                && !self.held.iter().any(|p| p.pid == pid && source.live(p))
            {
                take_marked(&mut self.held, pid, &mut source.linux);
            }
        }
        self.numeric_fallback |= source.linux.numeric_fallback;
        self.incomplete |= source.linux.incomplete || self.numeric_fallback;
        self.searched = Some((table.news, self.held.len()));
        !self.held.is_empty()
    }
    fn release_dead(&mut self) {
        self.held.retain(|p| match &p.handle {
            Handle::Pidfd(fd) => match fd_alive(fd) {
                Ok(alive) => alive,
                Err(error) => {
                    unsure(&mut self.incomplete, error);
                    true
                }
            },
            Handle::Numeric => match stat(p.pid) {
                Ok(Some(stat)) => Some(stat.start) == p._start_tick,
                Ok(None) => false,
                Err(error) => {
                    unsure(&mut self.incomplete, error);
                    true
                }
            },
        });
    }
    /// The group's own processes. Empty without a group.
    fn members(&mut self) -> HashSet<i32> {
        let members = self.group.as_ref().map(|group| group.members());
        members
            .unwrap_or(Ok(HashSet::new()))
            .unwrap_or_else(|error| {
                unsure(&mut self.incomplete, error);
                HashSet::new()
            })
    }

    /// Hold what left the group (`systemd-run --scope` moves itself out): what one in the group started, and what
    /// was seen in there before.
    fn hold_strays(&mut self, group: &Group, members: &HashSet<i32>, source: &mut Linux) {
        let seen = watch::strays(group);
        let was_in = |pid: i32, start: u64| seen.get(&pid) == Some(&start);
        let candidates: Vec<i32> = source
            .scan()
            .iter()
            .filter_map(|(&pid, proc)| Some((pid, proc.as_ref()?)))
            .filter(|(pid, p)| members.contains(&p.ppid) || was_in(*pid, p.start))
            .filter(|(pid, _)| !members.contains(pid))
            .map(|(pid, _)| pid)
            .collect();
        for pid in candidates {
            if self.held.iter().any(|p| p.pid == pid && source.live(p)) {
                continue;
            }
            let Ok(handle) = source.open(pid) else {
                continue;
            };
            // Opened first, then looked at again: the number can't have become another process's in between.
            let Some(now) = source.checked(stat(pid)) else {
                continue;
            };
            if was_in(pid, now.start) || group.holds(now.ppid) {
                self.held.push(Held {
                    pid,
                    handle,
                    marker_only: false,
                    _start_tick: Some(now.start),
                });
            }
        }
    }

    fn discover(&mut self) {
        self.release_dead();
        let marker = self.marker.clone();
        let mut source = Linux::new(marker.as_deref());
        let members = self.members();
        if let Some(group) = self.group.clone() {
            self.hold_strays(&group, &members, &mut source);
        }
        discover(&mut self.held, &mut source);
        let unsure = source.incomplete;
        if self.marker.is_some() {
            let since = self.since;
            let pids: Vec<_> = source
                .scan()
                .iter()
                .filter(|(_, p)| !since.is_some_and(|s| p.as_ref().is_some_and(|p| p.start < s)))
                .filter(|(pid, _)| !members.contains(pid))
                .map(|(&pid, _)| pid)
                .filter(|&pid| pid > 1 && pid != std::process::id() as i32)
                .collect();
            let held = |pid: i32, source: &mut Linux| {
                self.held.iter().any(|p| p.pid == pid && source.live(p))
            };
            let others: Vec<_> = pids
                .into_iter()
                .filter(|&pid| !held(pid, &mut source))
                .collect();
            for pid in source.marked(&others) {
                take_marked(&mut self.held, pid, &mut source);
            }
        }
        // With a group, a process outside of it that hides its environment is no open question.
        if self.group.is_some() {
            source.incomplete = unsure;
        }
        // Marker roots accepted above may also own descendants. The same
        // handle-backed edge validation applies to them on the next discovery.
        self.numeric_fallback |= source.numeric_fallback;
        self.incomplete |= source.incomplete || self.numeric_fallback;
    }

    fn signal(&mut self, from: usize, signal: i32) {
        if let Some(group) = self.group.clone() {
            for pid in self.members() {
                let handle = open_pidfd(pid);
                // Opened first, then looked up: what the handle holds was in the group.
                if !group.holds(pid) {
                    continue;
                }
                match handle {
                    Ok(fd) => {
                        let _ = send_pidfd(&fd, signal);
                    }
                    Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {}
                    Err(error) => {
                        self.numeric_fallback |= open_fallback(&error);
                        // SAFETY: a number that was in this command's group a moment ago.
                        unsafe { libc::kill(pid, signal) };
                    }
                }
            }
        }
        let mut source = Linux::new(self.marker.as_deref());
        for process in &self.held[from..] {
            if !source.live(process) {
                continue;
            }
            match &process.handle {
                Handle::Pidfd(fd) => {
                    // ALL send errors are terminal for this attempt. No numeric retry.
                    source.checked(proc_read(send_pidfd(fd, signal)));
                }
                Handle::Numeric => {
                    // Compatibility path only; start+marker rechecked above on
                    // EVERY attempt. It never seeds ancestry and isn't race-free.
                    let result = unsafe { libc::kill(process.pid, signal) };
                    if result != 0 {
                        source.checked::<()>(proc_read(Err(io::Error::last_os_error())));
                    }
                }
            }
        }
        self.incomplete |= source.incomplete;
        self.numeric_fallback |= source.numeric_fallback;
    }

    fn left(&mut self) -> Vec<i32> {
        let mut source = Linux::new(self.marker.as_deref());
        let mut left: Vec<i32> = self
            .held
            .iter()
            .filter(|p| source.live(p))
            .map(|p| p.pid)
            .collect();
        self.incomplete |= source.incomplete;
        self.numeric_fallback |= source.numeric_fallback;
        left.extend(self.members());
        // Something is in there that has no number here (also what ended a moment ago), or the group can't be read
        // right now.
        if left.is_empty() && self.group.as_ref().is_some_and(|group| !group.is_empty()) {
            left.push(-1);
        }
        left
    }

    /// Wait for the end of what was told to end.
    fn pause(&self, limit: Duration) {
        let until = Instant::now() + limit;
        if let Some(group) = &self.group {
            group.wait_empty(limit);
        }
        for process in &self.held {
            let left = until.saturating_duration_since(Instant::now());
            match &process.handle {
                Handle::Pidfd(fd) => drop(ended_within(fd, left)),
                Handle::Numeric => std::thread::sleep(left),
            }
        }
    }

    pub(super) fn ended(&mut self) -> bool {
        self.left().is_empty()
    }

    /// All that runs of it now, by number.
    fn here(&mut self) -> HashMap<i32, Proc> {
        self.discover();
        let held = self.held.iter().map(|p| p.pid).collect::<Vec<_>>();
        let all = held.into_iter().chain(self.members());
        all.filter_map(|pid| Some((pid, stat(pid).ok()??)))
            .collect()
    }

    /// What was let go of (`nohup train &`): who started it is over, and so it is nobody's in here any more. By
    /// number and start time. `first`: the program this tree is of. Once that is over nobody can tell.
    pub(super) fn let_go(&mut self, first: i32) -> Vec<(i32, u64)> {
        let here = self.here();
        if !here.contains_key(&first) {
            return Vec::new();
        }
        let alone = |(pid, p): &(&i32, &Proc)| **pid != first && !here.contains_key(&p.ppid);
        let alone = here.iter().filter(alone);
        alone.map(|(pid, p)| (*pid, p.start)).collect()
    }

    /// End everything but this, and what it started. True: that still runs, for a later `stop`.
    pub(super) fn stop_but(&mut self, let_go: &[(i32, u64)], grace: Duration) -> (bool, Stopped) {
        let here = self.here();
        let spared = |pid: i32| {
            let mut above = Some(pid);
            for _ in 0..here.len() {
                let Some((pid, p)) = above.and_then(|pid| Some((pid, here.get(&pid)?))) else {
                    return false;
                };
                if let_go.contains(&(pid, p.start)) {
                    return true;
                }
                above = Some(p.ppid);
            }
            false
        };
        let (spared, others): (Vec<_>, Vec<_>) = here.iter().partition(|(pid, _)| spared(**pid));
        let mut source = Linux::new(None);
        let mut held = Vec::new();
        for (&pid, p) in others {
            // Opened first, then looked at again: the number can't have become another process's in between.
            if let Ok(handle) = source.open(pid)
                && source.start_tick(pid) == Some(p.start)
            {
                held.push(Held {
                    pid,
                    handle,
                    marker_only: false,
                    _start_tick: Some(p.start),
                });
            }
        }
        (!spared.is_empty(), Tree::new(held, self.since).stop(grace))
    }

    pub(super) fn stop(&mut self, grace: Duration) -> Stopped {
        let group = self.group.clone();
        // Standing still, nothing in the group can start something new or slip out of it.
        let frozen = group.as_ref().is_some_and(|group| group.freeze(true));
        let mut seen = std::collections::HashSet::new();
        for _ in 0..8 {
            self.discover();
            let before = seen.len();
            seen.extend(self.held.iter().map(|p| p.pid));
            seen.extend(self.members());
            self.signal(0, libc::SIGSTOP);
            if before == seen.len() {
                break;
            }
        }
        self.signal(0, libc::SIGTERM);
        self.signal(0, libc::SIGCONT);
        if let Some(group) = group.as_ref().filter(|_| frozen) {
            group.freeze(false);
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            self.discover();
            seen.extend(self.held.iter().map(|p| p.pid));
            seen.extend(self.members());
            self.signal(0, libc::SIGTERM);
            self.signal(0, libc::SIGCONT);
            if self.left().is_empty() {
                break;
            }
            self.pause(Duration::from_millis(50));
        }
        for _ in 0..4 {
            self.discover();
            seen.extend(self.held.iter().map(|p| p.pid));
            seen.extend(self.members());
            if self.left().is_empty() {
                break;
            }
            // The kernel ends a whole group at once, also one that keeps starting new processes.
            if !group.as_ref().is_some_and(|group| group.kill()) {
                group.as_ref().map(|group| group.freeze(true));
            }
            self.signal(0, libc::SIGKILL);
            self.pause(Duration::from_millis(150));
        }
        self.discover();
        if self.numeric_fallback {
            tracing::warn!("{}", super::CLEANUP_FALLBACK);
        }
        let mut left = self.left();
        if let Some(group) = &group {
            group.freeze(false);
            group.remove();
        }
        if left.contains(&-1) {
            unsure(&mut self.incomplete, "its group isn't empty");
        } else if self.incomplete {
            left.push(-1);
        } // unknown remainder, never empty
        Stopped {
            signalled: seen.len(),
            left,
            numeric_fallback: self.numeric_fallback,
            incomplete: self.incomplete,
            grouped: group.is_some(),
            ..Default::default()
        }
    }
}

/// A process that carries the job's marker and descends from nothing that is held.
fn take_marked(held: &mut Vec<Held<Handle>>, pid: i32, source: &mut Linux) {
    if held.len() >= PER_TREE_HANDLES {
        source.incomplete = true;
        return;
    }
    let Ok(handle) = source.open(pid) else {
        return;
    };
    let process = Held {
        pid,
        handle,
        marker_only: true,
        _start_tick: source.start_tick(pid),
    };
    // Marker-only leftovers must still carry the marker after open.
    if source.live(&process) {
        held.push(process);
    }
}

/// Pin an external direct child before its caller can wait/reap it. Kept generic
/// so replacement after reaping is deterministic in the ownership regression.
fn capture_external<D: Discovery>(me: i32, pid: i32, source: &mut D) -> Option<Held<D::Handle>> {
    let parent = Held {
        pid: me,
        handle: source.open(me).ok()?,
        marker_only: false,
        _start_tick: None,
    };
    let child = Held {
        pid,
        handle: source.open(pid).ok()?,
        marker_only: false,
        _start_tick: source.start_tick(pid),
    };
    (source.parent(pid) == Some(me) && source.live(&parent) && source.live(&child)).then_some(child)
}

/// Whether one of these processes has a listening TCP socket, by the sockets it holds and the lists of its network.
fn listens(pids: impl Iterator<Item = i32>) -> bool {
    let mut lists: HashMap<std::path::PathBuf, HashSet<String>> = Default::default();
    pids.into_iter().any(|pid| {
        let proc = std::path::PathBuf::from(format!("/proc/{pid}"));
        let Ok(network) = std::fs::read_link(proc.join("ns/net")) else {
            return false;
        };
        let listening = lists.entry(network).or_insert_with(|| {
            let read = |name| std::fs::read_to_string(proc.join(name)).unwrap_or_default();
            let text = read("net/tcp") + &read("net/tcp6");
            let sockets = text.lines().filter_map(|line| {
                // Its state is the fourth column (0A: it listens), its number the tenth.
                let mut columns = line.split_whitespace().skip(3);
                (columns.next()? == "0A").then(|| columns.nth(5))?
            });
            sockets.map(|number| format!("socket:[{number}]")).collect()
        });
        !listening.is_empty()
            && std::fs::read_dir(proc.join("fd")).is_ok_and(|all| {
                (all.flatten()
                    .filter_map(|fd| std::fs::read_link(fd.path()).ok()))
                .any(|to| to.to_str().is_some_and(|to| listening.contains(to)))
            })
    })
}

/// Of those that can be read; `None` if none can.
fn sum(pids: impl Iterator<Item = i32>, of: impl Fn(i32) -> Option<f64>) -> Option<f64> {
    pids.filter_map(of).reduce(|a, b| a + b)
}

/// External callers must still hold an unreaped Child. Acquire the child
/// handle synchronously, before the caller can resume and reap it.
/// Authenticate the edge against our held live server handle, not a tick.
/// One that was started in a group of its own is known by that instead.
pub(super) fn external_tree(pid: i32) -> Option<Tree> {
    if let Some(group) = crate::groups::take(pid as u32) {
        let process = stat(pid).ok().flatten();
        let left = |start| watch::strays(&group).get(&pid) == Some(&start);
        // A program with the number of one that ended is followed by itself.
        if process
            .as_ref()
            .is_none_or(|p| group.holds(pid) || left(p.start))
        {
            return Some(Tree {
                group: Some(group),
                ..Tree::new(Vec::new(), process.map(|p| p.start))
            });
        }
    }
    let me = std::process::id() as i32;
    let mut source = Linux::new(None);
    let child = capture_external(me, pid, &mut source)?;
    let since = child._start_tick;
    Some(Tree {
        numeric_fallback: source.numeric_fallback,
        incomplete: source.incomplete,
        ..Tree::new(vec![child], since)
    })
}

/// A child of this server that hasn't been reaped: its number can't be anyone else's.
pub(super) fn own_child(pid: i32) -> bool {
    matches!(stat(pid), Ok(Some(process)) if process.ppid == std::process::id() as i32)
}

pub(super) fn stop_marker(marker: String) -> Stopped {
    Tree::new(Vec::new(), None)
        .with_marker(marker)
        .stop(Duration::from_millis(1500))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    /// The longest wait for something that has to happen: over as soon as it did (`stop` too looks every 50 ms
    /// whether all are gone), so that a busy computer only makes it longer.
    const AT_MOST: Duration = Duration::from_secs(20);

    #[test]
    fn a_process_that_waits_for_connections_is_known() {
        let mut quiet = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let (me, other) = (std::process::id() as i32, quiet.id() as i32);
        let _port = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert!(!listens([other].into_iter()));
        assert!(listens([other, me].into_iter()));
        quiet.kill().unwrap();
        quiet.wait().unwrap();
    }
    /// While commands run a process is read when it is new and not again, whoever looks and however often.
    #[test]
    fn what_runs_is_read_once_for_all_commands() {
        if !super::super::tests::cleanup_fixture(
            "tools::bash::tree::tests::what_runs_is_read_once_for_all_commands",
        ) {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let ready = temp.path().join("ready");
        let marker = format!("one-scan-{}", std::process::id());
        let mut leader = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!(
                "for i in 1 2 3 4 5 6 7 8; do sleep 3050 & echo $! >> '{}'; done; wait",
                ready.display()
            ))
            .env("TESSERA_JOB", &marker)
            .spawn()
            .unwrap();
        let mut table = Table::following(leader.id() as i32);
        let mut tree = external_tree(leader.id() as i32).unwrap();
        let mut other = external_tree(leader.id() as i32)
            .unwrap()
            .with_marker(format!("TESSERA_JOB={marker}"));
        let deadline = Instant::now() + AT_MOST;
        let descendants = loop {
            let pids: Vec<i32> = std::fs::read_to_string(&ready)
                .unwrap_or_default()
                .split_whitespace()
                .filter_map(|s| s.parse().ok())
                .collect();
            if pids.len() == 8 {
                break pids;
            }
            assert!(Instant::now() < deadline, "fixture children did not start");
            std::thread::sleep(Duration::from_millis(5));
        };
        let ours: Vec<i32> = descendants
            .iter()
            .copied()
            .chain([leader.id() as i32])
            .collect();
        PROC_READS.with_borrow_mut(|reads| *reads = ProcReads::default());
        table.look();
        let reads = PROC_READS.with_borrow_mut(std::mem::take);
        assert!(ours.iter().all(|pid| reads.stats[pid] == 1));
        for tree in [&mut tree, &mut other] {
            assert!(tree.observe(&table));
            assert_eq!(tree.held.len(), 9);
        }
        // An environment is read a second time: a process appears before `exec` gives it its own.
        std::thread::sleep(watch::SETTLES);
        PROC_READS.with_borrow_mut(|reads| *reads = ProcReads::default());
        for round in 0..5 {
            table.look();
            assert!(tree.observe(&table) && other.observe(&table));
            let reads = PROC_READS.with_borrow_mut(std::mem::take);
            assert!(!ours.iter().any(|pid| reads.stats.contains_key(pid)));
            assert!(round == 0 || !ours.iter().any(|pid| reads.markers.contains_key(pid)));
        }

        other.discover();
        let reads = PROC_READS.with_borrow_mut(std::mem::take);
        assert_eq!(reads.scans, 1, "marker discovery rescanned /proc");
        assert!(reads.markers.values().all(|&count| count == 1));
        assert!(
            other
                .held
                .iter()
                .all(|p| !reads.markers.contains_key(&p.pid)),
            "retained ancestry handles caused redundant marker candidate reads"
        );
        let stopped = tree.stop(AT_MOST);
        leader.wait().unwrap();
        super::super::tests::reaped_disappearance(&descendants);
        assert!(stopped.left.is_empty(), "{stopped:?}");
        table.look();
        assert!(!other.observe(&table), "a command that ended keeps handles");
    }

    /// While a command runs its orphans are found by their marker, also one whose marker came only with `exec`,
    /// after the shared list had seen the process for the first time.
    #[test]
    fn orphans_are_found_in_the_shared_list_even_when_their_marker_comes_late() {
        if !super::super::tests::cleanup_fixture(
            "tools::bash::tree::tests::orphans_are_found_in_the_shared_list_even_when_their_marker_comes_late",
        ) || !real_capability_for_test()
        {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let job = format!("late-{}", std::process::id());
        let start = |script: &str| {
            std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .current_dir(temp.path())
                .spawn()
                .unwrap()
        };
        let mut leader = start("exec sleep 30");
        let mut table = Table::following(leader.id() as i32);
        let mut tree = external_tree(leader.id() as i32)
            .unwrap()
            .with_marker(format!("TESSERA_JOB={job}"));
        // Its own parent is gone at once, its marker comes when the file is there.
        start(&format!(
            "(while test ! -f mark; do sleep 0.01; done; TESSERA_JOB={job} exec sleep 31) & echo $! > orphan"
        ))
        .wait()
        .unwrap();
        let orphan: i32 = std::fs::read_to_string(temp.path().join("orphan"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        table.look();
        tree.observe(&table);
        assert_eq!(tree.held.len(), 1, "not marked yet: nobody's");
        std::fs::write(temp.path().join("mark"), "").unwrap();
        let deadline = Instant::now() + AT_MOST;
        while !matches!(
            carry(&[orphan], &format!("TESSERA_JOB={job}"))[0],
            Ok(Some(true))
        ) {
            assert!(Instant::now() < deadline, "the orphan never got its marker");
            std::thread::sleep(Duration::from_millis(5));
        }
        // The list reads a new process a second time once it had a moment for
        // its `exec`: with the look after that it is there.
        let deadline = Instant::now() + AT_MOST;
        loop {
            table.look();
            tree.observe(&table);
            if tree.held.iter().any(|p| p.pid == orphan) {
                break;
            }
            assert!(Instant::now() < deadline, "the list never found the orphan");
            std::thread::sleep(Duration::from_millis(5));
        }
        let stopped = tree.stop(AT_MOST);
        leader.wait().unwrap();
        // -1: a process of another test hides its environment, and might be one.
        assert!(stopped.left.iter().all(|pid| *pid < 0), "{stopped:?}");
        assert!(!matches!(stat(orphan), Ok(Some(_))), "the orphan runs on");
    }

    #[test]
    fn cached_proc_candidate_does_not_replace_fresh_post_open_parent_check() {
        if !real_capability_for_test() {
            return;
        }
        let mut leader = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut unrelated = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut tree = external_tree(leader.id() as i32).unwrap();
        let mut source = Linux::new(None);
        source.scan = Some(HashMap::from([(
            unrelated.id() as i32,
            Some(Proc {
                ppid: leader.id() as i32,
                group: 0,
                start: 0,
            }),
        )]));
        discover(&mut tree.held, &mut source);
        let held = tree.held.len();
        unrelated.kill().unwrap();
        unrelated.wait().unwrap();
        let stopped = tree.stop(Duration::from_millis(50));
        leader.wait().unwrap();
        assert!(stopped.left.is_empty(), "{stopped:?}");
        assert_eq!(
            held, 1,
            "cached ppid granted ownership of an unrelated process"
        );
    }
    /// Two bytes a letter: the kernel keeps seven of them and half of the eighth.
    #[test]
    fn a_program_whose_name_is_cut_off_inside_a_letter_can_be_read() {
        let temp = tempfile::tempdir().unwrap();
        let program = temp.path().join("приложение");
        std::os::unix::fs::symlink("/bin/sleep", &program).unwrap();
        // (Where one program is many, it goes by the name it is called with.)
        let mut child = std::os::unix::process::CommandExt::arg0(
            &mut std::process::Command::new(&program),
            "sleep",
        )
        .arg("30")
        .spawn()
        .unwrap();
        let pid = child.id() as i32;
        // (For a moment it still goes by the name of what started it.)
        let mut name = Vec::new();
        for _ in 0..200 {
            name = std::fs::read(format!("/proc/{pid}/comm")).unwrap();
            if std::str::from_utf8(&name).is_err() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let read = (stat(pid), real_uid(pid), spent(pid));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(std::str::from_utf8(&name).is_err(), "{name:?}");
        assert_eq!(
            read.0.unwrap().unwrap().ppid,
            std::process::id() as i32,
            "its numbers are read"
        );
        assert_eq!(read.1, Some(unsafe { libc::getuid() }));
        assert!(read.2.is_some(), "its processor time is read");
    }
    /// A number can go on naming a group whose first process has ended. Some kernels say "invalid" then, not "gone".
    #[test]
    fn the_number_of_a_group_that_outlives_its_first_process_is_no_open_question() {
        let mut leader = std::os::unix::process::CommandExt::process_group(
            std::process::Command::new("/bin/sh")
                .args(["-c", "sleep 30 > /dev/null & echo $!"])
                .stdout(std::process::Stdio::piped()),
            0,
        )
        .spawn()
        .unwrap();
        let group = leader.id() as i32;
        let mut said = String::new();
        (leader.stdout.take().unwrap())
            .read_to_string(&mut said)
            .unwrap();
        leader.wait().unwrap();
        let mut source = Linux::new(None);
        let opened = source.open(group).map(drop);
        let sure = !source.incomplete;
        // SAFETY: the group this test made, with its `sleep` in it.
        assert_eq!(unsafe { libc::kill(-group, libc::SIGKILL) }, 0, "{said}");
        assert_eq!(
            opened.unwrap_err().raw_os_error(),
            Some(libc::ESRCH),
            "it is gone"
        );
        assert!(sure);
    }
    #[test]
    fn marker_denial_requires_verified_exit_to_resolve_uncertainty() {
        let denied = || io::Result::<bool>::Err(io::Error::from_raw_os_error(libc::EACCES));
        assert!(marker_read(denied(), || Ok(None)).unwrap().is_none());
        assert_eq!(
            marker_read(denied(), || Ok(Some(Proc {
                ppid: 1,
                group: 1,
                start: 2
            })))
            .unwrap_err()
            .raw_os_error(),
            Some(libc::EACCES)
        );
        assert_eq!(
            marker_read(denied(), || Err(io::Error::from_raw_os_error(libc::EIO)))
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EACCES)
        );
    }
    /// One that is just being started shows it a moment later; what always hides it holds up nobody for longer.
    #[test]
    fn all_that_hide_their_marker_are_waited_for_together() {
        let looks = std::cell::RefCell::new(HashMap::<i32, usize>::new());
        let read = |pid| {
            let mut looks = looks.borrow_mut();
            let look = looks.entry(pid).or_default();
            *look += 1;
            // 1 shows it at once, 2 at its third look, 3 and all others never.
            match (pid, *look) {
                (1, _) | (2, 3..) => Ok(pid),
                _ => Err(io::Error::from_raw_os_error(libc::EACCES)),
            }
        };
        let pids: Vec<i32> = (1..=2000).collect();
        let began = Instant::now();
        let said = patiently(&pids, read);
        assert!(
            began.elapsed() < Duration::from_secs(1),
            "one after another"
        );
        assert_eq!(said.len(), pids.len());
        assert!(matches!(said[..2], [Ok(1), Ok(2)]));
        assert!(said[2..].iter().all(|said| said.is_err()));
        let looks = looks.into_inner();
        assert_eq!((looks[&1], looks[&2], looks[&3]), (1, 3, 4));
    }

    /// The kernel lists a process no more a moment before its group counts as empty.
    #[test]
    fn a_group_that_empties_a_moment_later_leaves_no_doubt() {
        for empties in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let events = temp.path().join("cgroup.events");
            std::fs::write(temp.path().join("cgroup.procs"), "").unwrap();
            std::fs::write(&events, "populated 1\n").unwrap();
            let kernel = std::thread::spawn(move || {
                if empties {
                    std::thread::sleep(Duration::from_millis(30));
                    std::fs::write(events, "populated 0\n").unwrap();
                }
            });
            let mut tree = Tree {
                group: Some(Arc::new(Group::for_test(temp.path().into()))),
                ..Tree::new(Vec::new(), None)
            };
            let stopped = tree.stop(Duration::from_millis(300));
            kernel.join().unwrap();
            assert_eq!(stopped.left.is_empty(), empties, "{stopped:?}");
            assert_eq!(stopped.incomplete, !empties, "{stopped:?}");
        }
    }

    /// The server gets a signal at the end of every child, also while it looks at one of them.
    #[test]
    fn a_signal_in_the_middle_of_a_look_changes_nothing() {
        extern "C" fn nothing(_: i32) {}
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let Ok(handle) = open_pidfd(child.id() as i32) else {
            child.kill().unwrap();
            child.wait().unwrap();
            return;
        };
        // SAFETY: a handler that does nothing, for a signal nothing else here uses.
        let me = unsafe {
            libc::signal(libc::SIGURG, nothing as *const () as libc::sighandler_t);
            libc::pthread_self()
        } as usize;
        let looking = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let signals = std::thread::spawn({
            let looking = looking.clone();
            move || {
                while looking.load(std::sync::atomic::Ordering::Relaxed) {
                    // SAFETY: that thread waits for this one below.
                    unsafe { libc::pthread_kill(me as libc::pthread_t, libc::SIGURG) };
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        });
        let ended = ended_within(&handle, Duration::from_millis(200));
        looking.store(false, std::sync::atomic::Ordering::Relaxed);
        signals.join().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!ended.unwrap());
    }

    #[derive(Clone)]
    struct FakeHandle(u64);
    struct Fake {
        live: HashSet<u64>,
        generation: HashMap<i32, u64>,
        ppid: HashMap<i32, i32>,
        edges: HashMap<i32, Vec<i32>>,
        replace_on_open: Option<(i32, i32, u64)>,
        dead_parent_on_open: Option<u64>,
        open_error: Option<i32>,
        incomplete: bool,
    }
    impl Discovery for Fake {
        type Handle = FakeHandle;
        fn live(&mut self, p: &Held<FakeHandle>) -> bool {
            self.live.contains(&p.handle.0)
        }
        fn children(&mut self, pid: i32) -> Vec<i32> {
            self.edges.get(&pid).cloned().unwrap_or_default()
        }
        fn incomplete(&mut self) {
            self.incomplete = true;
        }
        fn open(&mut self, pid: i32) -> io::Result<FakeHandle> {
            if let Some(error) = self.open_error {
                return Err(io::Error::from_raw_os_error(error));
            }
            if let Some(dead) = self.dead_parent_on_open.take() {
                self.live.remove(&dead);
            }
            if let Some((target, parent, generation)) = self.replace_on_open.take() {
                assert_eq!(target, pid);
                self.ppid.insert(pid, parent);
                self.generation.insert(pid, generation);
                self.live.insert(generation);
            }
            Ok(FakeHandle(self.generation[&pid]))
        }
        fn parent(&mut self, pid: i32) -> Option<i32> {
            self.ppid.get(&pid).copied()
        }
        fn start_tick(&mut self, _: i32) -> Option<u64> {
            Some(100)
        }
    }
    fn fixture() -> (Vec<Held<FakeHandle>>, Fake) {
        (
            vec![Held {
                pid: 10,
                handle: FakeHandle(1),
                marker_only: false,
                _start_tick: Some(100),
            }],
            Fake {
                live: HashSet::from([1, 2]),
                generation: HashMap::from([(10, 1), (20, 2)]),
                ppid: HashMap::from([(20, 10)]),
                edges: HashMap::from([(10, vec![20])]),
                replace_on_open: None,
                dead_parent_on_open: None,
                open_error: None,
                incomplete: false,
            },
        )
    }

    #[test]
    fn typed_proc_errors_are_not_misclassified_as_disappearance() {
        for error in [
            libc::EMFILE,
            libc::ENFILE,
            libc::EACCES,
            libc::EPERM,
            libc::EIO,
        ] {
            let mut source = Linux::new(None);
            let checked =
                source.checked::<Proc>(proc_read(Err(io::Error::from_raw_os_error(error))));
            assert!(checked.is_none());
            assert!(
                source.incomplete,
                "post-open stat/environ error {error} became disappearance"
            );
        }
        let mut source = Linux::new(None);
        source.checked::<Proc>(Err(io::Error::new(io::ErrorKind::InvalidData, "bad stat")));
        assert!(source.incomplete);
        for error in [libc::ENOENT, libc::ESRCH] {
            let mut source = Linux::new(None);
            assert!(
                source
                    .checked::<Proc>(proc_read(Err(io::Error::from_raw_os_error(error))))
                    .is_none()
            );
            assert!(
                !source.incomplete,
                "disappearance {error} became a coverage failure"
            );
        }
    }
    #[test]
    fn discovery_rejects_child_of_recycled_parent_after_parent_handle_dies() {
        let (mut held, mut fake) = fixture();
        // Ppid still equals 10, but the real held parent dies during open;
        // numeric parent 10 now represents an unrelated forker. Same tick too.
        fake.dead_parent_on_open = Some(1);
        fake.replace_on_open = Some((20, 10, 3));
        discover(&mut held, &mut fake);
        assert_eq!(
            held.len(),
            1,
            "a dead parent's pid authorized an unrelated child"
        );
    }

    #[test]
    fn discovery_rejects_replacement_before_open_even_with_same_start_tick() {
        let (mut held, mut fake) = fixture();
        fake.replace_on_open = Some((20, 99, 3));
        discover(&mut held, &mut fake);
        assert_eq!(
            held.len(),
            1,
            "tick-resolution tuple authorized a replacement"
        );
        // A replacement really forked by our held live parent is ours anyway.
        fake.ppid.insert(20, 10);
        discover(&mut held, &mut fake);
        assert_eq!(held.len(), 2);
        assert_eq!(held[1].handle.0, 3);
    }

    #[test]
    fn discovery_repeats_from_retained_child_after_leader_exits() {
        let (mut held, mut fake) = fixture();
        discover(&mut held, &mut fake);
        fake.live.remove(&1);
        fake.generation.insert(30, 3);
        fake.live.insert(3);
        fake.ppid.insert(30, 20);
        fake.edges.insert(20, vec![30]);
        discover(&mut held, &mut fake);
        assert_eq!(held.iter().map(|p| p.pid).collect::<Vec<_>>(), [10, 20, 30]);
    }

    #[test]
    fn external_pending_output_never_reopens_a_reaped_leader_replacement() {
        let (_, mut fake) = fixture();
        // Server 10 captures its unreaped direct child 20 (handle generation 2)
        // before output/wait may suspend. Child 30 keeps the output pipe open.
        let leader = capture_external(10, 20, &mut fake).unwrap();
        let mut held = vec![leader];
        fake.generation.insert(30, 3);
        fake.live.insert(3);
        fake.ppid.insert(30, 20);
        fake.edges.insert(20, vec![30]);
        discover(&mut held, &mut fake);
        assert_eq!(held.iter().map(|p| p.handle.0).collect::<Vec<_>>(), [2, 3]);

        // wait has reaped leader 20 while output is still pending. Its numeric
        // pid now belongs to another live direct child of this same server.
        fake.live.remove(&2);
        fake.generation.insert(20, 4);
        fake.live.insert(4);
        fake.generation.insert(40, 5);
        fake.live.insert(5);
        fake.ppid.insert(40, 20);
        fake.edges.insert(20, vec![40]);
        // Our retained pipe holder can still fork a late descendant safely.
        fake.generation.insert(50, 6);
        fake.live.insert(6);
        fake.ppid.insert(50, 30);
        fake.edges.insert(30, vec![50]);
        discover(&mut held, &mut fake);
        assert_eq!(
            held.iter().map(|p| p.handle.0).collect::<Vec<_>>(),
            [2, 3, 6]
        );
        assert!(
            !held.iter().any(|p| p.handle.0 == 4 || p.pid == 40),
            "pending output replaced original ownership with a new direct child"
        );
    }
    #[test]
    fn only_enosys_and_open_eperm_allow_numeric_fallback() {
        for code in [libc::ENOSYS, libc::EPERM] {
            assert!(open_fallback(&io::Error::from_raw_os_error(code)));
        }
        for code in [
            libc::EINVAL,
            libc::EACCES,
            libc::ESRCH,
            libc::EBADF,
            libc::EMFILE,
        ] {
            assert!(
                !open_fallback(&io::Error::from_raw_os_error(code)),
                "errno {code}"
            );
        }
    }

    #[test]
    fn held_pidfd_does_not_signal_a_replacement_after_target_exit() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let result = open_pidfd(child.id() as i32).and_then(|fd| {
            send_pidfd(&fd, 0)?;
            Ok(fd)
        });
        let fd = match result {
            Ok(fd) => fd,
            Err(error)
                if matches!(
                    error.raw_os_error(),
                    Some(libc::ENOSYS | libc::EPERM | libc::EACCES | libc::EINVAL)
                ) =>
            {
                let _ = child.kill();
                let _ = super::super::tests::wait_child(&mut child);
                eprintln!("SKIP real-pidfd case: open/send capability unavailable: {error}");
                return;
            }
            Err(error) => {
                let _ = child.kill();
                let _ = super::super::tests::wait_child(&mut child);
                panic!("unexpected pidfd error: {error}");
            }
        };
        child.kill().unwrap();
        super::super::tests::wait_child(&mut child);
        assert!(!fd_alive(&fd).unwrap());
        assert_eq!(
            send_pidfd(&fd, libc::SIGKILL).unwrap_err().raw_os_error(),
            Some(libc::ESRCH)
        );
    }
    #[test]
    fn exec_failure_subprocess_case() {
        let Ok(case) = std::env::var("TESSERA_EXEC_FAILURE_CASE") else {
            return;
        };
        let mut command = tokio::process::Command::new(if case == "missing" {
            "/no/tessera/such-shell"
        } else {
            "/bin/true"
        });
        if case == "preexec" {
            unsafe {
                command.pre_exec(|| Err(io::Error::from_raw_os_error(libc::EACCES)));
            }
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _entered = runtime.enter();
        let error = command
            .spawn()
            .expect_err("fixture launch unexpectedly succeeded");
        let expected = if case == "preexec" {
            libc::EACCES
        } else {
            libc::ENOENT
        };
        assert_eq!(
            error.raw_os_error(),
            Some(expected),
            "wrong launch-error origin for {case}: {error}"
        );
    }

    #[test]
    fn preexec_and_missing_shell_failures_return_within_subprocess_deadline() {
        for case in ["preexec", "missing"] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "tools::bash::tree::tests::exec_failure_subprocess_case",
                    "--nocapture",
                ])
                .env("TESSERA_EXEC_FAILURE_CASE", case)
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(8);
            let exit = loop {
                if let Some(exit) = child.try_wait().unwrap() {
                    break exit;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = super::super::tests::wait_child(&mut child);
                    panic!("{case} launch deadlocked waiting for attachment");
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            assert!(exit.success(), "{case}: {exit}");
        }
    }

    #[test]
    fn failed_open_discovery_reports_incomplete_not_empty_left() {
        let (mut held, mut fake) = fixture();
        fake.open_error = Some(libc::EMFILE);
        discover(&mut held, &mut fake);
        assert_eq!(held.len(), 1);
        assert!(fake.incomplete);
        let mut tree = Tree {
            incomplete: true,
            ..Tree::new(Vec::new(), None)
        };
        let stopped = tree.stop(Duration::ZERO);
        assert_eq!(stopped.left, [-1]);
        assert!(stopped.incomplete);
        let text = super::super::killed_text("budget-test", false, &stopped);
        assert!(
            text.contains("some processes could not be checked") && !text.contains("pid -1"),
            "{text}"
        );
    }

    /// A group that can't be read (no descriptor left) isn't an empty one.
    #[test]
    fn an_unreadable_group_is_not_reported_as_empty() {
        let temp = tempfile::tempdir().unwrap();
        for file in ["cgroup.procs", "cgroup.events"] {
            std::fs::create_dir(temp.path().join(file)).unwrap();
        }
        let group = Group::for_test(temp.path().to_path_buf());
        assert!(group.members().is_err() && !group.is_empty());
        let mut tree = Tree {
            group: Some(Arc::new(group)),
            ..Tree::new(Vec::new(), None)
        };
        let stopped = tree.stop(Duration::ZERO);
        assert_eq!(stopped.left, [-1]);
        assert!(stopped.incomplete);
        // One that was taken away is.
        let group = Group::for_test(temp.path().join("gone"));
        assert!(group.members().unwrap().is_empty() && group.is_empty());
        let mut tree = Tree {
            group: Some(Arc::new(group)),
            ..Tree::new(Vec::new(), None)
        };
        let stopped = tree.stop(Duration::ZERO);
        assert!(
            stopped.left.is_empty() && !stopped.incomplete,
            "{stopped:?}"
        );
    }

    #[test]
    fn numeric_records_never_seed_discovery_and_recheck_start_marker_each_attempt() {
        let mut child = std::process::Command::new("sleep")
            .arg("3034")
            .env("TESSERA_JOB", "numeric-fixture")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let start = stat(pid).unwrap().unwrap().start;
        let mut source = Linux::new(Some("TESSERA_JOB=numeric-fixture"));
        source.numeric_fallback = true;
        let mut numeric = Held {
            pid,
            handle: Handle::Numeric,
            marker_only: false,
            _start_tick: Some(start),
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !matches!(
            carry(&[pid], "TESSERA_JOB=numeric-fixture")[0],
            Ok(Some(true))
        ) && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(source.live(&numeric));
        assert!(!source.authority(&numeric));
        numeric._start_tick = Some(start + 1);
        assert!(!source.live(&numeric));
        let mut tree = Tree {
            marker: Some("TESSERA_JOB=numeric-fixture".into()),
            numeric_fallback: true,
            incomplete: true,
            ..Tree::new(vec![numeric], None)
        };
        tree.signal(0, libc::SIGKILL); // stale birth must not be signalled
        tree.held[0]._start_tick = Some(start);
        tree.marker = Some("TESSERA_JOB=wrong".into());
        tree.signal(0, libc::SIGKILL); // changed marker must not be signalled
        let alive = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = super::super::tests::wait_child(&mut child);
        assert!(alive);
    }

    #[test]
    fn descriptor_budget_subprocess_case() {
        if std::env::var_os("TESSERA_FD_BUDGET_CASE").is_none() {
            return;
        }
        let limit = libc::rlimit {
            rlim_cur: 64,
            rlim_max: 64,
        };
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
        if !real_capability_for_test() {
            return;
        }
        for _ in 0..12 {
            let mut handles = Vec::new();
            loop {
                match open_pidfd(std::process::id() as i32) {
                    Ok(fd) => handles.push(fd),
                    Err(error) if open_fallback(&error) => {
                        eprintln!("SKIP real-pidfd budget: {error}");
                        return;
                    }
                    Err(error) => {
                        assert_eq!(error.raw_os_error(), Some(libc::EMFILE));
                        break;
                    }
                }
            }
            assert!(handles.len() <= 8);
            drop(handles);
            assert_eq!(HELD_HANDLES.load(std::sync::atomic::Ordering::Relaxed), 0);
        }
    }

    #[test]
    fn low_rlimit_repeated_handle_budget_releases_descriptors() {
        super::super::tests::subprocess_check(
            "tools::bash::tree::tests::descriptor_budget_subprocess_case",
            &[("TESSERA_FD_BUDGET_CASE", "1")],
            Duration::from_secs(10),
        );
    }

    #[test]
    fn external_capture_retains_descendant_before_wait_reaps_leader() {
        if !super::super::tests::cleanup_fixture(
            "tools::bash::tree::tests::external_capture_retains_descendant_before_wait_reaps_leader",
        ) {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let ready = temp.path().join("ready");
        let release = temp.path().join("release");
        let mut leader = std::process::Command::new("/bin/sh")
            .arg("-c").arg(format!("env -i /bin/sh -c 'trap \"\" TERM; exec /bin/sleep 3036' & echo $! > '{}'; while test ! -f '{}'; do sleep 0.01; done", ready.display(), release.display())).spawn().unwrap();
        let mut tree = external_tree(leader.id() as i32).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let descendant = loop {
            if let Ok(text) = std::fs::read_to_string(&ready)
                && let Ok(pid) = text.trim().parse::<i32>()
            {
                break pid;
            }
            assert!(
                Instant::now() < deadline,
                "child did not publish a complete ready pid"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        let mut table = Table::following(leader.id() as i32);
        table.look();
        tree.observe(&table);
        assert!(tree.held.len() >= 2);
        std::fs::write(release, b"release").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while leader.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "external leader did not exit");
            std::thread::sleep(Duration::from_millis(5));
        }
        let stopped = tree.stop(Duration::from_millis(50));
        assert!(stopped.left.is_empty(), "{stopped:?}");
        super::super::tests::reaped_disappearance(&[leader.id() as i32, descendant]);
    }
}
