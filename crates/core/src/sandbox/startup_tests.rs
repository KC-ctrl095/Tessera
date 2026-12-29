//! What stays read-only around the startup files: the very list as when each
//! entry of the home folder was compared with each protected place, for a look
//! or two an entry.

use std::cell::Cell;
use std::os::unix::fs::{MetadataExt, symlink};

use super::*;

thread_local!(static COUNTED: Cell<usize> = const { Cell::new(0) });

pub(super) fn counted() {
    COUNTED.with(|n| n.set(n.get() + 1));
}

/// The list as it was made before.
fn every_entry_with_every_place(
    folders: Vec<(PathBuf, bool)>,
    startup: Vec<PathBuf>,
) -> Vec<(PathBuf, bool)> {
    let folders: Vec<_> = folders
        .into_iter()
        .map(|(p, w)| (crate::tools::canonical(&p), w))
        .collect();
    let protected: Vec<_> = startup
        .into_iter()
        .flat_map(|p| [crate::tools::canonical(&p), p])
        .collect();
    if protected
        .iter()
        .any(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.nlink() > 1))
    {
        return vec![(PathBuf::from("/"), false)];
    }
    let mut roots: Vec<PathBuf> = protected
        .iter()
        .filter_map(|p| {
            p.parent()?
                .ancestors()
                .find(|p| p.is_dir())
                .map(Path::to_path_buf)
        })
        .collect();
    roots.sort_by_key(|p| p.components().count());
    roots.dedup();
    let mut outer = Vec::new();
    for p in roots {
        if !outer.iter().any(|q: &PathBuf| p.starts_with(q)) {
            outer.push(p);
        }
    }
    fn open(
        p: &Path,
        protected: &[PathBuf],
        rules: &[(PathBuf, bool)],
        out: &mut Vec<(PathBuf, bool)>,
        budget: &mut usize,
    ) {
        let within = |k: &PathBuf| {
            counted();
            p.starts_with(k)
        };
        if *budget == 0 || protected.iter().any(within) {
            return;
        }
        *budget -= 1;
        let above = |k: &PathBuf| {
            counted();
            k.starts_with(p)
        };
        if !protected.iter().any(above) {
            let write = rules
                .iter()
                .filter(|(q, _)| p.starts_with(q))
                .max_by_key(|(q, _)| q.components().count())
                .is_none_or(|(_, w)| *w);
            if write {
                out.push((p.to_path_buf(), true));
            }
        } else if let Ok(entries) = std::fs::read_dir(p) {
            for e in entries.flatten() {
                if e.file_type().is_ok_and(|t| !t.is_symlink()) {
                    open(&e.path(), protected, rules, out, budget);
                }
                if *budget == 0 {
                    break;
                }
            }
        }
    }
    let mut out: Vec<_> = outer.iter().map(|p| (p.clone(), false)).collect();
    let mut budget = 512;
    for root in &outer {
        open(root, &protected, &folders, &mut out, &mut budget);
    }
    out.extend(folders.into_iter().filter(|(p, w)| {
        !*w || !protected
            .iter()
            .any(|k| p.starts_with(k) || k.starts_with(p))
    }));
    out
}

/// Numbers that look random and are the same in every run.
struct Dice(u64);

impl Dice {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
    /// Up to four names below `base`. Only paths to ask about climb: what is
    /// made stays inside, links too.
    fn path(&mut self, base: &Path, climbs: bool) -> PathBuf {
        const NAMES: [&str; 12] = [
            ".config", ".local", "share", "systemd", "user", ".ssh", "rc", "a", "a b", ".", "",
            "..",
        ];
        let mut p = base.to_path_buf();
        for _ in 0..self.below(5) {
            p.push(NAMES[self.below(NAMES.len() - usize::from(!climbs))]);
        }
        p
    }
}

#[test]
fn the_list_is_the_same_as_before() {
    let mut dice = Dice(0x2545_f491_4f6c_dd1d);
    let (mut opened, mut closed) = (0, 0);
    for round in 0..400 {
        let dir = tempfile::tempdir().unwrap();
        // (Climbing from here ends inside the temporary folder.)
        let base = crate::platform::canonicalize(dir.path()).unwrap();
        let base = base.join("1/2/3/4/5/6");
        std::fs::create_dir_all(&base).unwrap();
        for _ in 0..dice.below(40) {
            let p = dice.path(&base, false);
            if p != base {
                let _ = std::fs::create_dir_all(p.parent().unwrap());
            }
            let _ = match dice.below(6) {
                0 => symlink(dice.path(&base, false), &p),
                1 | 2 => std::fs::write(&p, "text"),
                _ => std::fs::create_dir_all(&p),
            };
        }
        // Now and then a startup file has a second name, or the folder more
        // entries than are gone through.
        if round % 40 == 0 {
            std::fs::write(base.join("one"), "text").unwrap();
            std::fs::hard_link(base.join("one"), base.join("two")).unwrap();
        }
        if round % 25 == 0 {
            for n in 0..600 {
                std::fs::write(base.join(format!("file {n}")), "").unwrap();
            }
        }
        let mut startup: Vec<_> = (0..dice.below(12))
            .map(|_| dice.path(&base, true))
            .collect();
        if round % 80 == 0 {
            startup.push(base.join("one"));
        }
        let folders: Vec<_> = (0..dice.below(8))
            .map(|_| (dice.path(&base, true), dice.below(2) == 0))
            .collect();
        let before = every_entry_with_every_place(folders.clone(), startup.clone());
        let now = protect_startup(folders.clone(), startup.clone());
        assert_eq!(before, now, "{startup:?} {folders:?}");
        opened += now.iter().filter(|(_, write)| *write).count();
        closed += now.iter().filter(|(_, write)| !*write).count();
    }
    assert!(opened > 1_000 && closed > 500, "{opened} {closed}");
}

