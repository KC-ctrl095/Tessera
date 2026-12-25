//! How much of the processor is free for what agents start.
//!
//! Nothing here runs by itself. The machine keeps these counters anyway, and they are read when a command starts and
//! while commands wait. What counts is what this server may use: a container's or a service's share, not the machine
//! around it.

use std::time::Instant;

/// What the machine had counted at one moment. `None`: it can't be known here.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Reading {
    pub(crate) at: Instant,
    /// How many processors this server may run on.
    pub(crate) on: f64,
    /// The time these stood idle so far, all added up, in seconds.
    idle: Option<f64>,
    /// How many programs want to run right now, without this one.
    pub(crate) wanting: Option<f64>,
    /// How many processors the group around this server may use together, and the time it used so far, in seconds.
    share: Option<(f64, f64)>,
}

impl Reading {
    /// A machine with `on` processors that have stood idle for so many seconds in all.
    #[cfg(test)]
    pub(crate) fn for_test(at: Instant, on: f64, idle: f64) -> Self {
        Self {
            at,
            on,
            idle: Some(idle),
            wanting: None,
            share: None,
        }
    }

    pub(crate) fn now() -> Self {
        let on = std::thread::available_parallelism().map_or(1, |n| n.get());
        counters::read(on)
    }

    /// Processors this server may use, as a whole or in part.
    pub(crate) fn cores(&self) -> f64 {
        self.share
            .map_or(self.on, |(limit, _)| limit.min(self.on))
            .max(0.1)
    }

    /// How many processors were busy on average since then.
    pub(crate) fn busy_since(&self, before: &Reading) -> Option<f64> {
        let secs = (self.at - before.at).as_secs_f64();
        let rate = |now: f64, then: f64| (secs > 0.0).then(|| ((now - then) / secs).max(0.0));
        let machine = self
            .idle
            .zip(before.idle)
            .and_then(|(now, then)| rate(now, then))
            .map(|idle| (self.on - idle).max(0.0));
        // What the group may still use counts, even when the machine around it stands idle.
        let share = self
            .share
            .zip(before.share)
            .and_then(|((limit, now), (_, then))| Some((limit, rate(now, then)?)))
            .map(|(limit, used)| self.cores() - (limit - used).max(0.0));
        match (machine.map(|busy| busy - (self.on - self.cores())), share) {
            (Some(a), Some(b)) => Some(a.max(b).max(0.0)),
            (a, b) => a.or(b).map(|busy| busy.max(0.0)),
        }
    }

    /// How many processors are wanted at this very moment.
    pub(crate) fn wanted(&self) -> Option<f64> {
        self.wanting
            .map(|wanting| (wanting - (self.on - self.cores())).max(0.0))
    }
}

#[cfg(target_os = "linux")]
mod counters {
    use super::Reading;
    use std::io::Read;
    use std::path::{Path, PathBuf};
    use std::time::Instant;

    pub(super) fn read(on: usize) -> Reading {
        let allowed = allowed();
        let mut reading = Reading {
            at: Instant::now(),
            on: allowed.as_ref().map_or(on, Vec::len).max(1) as f64,
            idle: None,
            wanting: None,
            share: share(),
        };
        let mut text = String::new();
        let Ok(mut file) = std::fs::File::open("/proc/stat") else {
            return reading;
        };
        if file.read_to_string(&mut text).is_ok()
            && let Some((idle, all)) = idle(&text, allowed.as_deref())
        {
            // SAFETY: a plain question about the system.
            let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
            reading.idle = (ticks > 0).then_some(idle as f64 / ticks as f64);
            // The number is the whole machine's: of use only to a server that may use all of it.
            if all && crate::platform::kernels_own(&file) {
                reading.wanting = wanting(&text);
            }
        }
        reading
    }

    /// The processors this process may run on.
    fn allowed() -> Option<Vec<usize>> {
        // SAFETY: a zeroed set the call fills in, and only bits inside of it are asked for.
        unsafe {
            let mut set: libc::cpu_set_t = std::mem::zeroed();
            let size = size_of::<libc::cpu_set_t>();
            if libc::sched_getaffinity(std::process::id() as i32, size, &mut set) != 0 {
                return None;
            }
            Some(
                (0..size * 8)
                    .filter(|cpu| libc::CPU_ISSET(*cpu, &set))
                    .collect(),
            )
        }
    }

    /// Idle time of the allowed processors in ticks, and whether those are all there are. Some containers number
    /// theirs anew, so that the allowed ones can't be told from their names.
    pub(super) fn idle(stat: &str, allowed: Option<&[usize]>) -> Option<(u64, bool)> {
        let each: Vec<(usize, u64)> = stat
            .lines()
            .take_while(|line| line.starts_with("cpu"))
            .filter_map(|line| {
                let mut fields = line.strip_prefix("cpu")?.split(' ');
                let cpu = fields.next()?.parse().ok()?;
                // user nice system idle iowait: a processor that waits for a disk is free too.
                let mut idle = fields.skip(3).map(|field| field.parse::<u64>());
                Some((cpu, idle.next()?.ok()? + idle.next()?.ok()?))
            })
            .collect();
        let some = allowed
            .filter(|allowed| allowed.len() < each.len())
            .map(|allowed| {
                each.iter()
                    .filter(|(cpu, _)| allowed.contains(cpu))
                    .map(|(_, idle)| idle)
                    .sum::<u64>()
            });
        (!each.is_empty()).then(|| match some {
            Some(some) => (some, false),
            None => (each.iter().map(|(_, idle)| idle).sum(), true),
        })
    }

