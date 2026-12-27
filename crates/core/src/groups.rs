//! Everything the server starts gets a control group of its own, where Linux lets it (cgroup v2 and a service with
//! `Delegate=`). The kernel then knows what belongs to a command, also what detached itself, without anybody
//! looking through the processes of the machine, and ends all of it at once. The server sits in a group beside
//! them, so that the processor can be shared between it and the chats, and between the chats:
//!
//! ```text
//! <service>/server            the server itself
//! <service>/chats/<chat>/…   a command, a Claude Code process; a helper's belong to the chat it works for
//! <service>/tools/…          language servers and whatever else belongs to no single chat
//! ```
//!
//! Where the service may also divide the processor (`Delegate=yes` in a system or user manager that has the `cpu`
//! controller itself), every chat gets the same part of a full one, whatever it runs, and the one somebody looks at
//! more. Elsewhere commands are only nicer than the server (`bash::yield_to_server`).
//!
//! Where that can't be had (a service file from before, a container, no cgroup v2, another system) [`place`] gives
//! nothing, and processes are followed through one shared look at the process list (`tools/bash/watch.rs`).

#[cfg(not(target_os = "linux"))]
pub fn settle() {}
#[cfg(not(target_os = "linux"))]
pub(crate) fn favor(_: &std::collections::HashSet<String>) {}

