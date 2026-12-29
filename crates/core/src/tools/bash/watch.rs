//! One thread looks after everything the server started, and there is no such thread while nothing runs.
//!
//! What sits in a group of its own (`groups.rs`) needs no looking after: the kernel wakes the thread when the last
//! process of a group is gone, and the group is taken away. A program can leave its group, though
//! (`systemd-run --scope`), so four times a second the thread asks for one number, the one the machine gave the
//! process it started last. When that changed it reads the processes that are new, and what belonged to a group
//! once is remembered for Stop as long as it runs, also when nothing is left in the group itself.
//!
//! Commands without a group are followed in the same way: their descendants are found among the new processes, in
//! one list for all commands, and held so that Stop reaches them. A process is read when it is new and not again,
//! so this costs the same on a machine with a hundred processes and with ten thousand.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use super::tree::{Tree, is_process, marker_of, processes, stat};
use crate::groups::{self, Group};

const TICK: Duration = Duration::from_millis(250);
/// A program starts most of what it needs at once, and may let go of it right away.
const STARTING: Duration = Duration::from_secs(2);
const SOON: Duration = Duration::from_millis(20);
/// When a new process is read again: it appears before `exec` gives it its own environment.
pub(super) const SETTLES: Duration = Duration::from_secs(1);
/// With more new numbers than this since the last look, reading the whole list costs less than trying each.
const MANY: i32 = 512;

struct Kept {
    group: Arc<Group>,
    /// Tells when the last process is gone. None: it is, and the group too, but something that left it runs on.
    events: Option<File>,
    /// Something may have changed since it was looked at.
    changed: bool,
    /// The one that left it and was seen running last, by number and start time.
    stray: Option<(i32, u64)>,
}

impl Kept {
    /// Whether anybody could still stop what this group's command started.
    fn wanted(&self) -> bool {
        Arc::strong_count(&self.group) > 1
    }

    /// Take the group away if nothing is left in it. False: nothing of it is left to look after.
    fn stays(&mut self, table: &mut Table) -> bool {
        if let Some(events) = &mut self.events {
            self.changed = self.changed && !groups::populated(events);
            // Not empty after all, or not to be removed right now: next time.
            if !(self.changed && self.group.remove()) {
                return true;
            }
            self.events = None;
            self.changed = false;
            // Also what left it just before the end.
            table.look();
        }
        self.stray = self.wanted().then(|| table.stray(self)).flatten();
        self.stray.is_some()
    }
}

struct State {
    awake: bool,
    groups: Vec<Kept>,
    trees: Vec<Weak<Mutex<Tree>>>,
    /// The last program started this long ago.
    started: Option<Instant>,
    /// Programs started since the last look, and the groups they were put in.
    new: Vec<(i32, Option<Arc<str>>)>,
}

static STATE: Mutex<State> = Mutex::new(State {
    awake: false,
    groups: Vec::new(),
    trees: Vec::new(),
    started: None,
    new: Vec::new(),
});
static TABLE: LazyLock<Mutex<Table>> = LazyLock::new(Default::default);
/// Wakes the thread when there is something new to look after.
static BELL: LazyLock<Option<OwnedFd>> = LazyLock::new(|| {
    // SAFETY: a new descriptor that nobody else owns.
    unsafe {
        let fd = libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK);
        (fd >= 0).then(|| OwnedFd::from_raw_fd(fd))
    }
});

/// Follow what a program starts, from its first process on. In a group of its own it needs nobody to.
pub(super) fn follow(tree: Tree, first: i32) -> Arc<Mutex<Tree>> {
    let grouped = tree.has_group();
    let tree = Arc::new(Mutex::new(tree));
    if !grouped {
        let followed = Arc::downgrade(&tree);
        enlist(Some((first, None)), |state| state.trees.push(followed));
    }
    tree
}

/// Take a group away as soon as nothing runs in it any more. `first`: the program it was made for.
pub(crate) fn remove_when_empty(group: Arc<Group>, first: Option<i32>) {
    if let Ok(events) = group.events() {
        let first = first.map(|pid| (pid, Some(group.name())));
        enlist(first, |state| {
            state.groups.push(Kept {
                group,
                events: Some(events),
                changed: true,
                stray: None,
            })
        });
    }
}

