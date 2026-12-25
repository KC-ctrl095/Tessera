//! Putting a proven program in its place, when nobody else can touch it.
//!
//! The folder of the program is one that agents' commands may write to
//! (`~/.local/bin`). The sandbox keeps the program itself from them, but not
//! a name that isn't there yet when a command starts, and the protection of
//! a file ends in a command's own view as soon as another one is renamed
//! over it. So none of them may be alive between the moment the new program
//! is written there and the moment it runs.
//!
//! A server that works can't promise that; a program that only just starts
//! can. So the update goes there in two steps: whoever wants it leaves the
//! proven program in Tessera's data (hidden from every command) with a note
//! and starts again as it always does, which ends what ran. The program
//! before is the first to run then, and this is the first thing it does:
//! see that nothing of ours is left, copy the new one, compare it with what
//! the archive held, rename it, become it. Chats see one ordinary restart,
//! and the same one if it didn't work.

use std::io::{Read, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use super::{Here, Stopped, beside, hold, stopped, synced};

/// Bring the program that lies in our data, and has to have the hash
/// `sha256`, in its place. `noted` is called right before that is done.
pub(super) fn put(
    here: &Here,
    sha256: &str,
    noted: impl FnOnce() -> Result<(), Stopped>,
) -> Result<(), Stopped> {
    // (In this order: none of them is left then to hold the lock either.)
    nobody_else(here)?;
    let _alone = hold(here)?;
    let failed = |e: std::io::Error| stopped(format!("The program couldn't be replaced: {e}"));
    let next = here.next();
    let _ = std::fs::remove_file(&next);
    let done = (|| {
        if copy(&here.fresh(), &next).map_err(failed)? != sha256 {
            return Err(stopped(
                "The new program was changed after it arrived, so it wasn't installed.",
            ));
        }
        // Beside each other for a moment: at no point is there no program.
        let keep = beside(&here.program, "keep");
        let _ = std::fs::remove_file(&keep);
        std::fs::hard_link(&here.program, &keep)
            .or_else(|_| std::fs::copy(&here.program, &keep).map(drop))
            .and_then(|()| std::fs::rename(&keep, here.previous()))
            .map_err(|e| {
                let _ = std::fs::remove_file(&keep);
                failed(e)
            })?;
        noted()?;
        std::fs::rename(&next, &here.program).map_err(failed)
    })();
    if done.is_err() {
        let _ = std::fs::remove_file(&next);
    }
    synced(here.program.parent());
    let _ = std::fs::remove_file(here.fresh());
    done
}

/// Copy a program into a new file, on the disk when this returns, and say
/// what was read (SHA-256). A copy, not a rename: the file gets the rights
/// and labels of the folder it is for.
fn copy(from: &Path, to: &Path) -> std::io::Result<String> {
    let mut from = std::fs::File::open(from)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o755);
    }
    let mut to = options.open(to)?;
    let mut hash = Sha256::new();
    let mut piece = vec![0; 1 << 20];
    loop {
        let n = from.read(&mut piece)?;
        if n == 0 {
            break;
        }
        hash.update(&piece[..n]);
        to.write_all(&piece[..n])?;
    }
    to.sync_all()?;
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// End every sandboxed command that sees this program, also one that got
/// away from whoever started it. `Err`: not all of them could be, or some
/// belong to another Tessera that runs and shares the program.
pub(super) fn nobody_else(here: &Here) -> Result<(), Stopped> {
    #[cfg(target_os = "linux")]
    return commands::end(here);
    // (Only Linux has the sandbox.)
    #[cfg(not(target_os = "linux"))]
    {
        let _ = here;
        Ok(())
    }
}

/// Whether another Tessera's commands are in the way right now: known before
/// anything stops for it.
pub(super) fn in_the_way(here: &Here) -> Result<(), Stopped> {
    #[cfg(target_os = "linux")]
    return commands::others(here);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = here;
        Ok(())
    }
}