    /// How many programs want to run now, without the one that asks.
    pub(super) fn wanting(stat: &str) -> Option<f64> {
        let line = stat
            .lines()
            .find_map(|l| l.strip_prefix("procs_running "))?;
        Some((line.trim().parse::<f64>().ok()? - 1.0).max(0.0))
    }

    /// The tightest limit on the groups this server sits in, in processors, and what that group used in seconds.
    fn share() -> Option<(f64, f64)> {
        let own = std::fs::read_to_string("/proc/self/cgroup").ok()?;
        let mounts = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
        limits(&own, &mounts, |limit| limit)
    }

    /// `at`: where a folder of the mounted groups lies (elsewhere in a test).
    pub(super) fn limits(
        own: &str,
        mounts: &str,
        at: impl Fn(PathBuf) -> PathBuf,
    ) -> Option<(f64, f64)> {
        let text = |dir: &Path, file: &str| std::fs::read_to_string(dir.join(file)).ok();
        let number = |dir: &Path, file: &str| text(dir, file)?.trim().parse::<f64>().ok();
        // Older systems have a tree of their own for the processor.
        let v1 = own.lines().find_map(|line| {
            let mut fields = line.splitn(3, ':').skip(1);
            let (kinds, path) = (fields.next()?, fields.next()?);
            kinds.split(',').any(|kind| kind == "cpu").then_some(path)
        });
        let folder = |path: &str, kind: &str| crate::groups::folder(mounts, path, kind).map(&at);
        let (first, old) = match v1 {
            Some(path) => (folder(path, "cpu").or_else(|| folder("/", "cpu"))?, true),
            None => {
                let path = own.lines().find_map(|line| line.strip_prefix("0::"))?;
                (folder(path, "cgroup2")?, false)
            }
        };
        let limit = |dir: &Path| {
            let (quota, period) = if old {
                (
                    number(dir, "cpu.cfs_quota_us")?,
                    number(dir, "cpu.cfs_period_us")?,
                )
            } else {
                let max = text(dir, "cpu.max")?;
                let (quota, period) = max.trim().split_once(' ')?;
                (quota.parse().ok()?, period.parse().ok()?)
            };
            (quota > 0.0 && period > 0.0).then_some(quota / period)
        };
        let used = |dir: &Path| {
            if old {
                return Some(number(dir, "cpuacct.usage")? / 1e9);
            }
            let stat = text(dir, "cpu.stat")?;
            let used = stat.lines().find_map(|l| l.strip_prefix("usage_usec "))?;
            Some(used.trim().parse::<f64>().ok()? / 1e6)
        };
        first
            .ancestors()
            // Above the groups there is nothing of this kind.
            .take_while(|dir| dir.join("cgroup.procs").exists())
            .filter_map(|dir| Some((limit(dir)?, dir)))
            .min_by(|(a, _), (b, _)| a.total_cmp(b))
            .and_then(|(limit, dir)| Some((limit, used(dir)?)))
    }
}

#[cfg(windows)]
mod counters {
    use super::Reading;