fn enlist(first: Option<(i32, Option<Arc<str>>)>, add: impl FnOnce(&mut State)) {
    let mut state = STATE.lock();
    add(&mut state);
    if let Some(first) = first {
        state.new.push(first);
        state.started = Some(Instant::now());
    }
    if state.awake {
        if let Some(bell) = &*BELL {
            // SAFETY: eight bytes to a descriptor that stays open as long as the process runs.
            unsafe { libc::write(bell.as_raw_fd(), (&1u64 as *const u64).cast(), 8) };
        }
        return;
    }
    // Without it (no room for another thread) Stop still looks for itself.
    state.awake = std::thread::Builder::new()
        .name("tessera-watch".into())
        .stack_size(256 * 1024)
        .spawn(run)
        .is_ok();
}

/// Asked of the kernel itself: glibc has a function for it only since 2.30, and Tessera's releases run
/// on systems with 2.28.
fn this_thread() -> i32 {
    // SAFETY: no arguments, can't fail.
    unsafe { libc::syscall(libc::SYS_gettid) as i32 }
}

fn run() {
    TABLE.lock().begin(this_thread());
    loop {
        let (new, trees) = {
            let mut state = STATE.lock();
            state.trees.retain(|tree| tree.strong_count() > 0);
            let trees: Vec<_> = state.trees.iter().filter_map(Weak::upgrade).collect();
            (std::mem::take(&mut state.new), trees)
        };
        let ended: Vec<_> = {
            let mut table = TABLE.lock();
            table.markers = !trees.is_empty();
            for (first, own) in new {
                table.expect(first, own);
            }
            table.look();
            // One that can't be had is being stopped, and that looks for itself.
            trees
                .iter()
                .filter(|tree| {
                    tree.try_lock()
                        .is_some_and(|mut tree| !tree.observe(&table))
                })
                .map(Arc::downgrade)
                .collect()
        };
        drop(trees);
        let (mut fds, wait) = {
            let mut state = STATE.lock();
            state
                .trees
                .retain(|tree| !ended.iter().any(|ended| ended.ptr_eq(tree)));
            let mut table = TABLE.lock();
            state.groups.retain_mut(|kept| kept.stays(&mut table));
            if state.groups.is_empty() && state.trees.is_empty() && state.new.is_empty() {
                state.awake = false;
                *table = Table::default();
                return;
            }
            let bell = BELL.iter().map(|bell| (bell.as_raw_fd(), libc::POLLIN));
            let groups = state.groups.iter().filter_map(|kept| kept.events.as_ref());
            let fds: Vec<_> = bell
                .chain(groups.map(|events| (events.as_raw_fd(), libc::POLLPRI)))
                .map(|(fd, events)| libc::pollfd {
                    fd,
                    events,
                    revents: 0,
                })
                .collect();
            let looking = !state.trees.is_empty()
                || state
                    .groups
                    .iter()
                    .any(|kept| kept.changed || kept.wanted());
            let wait = match state.started {
                _ if !looking => -1,
                Some(at) if at.elapsed() < STARTING => SOON.as_millis() as i32,
                _ => TICK.as_millis() as i32,
            };
            (fds, wait)
        };
        // SAFETY: the descriptors live in the bell and in the list only this thread takes from.
        let hit = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, wait) };
        if hit > 0 {
            if let Some(bell) = &*BELL {
                let mut rung = [0u8; 8];
                // SAFETY: at most eight bytes into a buffer of eight; it never blocks.
                unsafe { libc::read(bell.as_raw_fd(), rung.as_mut_ptr().cast(), 8) };
            }
            for kept in &mut STATE.lock().groups {
                let fd = kept.events.as_ref().map(|events| events.as_raw_fd());
                kept.changed |= fds.iter().any(|hit| Some(hit.fd) == fd && hit.revents != 0);
            }
        }
    }
}