/// Whether it is a Tessera of this program that has the lock on its folder,
/// and not an agent's command.
#[cfg(target_os = "linux")]
pub(super) fn at_it(here: &Here, folder: &std::fs::File) -> bool {
    commands::at_it(here, folder)
}

#[cfg(target_os = "linux")]
mod commands {
    use std::ffi::OsStr;
    use std::fs::File;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    use super::{Here, Stopped, stopped};

    /// Whose command it is.
    #[derive(Clone, Copy, PartialEq)]
    enum Of {
        /// Of the Tessera that starts here, or of one that is gone.
        Nobody,
        /// Of another server that runs.
        Server,
        /// Of a machine that runs: its commands never get to write into the
        /// folder of the program.
        Machine,
    }

    pub(super) fn others(here: &Here) -> Result<(), Stopped> {
        let look = Look::new(here);
        if look.all().any(|(_, of)| of == Of::Server) {
            return Err(stopped(
                "Another Tessera on this computer runs with the same program, and commands of its chats are running. Try again when they are over.",
            ));
        }
        Ok(())
    }

    pub(super) fn end(here: &Here) -> Result<(), Stopped> {
        let look = Look::new(here);
        let until = Instant::now() + Duration::from_secs(10);
        let mut nobody = 0;
        // Seen twice: one may just have started another as the first look
        // went by.
        while nobody < 2 {
            nobody += 1;
            for (pid, _) in look.all().filter(|(_, of)| *of == Of::Nobody) {
                nobody = 0;
                // SAFETY: a plain call. It ran a moment ago, sandboxed by us.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            if nobody == 0 {
                if Instant::now() > until {
                    return Err(stopped(
                        "A command that an agent started doesn't end, so nothing was changed.",
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        others(here)
    }

    pub(super) fn at_it(here: &Here, folder: &File) -> bool {
        let Ok(folder) = folder.metadata() else {
            return true;
        };
        // "1: FLOCK  ADVISORY  WRITE 4711 08:01:1234 0 EOF": who took it, and
        // the file. (Not every file system gives the same device here.)
        let locks = std::fs::read_to_string("/proc/locks").unwrap_or_default();
        let number = folder.ino().to_string();
        let mut holders = locks
            .lines()
            .filter_map(|l| {
                let words: Vec<_> = l.split_whitespace().collect();
                let file = words.get(5)?.rsplit(':').next();
                (words[1] == "FLOCK" && file == Some(number.as_str()))
                    .then(|| words[4].parse())?
                    .ok()
            })
            .peekable();
        let look = Look::new(here);
        // (Given back by now, or not to be seen: ask again later.)
        holders.peek().is_none()
            || holders.any(|pid| pid == look.me || look.runs_us(pid) && !look.sandboxed(pid))
    }

    /// What tells a sandboxed command from everything else: in its view (and
    /// not in ours) something lies over the program or over Tessera's data.
    /// It can't take that away, whatever it did to its name, its environment
    /// and its parents. One that made a user namespace of its own can change
    /// its root folder, though, and then the kernel no longer tells: nothing
    /// that can be seen of it sets it apart from the user's own containers
    /// and browsers. What ends that one too is its control group, where
    /// Tessera is a service (docs/SECURITY.md).
    struct Look {
        /// As `/proc/<pid>/mountinfo` writes them.
        covered: Vec<Vec<u8>>,
        program: PathBuf,
        /// Whose folder the program is in; `None`: anybody may write there.
        owner: Option<u32>,
        view: Option<PathBuf>,
        ours: usize,
        me: i32,
    }

    impl Look {
        fn new(here: &Here) -> Self {
            let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
            let program = real(&here.program);
            let data = here.dir.parent().map(real);
            let folder = program.parent().and_then(|f| f.metadata().ok());
            let mut look = Self {
                covered: data.iter().chain([&program]).map(|p| written(p)).collect(),
                owner: folder.filter(|f| f.mode() & 0o022 == 0).map(|f| f.uid()),
                program,
                view: view("self"),
                ours: 0,
                me: std::process::id() as i32,
            };
            look.ours = look.covers("self");
            look
        }

        /// How many mounts lie over what is ours in this process's view.
        fn covers(&self, pid: &str) -> usize {
            let mounts = std::fs::read(format!("/proc/{pid}/mountinfo")).unwrap_or_default();
            mounts
                .split(|b| *b == b'\n')
                .filter_map(|line| line.split(|b| *b == b' ').nth(4))
                .filter(|at| self.covered.iter().any(|c| c == at))
                .count()
        }

        fn sandboxed(&self, pid: i32) -> bool {
            let pid = pid.to_string();
            let its = view(&pid);
            its.is_some()
                && its != self.view
                && self.covers(&pid) > self.ours
                && self.may_write(&pid)
        }

        /// Its user may write into the folder of the program at all (not
        /// where only the administrator does, who runs this then).
        fn may_write(&self, pid: &str) -> bool {
            let about = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
            let user = about.lines().find_map(|l| {
                let mut ids = l.strip_prefix("Uid:")?.split_whitespace();
                ids.nth(1)?.parse::<u32>().ok()
            });
            match (self.owner, user) {
                (Some(owner), Some(user)) => user == owner || user == 0,
                _ => true,
            }
        }

        fn all(&self) -> impl Iterator<Item = (i32, Of)> {
            std::fs::read_dir("/proc")
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| e.file_name().to_str()?.parse().ok())
                .filter(|pid| *pid != self.me && self.sandboxed(*pid))
                .map(|pid| (pid, self.of(pid)))
        }

        fn of(&self, mut pid: i32) -> Of {
            // (Far more than any command goes down.)
            for _ in 0..256 {
                pid = match parent(pid) {
                    Some(p) if p > 1 && p != self.me => p,
                    _ => return Of::Nobody,
                };
                // Started inside a sandbox it is a command itself.
                if self.runs_us(pid) && !self.sandboxed(pid) {
                    let line = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
                    return if line.split(|b| *b == 0).any(|word| word == b"node") {
                        Of::Machine
                    } else {
                        Of::Server
                    };
                }
            }
            Of::Nobody
        }

        /// It runs our program, or the one kept beside it.
        fn runs_us(&self, pid: i32) -> bool {
            let ours = |its: &[u8], program: &OsStr| {
                // (Replaced since it started.)
                let its = its.strip_suffix(b" (deleted)").unwrap_or(its);
                its.strip_suffix(b".previous").unwrap_or(its) == program.as_bytes()
            };
            if let Ok(its) = std::fs::read_link(format!("/proc/{pid}/exe")) {
                return ours(its.as_os_str().as_bytes(), self.program.as_os_str());
            }
            // A Tessera that runs keeps everybody from looking into it
            // (`harden_process`); what it was started as can be read.
            let line = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            let first = Path::new(OsStr::from_bytes(
                line.split(|b| *b == 0).next().unwrap_or(b""),
            ));
            (first.file_name().zip(self.program.file_name()))
                .is_some_and(|(its, program)| ours(its.as_bytes(), program))
        }
    }

    fn view(pid: &str) -> Option<PathBuf> {
        std::fs::read_link(format!("/proc/{pid}/ns/mnt")).ok()
    }

    fn parent(pid: i32) -> Option<i32> {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        // Its name, in brackets, may hold anything.
        let after = stat.iter().rposition(|b| *b == b')')? + 1;
        let words = std::str::from_utf8(&stat[after..]).ok()?;
        words.split_whitespace().nth(1)?.parse().ok()
    }

    /// A path as the kernel writes it there.
    fn written(path: &Path) -> Vec<u8> {
        let mut to = Vec::new();
        for b in path.as_os_str().as_bytes() {
            match b {
                b' ' | b'\t' | b'\n' | b'\\' => to.extend(format!("\\{b:03o}").bytes()),
                b => to.push(*b),
            }
        }
        to
    }
}