    pub(super) fn read(on: usize) -> Reading {
        Reading {
            at: std::time::Instant::now(),
            on: on as f64,
            idle: crate::platform::windows::idle_seconds(),
            wanting: None,
            share: None,
        }
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
mod counters {
    use super::Reading;

    pub(super) fn read(on: usize) -> Reading {
        let mut load = [0f64; 1];
        // SAFETY: room for the one number asked for.
        let known = unsafe { libc::getloadavg(load.as_mut_ptr(), 1) } == 1;
        Reading {
            at: std::time::Instant::now(),
            on: on as f64,
            idle: None,
            wanting: known.then_some(load[0]),
            share: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn reading(on: f64, idle: f64, share: Option<(f64, f64)>) -> Reading {
        Reading {
            at: Instant::now(),
            on,
            idle: Some(idle),
            wanting: None,
            share,
        }
    }

    fn later(before: &Reading, secs: f64, idle: f64, used: f64) -> Reading {
        Reading {
            at: before.at + Duration::from_secs_f64(secs),
            idle: before.idle.map(|then| then + idle),
            share: before.share.map(|(limit, then)| (limit, then + used)),
            ..*before
        }
    }

    fn about(value: Option<f64>, wanted: f64) {
        let value = value.unwrap();
        assert!((value - wanted).abs() < 0.001, "{value}, not {wanted}");
    }

    #[test]
    fn what_was_not_idle_was_busy() {
        let before = reading(8.0, 1000.0, None);
        about(later(&before, 2.0, 16.0, 0.0).busy_since(&before), 0.0);
        about(later(&before, 2.0, 6.0, 0.0).busy_since(&before), 5.0);
        // The counters go in steps: a little more idle than there was time is no trouble.
        about(later(&before, 0.5, 4.02, 0.0).busy_since(&before), 0.0);
        assert!(before.busy_since(&before).is_none());
    }

    /// Two processors' worth on a machine with 32: what is left of those two counts, or of the machine if it is less.
    #[test]
    fn a_containers_share_counts_and_not_the_machine_around_it() {
        let before = reading(32.0, 1000.0, Some((2.0, 50.0)));
        assert_eq!(before.cores(), 2.0);
        about(later(&before, 1.0, 32.0, 0.0).busy_since(&before), 0.0);
        about(later(&before, 1.0, 30.5, 1.5).busy_since(&before), 1.5);
        about(later(&before, 1.0, 1.0, 0.0).busy_since(&before), 1.0);
        let busy = Reading {
            wanting: Some(31.0),
            ..before
        };
        about(busy.wanted(), 1.0);
        // More than there are processors is no limit.
        assert_eq!(reading(4.0, 0.0, Some((8.0, 0.0))).cores(), 4.0);
    }

    #[test]
    fn this_machine_can_be_read() {
        let before = Reading::now();
        assert!(before.cores() >= 0.1 && before.on >= 1.0);
        std::thread::sleep(Duration::from_millis(50));
        let busy = Reading::now().busy_since(&before);
        #[cfg(any(target_os = "linux", windows))]
        assert!(busy.unwrap() <= before.on, "{busy:?}");
        let _ = busy;
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn idle_time_is_that_of_the_allowed_processors() {
        let stat = "cpu  1 2 3 60 6 0 0 0 0 0\n\
                    cpu0 1 2 3 10 1 0 0 0 0 0\n\
                    cpu1 1 2 3 20 2 0 0 0 0 0\n\
                    cpu2 1 2 3 30 3 0 0 0 0 0\n\
                    intr 12345 0 0\n\
                    procs_running 7\nprocs_blocked 0\n";
        assert_eq!(counters::idle(stat, None), Some((66, true)));
        assert_eq!(counters::idle(stat, Some(&[0, 1, 2])), Some((66, true)));
        assert_eq!(counters::idle(stat, Some(&[2])), Some((33, false)));
        // Numbered anew: this container was given 8 to 10.
        assert_eq!(counters::idle(stat, Some(&[8, 9, 10])), Some((66, true)));
        assert_eq!(counters::idle("intr 5\n", None), None);
        assert_eq!(counters::wanting(stat), Some(6.0));
        assert_eq!(counters::wanting("cpu 1\n"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_tightest_limit_around_the_server_counts() {
        let temp = tempfile::tempdir().unwrap();
        let write = |file: &str, text: &str| {
            let file = temp.path().join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        };
        let at = |dir: std::path::PathBuf| temp.path().join(dir.strip_prefix("/").unwrap());
        // Now: one tree. The limit is on the service, the server sits below it.
        for dir in [
            "",
            "/a.slice",
            "/a.slice/t.service",
            "/a.slice/t.service/server",
        ] {
            write(&format!("sys/fs/cgroup{dir}/cgroup.procs"), "");
        }
        let (own, mounts) = (
            "0::/a.slice/t.service/server\n",
            "36 25 0:31 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
        );
        write("sys/fs/cgroup/a.slice/cpu.max", "max 100000\n");
        assert_eq!(counters::limits(own, mounts, at), None);
        write("sys/fs/cgroup/a.slice/cpu.max", "400000 100000\n");
        write("sys/fs/cgroup/a.slice/cpu.stat", "usage_usec 9000000\n");
        write("sys/fs/cgroup/a.slice/t.service/cpu.max", "150000 100000\n");
        write(
            "sys/fs/cgroup/a.slice/t.service/cpu.stat",
            "usage_usec 2500000\nuser_usec 1\n",
        );
        assert_eq!(counters::limits(own, mounts, at), Some((1.5, 2.5)));
        // Before: a tree for each kind, and a container that sees only its own part.
        write("old/cpu/cgroup.procs", "");
        write("old/cpu/cpu.cfs_quota_us", "200000\n");
        write("old/cpu/cpu.cfs_period_us", "100000\n");
        write("old/cpu/cpuacct.usage", "3000000000\n");
        let (own, mounts) = (
            "5:memory:/docker/x\n4:cpu,cpuacct:/docker/x\n",
            "33 25 0:28 /docker/x /old/cpu ro - cgroup cgroup rw,cpu,cpuacct\n",
        );
        assert_eq!(counters::limits(own, mounts, at), Some((2.0, 3.0)));
        write("old/cpu/cpu.cfs_quota_us", "-1\n");
        assert_eq!(counters::limits(own, mounts, at), None);
    }
}