/// What once belonged to this group and sits outside of it now, by number and start time.
pub(super) fn strays(group: &Group) -> HashMap<i32, u64> {
    let mut table = TABLE.lock();
    // Without the thread there is nothing to go on from.
    if table.newest.is_some() || !table.seen.is_empty() {
        table.look();
    }
    table
        .of(group)
        .filter(|(pid, _)| !group.holds(*pid))
        .collect()
}

/// The processes of a program that made itself a process group (a browser), without searching the machine for them
/// each time somebody asks.
pub(crate) struct ProcessGroup {
    leader: i32,
    table: Table,
}

impl ProcessGroup {
    pub(crate) fn of(leader: u32) -> Self {
        let leader = leader as i32;
        let mut table = Table::default();
        table.begin(leader);
        table.look_from(leader);
        Self { leader, table }
    }

    /// Those that ended lately may still be among them.
    pub(crate) fn members(&mut self) -> Vec<i32> {
        self.table.look();
        let seen = self.table.seen.iter();
        seen.filter(|(_, seen)| seen.group == self.leader)
            .map(|(&pid, _)| pid)
            .collect()
    }
}

struct Seen {
    ppid: i32,
    group: i32,
    start: u64,
    /// The job named in its environment.
    marker: Option<String>,
    /// The group it was put in, or sat in when it was new; for one that sat in none, its parent's.
    owner: Option<Arc<str>>,
}

/// The processes that are newer than what is looked after. These are candidates: each one is opened and checked
/// again before a command counts it as its own, and stopping a command reads everything afresh.
#[derive(Default)]
pub(super) struct Table {
    seen: HashMap<i32, Seen>,
    children: HashMap<i32, Vec<i32>>,
    marked: HashMap<String, Vec<i32>>,
    /// The number the machine had given out last at the last look.
    newest: Option<i32>,
    /// Up to here every number was tried twice: one is given out a moment before its process can be found.
    tried: i32,
    numbers: Option<File>,
    /// Programs that were just put in a group, until the next look. They may have left it by then.
    placed: HashMap<i32, Arc<str>>,
    /// Commands without a group are followed, and those are known by the marker in their environment too.
    markers: bool,
    /// Whose environment is read once more.
    unsettled: VecDeque<(Instant, i32)>,
    /// How many were left when those that ended were last dropped.
    kept: usize,
    /// Goes up when there is something new, so that nobody searches the same list twice.
    pub(super) news: u64,
}

impl Table {
    /// The file with the machine's newest number, if that can be relied on here. Some containers are shown a file
    /// that isn't the kernel's own, or a number that never changes. `started`: a number given out just now.
    fn begin(&mut self, started: i32) {
        self.numbers = File::open("/proc/loadavg")
            .ok()
            .filter(crate::platform::kernels_own);
        if self.newest_now().is_none_or(|newest| newest < started) {
            self.numbers = None;
        }
    }

    fn newest_now(&self) -> Option<i32> {
        let mut text = [0u8; 128];
        let len = self.numbers.as_ref()?.read_at(&mut text, 0).ok()?;
        let text = std::str::from_utf8(&text[..len]).ok()?;
        text.split_whitespace().nth(4)?.parse().ok()
    }

    pub(super) fn children(&self, parent: i32) -> &[i32] {
        self.children.get(&parent).map_or(&[], Vec::as_slice)
    }

    pub(super) fn marked(&self, marker: &str) -> &[i32] {
        self.marked.get(marker).map_or(&[], Vec::as_slice)
    }

    /// What belonged to this group once, as far as it was seen, by number and start time.
    fn of(&self, group: &Group) -> impl Iterator<Item = (i32, u64)> {
        let was_in = |seen: &Seen| matches!(&seen.owner, Some(own) if group.covers(own));
        let seen = self.seen.iter().filter(move |(_, seen)| was_in(seen));
        seen.map(|(&pid, seen)| (pid, seen.start))
    }

    /// One that left this group, which nothing is left in, and still runs.
    fn stray(&self, kept: &Kept) -> Option<(i32, u64)> {
        let runs = |&(pid, start): &(i32, u64)| match stat(pid) {
            Ok(now) => now.is_some_and(|now| now.start == start),
            Err(_) => true,
        };
        kept.stray
            .filter(runs)
            .or_else(|| self.of(&kept.group).find(runs))
    }