/// Describing the sandbox compared about 500 entries with 150 places, twice
/// each: 160 million instructions before every command, and about twenty times
/// that for one written file.
#[test]
fn an_entry_is_not_compared_with_every_place() {
    let dir = tempfile::tempdir().unwrap();
    let home = crate::platform::canonicalize(dir.path()).unwrap();
    for n in 0..200 {
        std::fs::create_dir(home.join(format!("folder {n}"))).unwrap();
    }
    std::fs::create_dir_all(home.join(".config/systemd/user")).unwrap();
    let startup = crate::node::startup_paths(Some(&home));
    let folders = vec![
        (home.join("folder 1"), true),
        (home.join("folder 2"), false),
    ];
    type Rules = Vec<(PathBuf, bool)>;
    let count = |list: &dyn Fn(Rules, Vec<PathBuf>) -> Rules| {
        COUNTED.set(0);
        assert!(list(folders.clone(), startup.clone()).len() > 200);
        COUNTED.get()
    };
    let (before, now) = (
        count(&every_entry_with_every_place),
        count(&protect_startup),
    );
    assert!(before > 200 * startup.len(), "{before}");
    assert!(now < 1_000, "{now} (it was {before})");
}

/// The folders held in place, as they were found before: all the way up from
/// each one.
#[cfg(target_os = "linux")]
fn all_the_way_up(targets: &[PathBuf]) -> Vec<PathBuf> {
    let writable = |d: &Path| {
        counted();
        let d = std::ffi::CString::new(d.as_os_str().as_encoded_bytes()).unwrap();
        unsafe { libc::access(d.as_ptr(), libc::W_OK) == 0 }
    };
    let mut out: Vec<PathBuf> = Vec::new();
    for t in targets {
        let mut at = t.parent();
        while let Some(dir) = at {
            let Some(parent) = dir.parent() else { break };
            if writable(parent) && !out.iter().any(|o| o == dir) {
                out.push(dir.to_path_buf());
            }
            at = Some(parent);
        }
    }
    out.sort_by_key(|p| p.components().count());
    out
}

#[cfg(target_os = "linux")]
#[test]
fn the_same_folders_are_held_in_place() {
    let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
    let mut held = 0;
    for _ in 0..300 {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("1/2/3/4/5/6");
        let mut targets: Vec<_> = (0..dice.below(30))
            .map(|_| dice.path(&base, true))
            .collect();
        targets.push("/usr/bin/env".into());
        for t in targets.iter().step_by(2) {
            let _ = std::fs::create_dir_all(t);
        }
        let before = all_the_way_up(&targets);
        assert_eq!(before, imp::pins(&targets), "{targets:?}");
        held += before.len();
    }
    assert!(held > 1_000, "{held}");
}

/// A command's view of a home folder with 200 things in it: what holds for
/// all of them is asked once.
#[cfg(target_os = "linux")]
#[test]
fn a_view_does_not_ask_for_each_entry() {
    let dir = tempfile::tempdir().unwrap();
    let home = crate::platform::canonicalize(dir.path()).unwrap();
    for n in 0..200 {
        std::fs::create_dir(home.join(format!("folder {n}"))).unwrap();
    }
    let startup = crate::node::startup_paths(Some(&home));
    let spec = Spec {
        folders: protect_startup(Vec::new(), startup),
        ..Default::default()
    };
    let targets: Vec<_> = spec.folders.iter().map(|(p, _)| p.clone()).collect();
    COUNTED.set(0);
    all_the_way_up(&targets);
    let before = COUNTED.replace(0);
    imp::Plan::new(&spec, &home, 0).unwrap();
    let now = COUNTED.get();
    assert!(before > 400 && now < 40, "{now} (it was {before})");
    // (While they were put in order it was asked again for every two.)
    let asked = crate::platform::counted::here("how deep a rule is");
    assert!((200..=targets.len()).contains(&asked), "{asked}");
}