#[cfg(all(test, target_os = "linux"))]
pub(crate) use linux::in_use;
#[cfg(target_os = "linux")]
pub use linux::settle;
#[cfg(target_os = "linux")]
pub(crate) use linux::{Group, favor, folder, ours, populated, spawn, take, unit_of};

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::{HashMap, HashSet};
    use std::fs::File;
    use std::io::{self, Read, Seek};
    use std::os::fd::AsRawFd;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, LazyLock, OnceLock};
    use std::time::{Duration, Instant};

    use parking_lot::Mutex;

    use crate::platform::Start;

    /// The service's own folder, once the server sits in it.
    struct Home {
        dir: PathBuf,
        /// The same as processes see it in `/proc/<pid>/cgroup`.
        own: String,
    }
    static HOME: OnceLock<Option<Home>> = OnceLock::new();

    fn home() -> Option<&'static Home> {
        HOME.get()?.as_ref()
    }

    #[cfg(test)]
    pub(crate) fn in_use() -> bool {
        home().is_some()
    }

    /// Give the server its own group, once and before it starts anything. Where it can't be had nothing changes.
    pub fn settle() {
        if HOME.get().is_some() {
            return;
        }
        let found = find().filter(|home| move_in(&home.dir));
        if HOME.set(found).is_ok()
            && let Some(home) = home()
        {
            let shared = share(&home.dir);
            tracing::info!(
                shared,
                "everything this server starts gets a control group of its own"
            );
            sweep(home);
        }
    }

    /// The server comes first when the processor is full: it needs little, and everybody waits for it.
    const SERVER: u32 = 1000;
    /// What the system gives every group.
    const USUAL: u32 = 100;
    /// A chat somebody has in front of them.
    const FAVORED: u32 = 300;

    /// Divide the processor between the groups, where that was left to this service.
    pub(super) fn share(dir: &Path) -> bool {
        let has = |file: &str| {
            std::fs::read_to_string(dir.join(file))
                .is_ok_and(|kinds| kinds.split_whitespace().any(|kind| kind == "cpu"))
        };
        if !has("cgroup.controllers") {
            return false;
        }
        // Not while something sits beside the groups. In a container that may be its first process, the program that
        // started us. Anywhere else that one is the system's own and has a place of its own, which it can't do without.
        let beside = std::fs::read_to_string(dir.join("cgroup.procs")).unwrap_or_default();
        if beside.lines().any(|pid| pid == "1") {
            let _ = put(&dir.join("server/cgroup.procs"), "1");
        }
        put(&dir.join("cgroup.subtree_control"), "+cpu")
            && put(&dir.join("chats/cgroup.subtree_control"), "+cpu")
            && put(&dir.join("server/cpu.weight"), &SERVER.to_string())
    }

    static LOOKED_AT: Mutex<Option<HashSet<String>>> = Mutex::new(None);

    /// The chats somebody has in front of them get more of a full processor than the others.
    pub(crate) fn favor(chats: &HashSet<String>) {
        let Some(home) = home() else { return };
        let mut now = LOOKED_AT.lock();
        let before = now.replace(chats.clone()).unwrap_or_default();
        for (chat, weight) in (before.difference(chats).map(|chat| (chat, USUAL)))
            .chain(chats.difference(&before).map(|chat| (chat, FAVORED)))
        {
            // (One that runs nothing has no group.)
            weigh(&home.dir.join("chats").join(plain(chat)), weight);
        }
    }

    fn weigh(dir: &Path, weight: u32) {
        put(&dir.join("cpu.weight"), &weight.to_string());
    }

    fn find() -> Option<Home> {
        let own = std::fs::read_to_string("/proc/self/cgroup").ok()?;
        let own = own.lines().find_map(|l| l.strip_prefix("0::"))?;
        let mounts = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
        let dir = folder(&mounts, own, "cgroup2")?;
        // Started anew in place, it begins where it sat before. With company there it is somebody else's place: a
        // server started from a terminal of another one.
        let alone = || {
            std::fs::read_to_string(dir.join("cgroup.procs"))
                .is_ok_and(|pids| pids.trim() == std::process::id().to_string())
        };
        let (dir, own) = match own.strip_suffix("/server") {
            Some(above) if dir.with_file_name("chats").is_dir() && alone() => {
                (dir.parent()?.to_path_buf(), above)
            }
            _ => (dir, own),
        };
        // The machine's own root group has no such file, and it is nobody's to divide.
        (dir.join("cgroup.events").exists() && delegated(own)).then(|| Home {
            dir,
            own: own.trim_end_matches('/').to_string(),
        })
    }

    /// Where a path from `/proc/self/cgroup` lies in the file system, by `/proc/self/mountinfo`. `kind`: "cgroup2",
    /// or one of the trees that older systems have for each kind ("cpu").
    pub(crate) fn folder(mounts: &str, own: &str, kind: &str) -> Option<PathBuf> {
        // Started from outside of what this container sees.
        if own.split('/').any(|part| part == "..") {
            return None;
        }
        mounts.lines().find_map(|line| {
            let (mount, about) = line.split_once(" - ")?;
            let mut about = about.split(' ');
            let (system, options) = (about.next()?, about.nth(1)?);
            if system != kind && (system != "cgroup" || options.split(',').all(|o| o != kind)) {
                return None;
            }
            let mut fields = mount.split(' ').skip(3);
            let (root, at) = (fields.next()?, fields.next()?);
            let below = match root {
                "/" => own,
                _ => own
                    .strip_prefix(root)
                    .filter(|rest| rest.is_empty() || rest.starts_with('/'))?,
            };
            Some(PathBuf::from(format!("{at}{below}")))
        })
    }

    /// The unit a group belongs to, and whether a user's own systemd runs it.
    pub(crate) fn unit_of(own: &str) -> Option<(&str, bool)> {
        let is_unit = |part: &&str| part.ends_with(".service") || part.ends_with(".scope");
        let unit = own.split('/').rfind(is_unit)?;
        let above = own.rsplit_once(unit)?.0;
        let user = above
            .split('/')
            .any(|part| part.starts_with("user@") && part.ends_with(".service"));
        Some((unit, user))
    }

    /// Whether systemd leaves this group to us (`Delegate=`): in any other unit the groups are systemd's to change.
    /// Without systemd, whoever let us write there gave it to us.
    pub(super) fn delegated(own: &str) -> bool {
        if !Path::new("/run/systemd/system").exists() {
            return true;
        }
        let Some((unit, user)) = unit_of(own) else {
            return false;
        };
        let Some(systemctl) = tessera_secure::system_program("systemctl") else {
            return false;
        };
        let mut ask = std::process::Command::new(systemctl);
        if user {
            ask.arg("--user");
        }
        ask.args(["show", "--property=Delegate", "--value", "--", unit])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        let Ok(mut child) = ask.spawn() else {
            return false;
        };
        // The answer takes milliseconds. A system that can't give it must not hold up the start.
        let until = Instant::now() + Duration::from_secs(2);
        while matches!(child.try_wait(), Ok(None)) {
            if Instant::now() >= until {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
            std::thread::sleep(Duration::from_millis(3));
        }
        let mut said = String::new();
        child
            .stdout
            .take()
            .is_some_and(|mut out| out.read_to_string(&mut said).is_ok())
            && said.trim() == "yes"
    }

    fn move_in(dir: &Path) -> bool {
        const PARTS: [&str; 3] = ["chats", "tools", "server"];
        let made = PARTS
            .iter()
            .all(|part| match std::fs::create_dir(dir.join(part)) {
                Ok(()) => true,
                Err(e) => e.kind() == io::ErrorKind::AlreadyExists,
            });
        if made
            && put(
                &dir.join("server/cgroup.procs"),
                &std::process::id().to_string(),
            )
        {
            return true;
        }
        for part in PARTS {
            let _ = std::fs::remove_dir(dir.join(part));
        }
        false
    }

    /// Write to a control file. Unlike `fs::write` it never tries to make one.
    fn put(file: &Path, value: &str) -> bool {
        std::fs::OpenOptions::new()
            .write(true)
            .open(file)
            .and_then(|mut f| io::Write::write_all(&mut f, value.as_bytes()))
            .is_ok()
    }

    /// What a server that crashed left behind: empty groups go now, the others when what runs in them has ended. It
    /// may have been stopped halfway, so it is let go on.
    fn sweep(home: &Home) {
        let chats = folders(&home.dir.join("chats"));
        let left = chats.iter().flat_map(|chat| folders(chat));
        for dir in left.chain(folders(&home.dir.join("tools"))) {
            put(&dir.join("cgroup.freeze"), "0");
            if let Some(group) = Group::at(home, dir) {
                crate::tools::bash::remove_when_empty(Arc::new(group), None);
            }
        }
        for chat in chats {
            let _ = std::fs::remove_dir(chat);
        }
    }

    fn folders(dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect()
    }

    /// A name that is safe as a folder's, whatever the ID looked like.
    pub(super) fn plain(name: &str) -> String {
        name.chars()
            .take(64)
            .map(|c| match c {
                'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' => c,
                _ => '-',
            })
            .collect()
    }

    /// A new group for something about to start, for a chat or for nobody in particular.
    fn place(chat: Option<&str>, name: &str) -> Option<Group> {
        let home = home()?;
        let above = match chat {
            Some(chat) => home.dir.join("chats").join(plain(chat)),
            None => home.dir.join("tools"),
        };
        // The chat's own folder goes with its last command, which may be this very moment.
        for _ in 0..4 {
            if std::fs::create_dir(&above).is_ok()
                && let Some(chat) = chat
                && (LOOKED_AT.lock().as_ref()).is_some_and(|chats| chats.contains(chat))
            {
                weigh(&above, FAVORED);
            }
            let id = crate::util::new_id();
            let dir = above.join(format!("{}-{}", plain(name), &id[14..]));
            if std::fs::create_dir(&dir).is_ok() {
                return Group::at(home, dir);
            }
        }
        None
    }

    type Started = HashMap<u32, (Instant, Arc<Group>)>;
    /// Groups of programs that just started, until whoever looks after the program takes them.
    static STARTED: LazyLock<Mutex<Started>> = LazyLock::new(Default::default);

    /// Start a program, where possible in a group of its own that it sits in before it runs. [`take`] gives the group.
    pub(crate) fn spawn(
        cmd: &mut tokio::process::Command,
        start: Start,
    ) -> io::Result<tokio::process::Child> {
        let chat = match start {
            Start::Quiet => return cmd.spawn(),
            Start::Agent => None,
            Start::Chat(chat) => Some(chat),
        };
        let name = Path::new(cmd.as_std().get_program()).file_name();
        let name = name.unwrap_or_default().to_string_lossy().into_owned();
        let group = place(chat, &name).filter(|group| group.enter(cmd));
        let child = cmd.spawn()?;
        let pid = child.id().unwrap_or(0);
        // Not let in: it runs all the same, and is followed like everything that has no group.
        let group = group.filter(|group| group.holds(pid as i32)).map(Arc::new);
        let mut started = STARTED.lock();
        // Nobody came for these, and nothing runs in them any more.
        started.retain(|_, (since, group)| {
            since.elapsed() < Duration::from_secs(60) || Arc::strong_count(group) > 1
        });
        match group {
            Some(group) => {
                crate::tools::bash::remove_when_empty(group.clone(), Some(pid as i32));
                started.insert(pid, (Instant::now(), group));
            }
            // The number may have been another program's before.
            None => {
                started.remove(&pid);
            }
        }
        Ok(child)
    }

    /// The group of the program that was started with this number, once.
    pub(crate) fn take(pid: u32) -> Option<Arc<Group>> {
        STARTED.lock().remove(&pid).map(|(_, group)| group)
    }

    /// One command's group. What it starts is born in it, and only leaves it by being moved.
    pub(crate) struct Group {
        dir: PathBuf,
        /// Its path as a process sees it in `/proc/<pid>/cgroup`.
        own: String,
        /// What everything in it had used when it was taken away, in seconds.
        total: OnceLock<f64>,
    }

    impl Group {
        fn at(home: &Home, dir: PathBuf) -> Option<Self> {
            let below = dir.strip_prefix(&home.dir).ok()?.to_str()?;
            let own = format!("{}/{below}", home.own);
            let total = OnceLock::new();
            Some(Self { dir, own, total })
        }

        #[cfg(test)]
        pub(crate) fn for_test(dir: PathBuf) -> Self {
            let own = "/of/a/test".to_string();
            let total = OnceLock::new();
            Self { dir, own, total }
        }

        /// The program joins before it starts to run, so nothing it does happens outside.
        fn enter(&self, cmd: &mut tokio::process::Command) -> bool {
            let procs = std::fs::OpenOptions::new()
                .write(true)
                .open(self.dir.join("cgroup.procs"));
            let Ok(procs) = procs else { return false };
            // SAFETY: one write to a descriptor the closure owns.
            unsafe {
                cmd.pre_exec(move || {
                    libc::write(procs.as_raw_fd(), c"0".as_ptr().cast(), 1);
                    Ok(())
                });
            }
            true
        }

        /// Whether this process sits in the group, or in one made inside of it.
        pub(crate) fn holds(&self, pid: i32) -> bool {
            of_process(pid).is_some_and(|own| self.covers(&own))
        }

        pub(crate) fn covers(&self, own: &str) -> bool {
            own.strip_prefix(&self.own)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        }

        /// Its path as a process sees it.
        pub(crate) fn name(&self) -> Arc<str> {
            self.own.as_str().into()
        }

        /// Everything in it now, with what sits in groups made inside of it (containers do that). A group that was
        /// taken away is empty; one that can't be read is an error, not an empty one.
        pub(crate) fn members(&self) -> io::Result<HashSet<i32>> {
            fn collect(dir: &Path, found: &mut HashSet<i32>) -> io::Result<()> {
                let text = match std::fs::read_to_string(dir.join("cgroup.procs")) {
                    Err(error) if gone(&error) => return Ok(()),
                    text => text?,
                };
                // 0: a process of another PID namespace, which this one can't name.
                let numbers = text.lines().filter_map(|l| l.parse::<i32>().ok());
                found.extend(numbers.filter(|pid| *pid > 0));
                match std::fs::read_dir(dir) {
                    Err(error) if gone(&error) => Ok(()),
                    inner => inner?.flatten().try_for_each(|inner| {
                        if inner.file_type().is_ok_and(|kind| kind.is_dir()) {
                            collect(&inner.path(), found)?;
                        }
                        Ok(())
                    }),
                }
            }
            let mut found = HashSet::new();
            collect(&self.dir, &mut found)?;
            Ok(found)
        }

        /// Processor time used by everything that ever ran in it, in seconds.
        pub(crate) fn used(&self) -> Option<f64> {
            (self.total.get().copied()).or_else(|| self.counted("cpu.stat", "usage_usec "))
        }

        /// How long something in it was ready to run while others had the processor, in seconds. `None`: this Linux
        /// doesn't count that for groups.
        pub(crate) fn held_up(&self) -> Option<f64> {
            static WHOLE: LazyLock<bool> = LazyLock::new(|| {
                std::fs::read_to_string("/proc/sys/kernel/osrelease")
                    .is_ok_and(|release| counts_others(&release))
            });
            WHOLE.then(|| self.counted("cpu.pressure", "some "))?
        }

        /// A time the kernel counts for the group: the last word of a line, in millionths of a second.
        fn counted(&self, file: &str, line: &str) -> Option<f64> {
            let text = std::fs::read_to_string(self.dir.join(file)).ok()?;
            let time = text.lines().find_map(|l| l.strip_prefix(line))?;
            let time = time.rsplit([' ', '=']).next()?;
            Some(time.parse::<f64>().ok()? / 1e6)
        }

        /// The file that tells when the last process is gone; the kernel wakes whoever polls it.
        pub(crate) fn events(&self) -> io::Result<File> {
            File::open(self.dir.join("cgroup.events"))
        }

        /// Nothing is left in it, for certain.
        pub(crate) fn is_empty(&self) -> bool {
            match self.events() {
                Ok(mut events) => !populated(&mut events),
                Err(error) => gone(&error),
            }
        }

        /// Wait until the last process is gone, at most this long.
        pub(crate) fn wait_empty(&self, limit: Duration) {
            let mut events = match self.events() {
                Ok(events) => events,
                Err(error) if gone(&error) => return,
                Err(_) => return std::thread::sleep(limit),
            };
            let until = Instant::now() + limit;
            while populated(&mut events) {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return;
                }
                let mut fd = libc::pollfd {
                    fd: events.as_raw_fd(),
                    events: libc::POLLPRI,
                    revents: 0,
                };
                // SAFETY: one descriptor that lives through the call.
                unsafe { libc::poll(&mut fd, 1, left.as_millis().max(1) as i32) };
            }
        }

        /// Everything in it stands still, or goes on. False: this Linux can't (before 5.2).
        pub(crate) fn freeze(&self, still: bool) -> bool {
            if !put(
                &self.dir.join("cgroup.freeze"),
                if still { "1" } else { "0" },
            ) {
                return false;
            }
            // A process deep in the kernel stops when it comes out of there: don't wait for it for long.
            let until = Instant::now() + Duration::from_millis(100);
            while still
                && !std::fs::read_to_string(self.dir.join("cgroup.events"))
                    .is_ok_and(|text| text.lines().any(|l| l == "frozen 1"))
                && Instant::now() < until
            {
                std::thread::sleep(Duration::from_millis(1));
            }
            true
        }

        /// End everything in it at once. False: this Linux can't (before 5.14).
        pub(crate) fn kill(&self) -> bool {
            put(&self.dir.join("cgroup.kill"), "1")
        }

        /// Take the group away, if nothing is left in it. The chat's folder goes with its last command.
        pub(crate) fn remove(&self) -> bool {
            fn clear(dir: &Path) -> bool {
                match std::fs::remove_dir(dir) {
                    Ok(()) => true,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => true,
                    Err(_) => {
                        folders(dir).iter().for_each(|inner| {
                            clear(inner);
                        });
                        std::fs::remove_dir(dir).is_ok()
                    }
                }
            }
            let total = self.used();
            let gone = clear(&self.dir);
            if gone && let Some(total) = total {
                let _ = self.total.set(total);
            }
            if gone
                && let Some(above) = self.dir.parent()
                && !above.ends_with("tools")
            {
                let _ = std::fs::remove_dir(above);
            }
            gone
        }
    }

    impl Drop for Group {
        /// Whoever started something is done with it: an empty group goes. One that something still runs in is
        /// removed by the thread that waits for its end.
        fn drop(&mut self) {
            if self.is_empty() {
                self.remove();
            }
        }
    }

    /// Whether a group's `cpu.pressure` holds what other groups took from it. Before Linux 5.7 it only holds what its
    /// own processes took from each other: nothing, for a program that has one and waits all the time.
    pub(super) fn counts_others(release: &str) -> bool {
        let mut numbers = release.split(['.', '-']).map(str::parse::<u32>);
        matches!((numbers.next(), numbers.next()), (Some(Ok(major)), Some(Ok(minor))) if (major, minor) >= (5, 7))
    }

    /// The group a process sits in now, if it is one of ours: a command's, or one made inside of it.
    pub(crate) fn ours(pid: i32) -> Option<String> {
        let below = |own: &str| {
            let rest = own.strip_prefix(home()?.own.as_str())?;
            (rest.starts_with("/chats/") || rest.starts_with("/tools/")).then_some(())
        };
        home()?;
        of_process(pid).filter(|own| below(own).is_some())
    }

    fn of_process(pid: i32) -> Option<String> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
        text.lines()
            .find_map(|l| l.strip_prefix("0::"))
            .map(str::to_string)
    }

    /// Whether anything still runs in the group whose events these are. Reading them also arms the next wake-up.
    pub(crate) fn populated(events: &mut File) -> bool {
        let mut text = String::new();
        let read = events
            .rewind()
            .and_then(|()| events.read_to_string(&mut text));
        match read {
            Ok(_) => text.lines().any(|l| l == "populated 1"),
            Err(error) => !gone(&error),
        }
    }

    /// The error is that the group was taken away: its files are not there, or answer no more.
    fn gone(error: &io::Error) -> bool {
        matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENODEV))
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::linux::{counts_others, delegated, folder, plain, share, unit_of};
    use std::path::PathBuf;

    #[test]
    fn systemd_is_asked_with_the_systems_own_program() {
        let test = "groups::tests::systemd_is_asked_with_the_systems_own_program";
        crate::programs::tests::nothing_from_the_path(test, || {
            delegated("/user.slice/user@1000.service/app.slice/tessera.service");
        });
    }

    #[test]
    fn a_group_is_found_where_the_system_mounted_them() {
        let own = "/user.slice/user-1000.slice/user@1000.service/app.slice/tessera.service";
        let usual = "25 30 0:23 / /sys rw,nosuid shared:7 - sysfs sysfs rw\n\
                     36 25 0:31 / /sys/fs/cgroup rw,nosuid shared:9 - cgroup2 cgroup2 rw,nsdelegate\n";
        assert_eq!(
            folder(usual, own, "cgroup2"),
            Some(PathBuf::from(format!("/sys/fs/cgroup{own}")))
        );
        // Old and new side by side: only the new kind counts, wherever it is.
        let hybrid = "33 25 0:28 / /sys/fs/cgroup/unified rw - cgroup2 cgroup2 rw\n\
                      34 25 0:29 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n";
        assert_eq!(
            folder(hybrid, "/system.slice/tessera.service", "cgroup2"),
            Some(PathBuf::from(
                "/sys/fs/cgroup/unified/system.slice/tessera.service"
            ))
        );
        assert_eq!(
            folder(hybrid, "/docker/abc", "memory"),
            Some(PathBuf::from("/sys/fs/cgroup/memory/docker/abc"))
        );
        assert_eq!(folder(hybrid, "/docker/abc", "cpu"), None);
        // A container that got only its own part of the tree.
        let part = "36 25 0:31 /docker/abc /sys/fs/cgroup ro - cgroup2 cgroup rw\n";
        assert_eq!(
            folder(part, "/docker/abc/x", "cgroup2"),
            Some(PathBuf::from("/sys/fs/cgroup/x"))
        );
        assert_eq!(folder(part, "/docker/abcd", "cgroup2"), None);
        assert_eq!(folder(usual, "/../other.scope", "cgroup2"), None);
        assert_eq!(folder("", own, "cgroup2"), None);
    }

    #[test]
    fn the_unit_is_the_innermost_one_and_known_by_its_manager() {
        assert_eq!(
            unit_of("/user.slice/user-1000.slice/user@1000.service/app.slice/tessera.service"),
            Some(("tessera.service", true))
        );
        assert_eq!(
            unit_of("/system.slice/tessera.service/server"),
            Some(("tessera.service", false))
        );
        assert_eq!(
            unit_of("/user.slice/user-1000.slice/session-3.scope"),
            Some(("session-3.scope", false))
        );
        assert_eq!(unit_of("/"), None);
    }

    /// A server run by root may move any process, also the system's first one: moved away from its own place it
    /// answers nobody any more.
    #[test]
    fn the_first_process_moves_only_when_it_sits_beside_the_groups() {
        for (beside, moved) in [("77\n", ""), ("1\n77\n", "1"), ("", "")] {
            let dir = tempfile::tempdir().unwrap();
            let file = |name: &str| dir.path().join(name);
            for part in ["server", "chats"] {
                std::fs::create_dir(file(part)).unwrap();
            }
            for name in [
                "cgroup.subtree_control",
                "chats/cgroup.subtree_control",
                "server/cgroup.procs",
                "server/cpu.weight",
            ] {
                std::fs::write(file(name), "").unwrap();
            }
            std::fs::write(file("cgroup.controllers"), "cpu memory pids\n").unwrap();
            std::fs::write(file("cgroup.procs"), beside).unwrap();
            assert!(share(dir.path()));
            let sits = std::fs::read_to_string(file("server/cgroup.procs")).unwrap();
            assert_eq!(sits, moved, "beside the groups: {beside:?}");
        }
    }

    #[test]
    fn older_kernels_dont_count_what_other_groups_took() {
        for release in ["5.4.0-100-generic", "4.18.0-500.el8_5.x86_64", "5.6.19", ""] {
            assert!(!counts_others(release), "{release}");
        }
        for release in [
            "5.7.0",
            "5.15.0-100-generic",
            "6.12.100+deb13-cloud-amd64\n",
            "7.0.1-arch1-1",
        ] {
            assert!(counts_others(release), "{release}");
        }
    }

    #[test]
    fn a_folder_name_is_plain_whatever_the_id_is() {
        assert_eq!(plain("01aaaabbbbcccc"), "01aaaabbbbcccc");
        assert_eq!(plain("../a b/ü"), "---a-b--");
        assert_eq!(plain(&"x".repeat(300)).len(), 64);
    }
}