    /// A program that was just started, and the group it was put in.
    fn expect(&mut self, first: i32, own: Option<Arc<str>>) {
        self.look_from(first);
        self.placed.extend(own.map(|own| (first, own)));
    }

    /// Look at everything from this number on, again if need be.
    fn look_from(&mut self, first: i32) {
        let known = first - 1;
        self.tried = self.newest.map_or(known, |_| self.tried.min(known));
        self.newest = Some(self.newest.map_or(known, |last| last.min(known)));
    }

    /// Read what was started since the last look.
    pub(super) fn look(&mut self) {
        let (last, newest) = (self.newest, self.newest_now());
        let crowded = self.seen.len() > self.kept * 2 + 512;
        let new: Vec<i32> = match (last, newest) {
            (Some(last), Some(newest))
                if !crowded && last <= newest && (0..=MANY).contains(&(newest - self.tried)) =>
            {
                (self.tried + 1..=newest)
                    .filter(|pid| *pid > last || !self.seen.contains_key(pid))
                    .filter(|pid| is_process(*pid))
                    .collect()
            }
            _ => {
                // Unreadable right now: the next look tries again.
                let Ok(all) = processes() else { return };
                let all: HashSet<i32> = all.into_iter().collect();
                self.seen.retain(|pid, _| all.contains(pid));
                self.kept = self.seen.len();
                self.index();
                // A number in use may be another process's by now: they are given out in order, and start over.
                let given = |pid: i32| match (last, newest) {
                    (Some(last), Some(newest)) if last <= newest => pid > last && pid <= newest,
                    (Some(last), Some(newest)) => pid > last || pid <= newest,
                    _ => false,
                };
                let mut new: Vec<i32> = all
                    .into_iter()
                    .filter(|pid| given(*pid) || !self.seen.contains_key(pid))
                    .collect();
                new.sort_unstable();
                new
            }
        };
        self.tried = last.or(newest).unwrap_or(0);
        self.newest = newest;
        let now = Instant::now();
        for pid in new {
            self.add(pid, now);
        }
        self.placed.clear();
        while let Some(&(since, pid)) = self.unsettled.front()
            && now.duration_since(since) >= SETTLES
        {
            self.unsettled.pop_front();
            self.mark(pid);
        }
    }

    fn add(&mut self, pid: i32, now: Instant) {
        // Gone already, or not to be read: nothing to follow.
        let Ok(Some(proc)) = stat(pid) else { return };
        let parents = || {
            let parent = self.seen.get(&proc.ppid).filter(|p| p.owner.is_some())?;
            // The number may be another process's by now, one that wasn't read yet.
            let other = matches!(stat(proc.ppid), Ok(Some(now)) if now.start != parent.start);
            parent.owner.clone().filter(|_| !other)
        };
        let placed = self.placed.get(&pid).cloned();
        let owner = placed
            .or_else(|| groups::ours(pid).map(Into::into))
            .or_else(parents);
        self.children.entry(proc.ppid).or_default().push(pid);
        self.seen.insert(
            pid,
            Seen {
                ppid: proc.ppid,
                group: proc.group,
                start: proc.start,
                marker: None,
                owner,
            },
        );
        self.news += 1;
        if self.markers {
            self.mark(pid);
            self.unsettled.push_back((now, pid));
        }
    }

    fn mark(&mut self, pid: i32) {
        let Some(seen) = self.seen.get_mut(&pid) else {
            return;
        };
        let marker = marker_of(pid);
        if let Some(marker) = marker.filter(|marker| seen.marker.as_ref() != Some(marker)) {
            seen.marker = Some(marker.clone());
            self.marked.entry(marker).or_default().push(pid);
            self.news += 1;
        }
    }

    fn index(&mut self) {
        self.children.clear();
        self.marked.clear();
        for (&pid, seen) in &self.seen {
            self.children.entry(seen.ppid).or_default().push(pid);
            if let Some(marker) = &seen.marker {
                self.marked.entry(marker.clone()).or_default().push(pid);
            }
        }
    }
}

#[cfg(test)]
pub(super) fn awake() -> bool {
    STATE.lock().awake
}

#[cfg(test)]
mod tests {
    use super::super::tree::{PROC_READS, ProcReads};
    use super::*;

    impl Table {
        /// As the thread has it for a program that just started.
        pub(in super::super) fn following(first: i32) -> Self {
            let mut table = Self::default();
            table.begin(1);
            table.markers = true;
            table.look_from(first);
            table
        }
    }

    fn sleeper() -> std::process::Child {
        std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap()
    }

    /// What was read since the last call: how often all processes were listed, and whether this one was read.
    fn reads(pid: u32) -> (usize, bool) {
        let reads = PROC_READS.with_borrow_mut(std::mem::take);
        (reads.scans, reads.stats.contains_key(&(pid as i32)))
    }

    #[test]
    fn only_what_is_new_is_read_and_the_machine_is_never_searched() {
        let mut first = sleeper();
        let mut table = Table::following(first.id() as i32);
        assert!(table.numbers.is_some(), "the kernel's own file is there");
        PROC_READS.with_borrow_mut(|reads| *reads = ProcReads::default());
        table.look();
        assert_eq!(reads(first.id()), (0, true));
        table.look();
        table.look();
        assert_eq!(reads(first.id()), (0, false));
        let mut second = sleeper();
        table.look();
        assert_eq!(reads(second.id()), (0, true));
        let me = std::process::id() as i32;
        for child in [&first, &second] {
            assert!(table.children(me).contains(&(child.id() as i32)));
        }
        // More were started than are worth trying one by one, and the numbers began anew: the list is read once.
        for (newest, tried) in [(1, 1), (i32::MAX - 1, i32::MAX - 1)] {
            (table.newest, table.tried) = (Some(newest), tried);
            table.look();
            assert_eq!(reads(first.id()), (1, true));
            // The numbers from before are tried once more, which here means the list again.
            table.look();
            reads(first.id());
            table.look();
            assert_eq!(reads(first.id()), (0, false));
        }
        for child in [&mut first, &mut second] {
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    /// Some containers don't tell the newest number, or a made-up one.
    #[test]
    fn without_the_newest_number_unknown_processes_are_found_by_name() {
        let mut first = sleeper();
        let mut table = Table::following(first.id() as i32);
        table.begin(i32::MAX);
        assert!(table.numbers.is_none(), "a number that can't be right");
        table.look();
        PROC_READS.with_borrow_mut(|reads| *reads = ProcReads::default());
        table.look();
        assert_eq!(reads(first.id()), (1, false), "known ones are read again");
        let mut second = sleeper();
        table.look();
        assert_eq!(reads(second.id()), (1, true));
        for child in [&mut first, &mut second] {
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    /// What a program starts after it left its group belongs to that group too, and nobody else's does: not by a
    /// number that was the program's before.
    #[test]
    fn a_child_of_one_that_left_its_group_belongs_to_it_and_to_no_number() {
        let me = std::process::id() as i32;
        let start = stat(me).unwrap().unwrap().start;
        for (seen, belongs) in [(start, true), (start + 1, false)] {
            let mut child = sleeper();
            let mut table = Table::default();
            table.begin(1);
            let left = Seen {
                ppid: 1,
                group: 1,
                start: seen,
                marker: None,
                owner: Some("/of/a/command".into()),
            };
            table.seen.insert(me, left);
            table.look_from(child.id() as i32);
            table.look();
            let owner = &table.seen[&(child.id() as i32)].owner;
            assert_eq!(owner.as_deref(), belongs.then_some("/of/a/command"));
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    #[test]
    fn a_thread_is_not_taken_for_a_process() {
        let (tid, tell) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            tid.send(this_thread()).unwrap();
            std::thread::park();
        });
        assert!(!is_process(tell.recv().unwrap()));
        assert!(is_process(std::process::id() as i32));
        thread.thread().unpark();
        thread.join().unwrap();
    }
}
