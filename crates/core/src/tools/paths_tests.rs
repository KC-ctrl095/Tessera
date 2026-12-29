//! The path checks ask the kernel less, and say the same for every path as when
//! each folder on the way is looked up by itself (`before`).

use std::ffi::OsString;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{PermissionsExt, symlink};

use super::*;

mod before {
    use super::*;

    pub fn canonical(path: &Path) -> PathBuf {
        if let Ok(c) = std::fs::canonicalize(path) {
            return c;
        }
        // (Until Dec 2026 one with a missing part stayed as it was written,
        // with its `..`.)
        if path.components().any(|c| c.as_os_str() == "..") {
            let mut out = PathBuf::new();
            for part in path.components() {
                match part.as_os_str().to_str() {
                    Some(".") => continue,
                    Some("..") => drop(out.pop()),
                    _ => out.push(part),
                }
                out = std::fs::canonicalize(&out).unwrap_or(out);
            }
            return out;
        }
        let mut rest = Vec::new();
        let mut cur = path.to_path_buf();
        while let Some(name) = cur.file_name().map(|n| n.to_os_string()) {
            rest.push(name);
            if !cur.pop() {
                break;
            }
            if let Ok(c) = std::fs::canonicalize(&cur) {
                let mut out = c;
                for n in rest.iter().rev() {
                    out.push(n);
                }
                return out;
            }
        }
        path.to_path_buf()
    }

    pub fn protected(p: &Protected) -> Protected {
        Protected {
            roots: p.roots.iter().map(|p| canonical(p)).collect(),
            except: p.except.iter().map(|p| canonical(p)).collect(),
        }
    }
}

/// Folders, files and links of every kind; the names in it to make paths of.
fn odd_folder() -> (tempfile::TempDir, Vec<OsString>) {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let at = |name: &str| base.join(name);
    for folder in [
        "plain/deep",
        ".hidden",
        "...",
        "closed/in",
        "passing/in",
        "a b\nc",
    ] {
        std::fs::create_dir_all(at(folder)).unwrap();
        std::fs::write(at(folder).join("file"), "text").unwrap();
    }
    let raw = OsString::from_vec(b"r\xff\xfew".to_vec());
    std::fs::write(base.join(&raw), "text").unwrap();
    for (name, to) in [
        ("to-folder", "plain"),
        ("to-file", "plain/deep/file"),
        ("chain", "to-folder"),
        ("whole", base.join("plain").to_str().unwrap()),
        ("up", ".."),
        ("here", "."),
        ("root", "/"),
        ("dangling", "nowhere/at/all"),
        ("dangling-whole", "/nowhere/at/all"),
        ("round-a", "round-b"),
        ("round-b", "round-a"),
        ("itself", "itself"),
        ("plain/deep/back", "../../to-folder"),
        ("closed/in/link", "/etc"),
        ("passing/in/link", "../../plain"),
        ("into-closed", "closed/in/link"),
    ] {
        symlink(to, at(name)).unwrap();
    }
    let _socket = std::os::unix::net::UnixListener::bind(at("socket")).unwrap();
    let mut names: Vec<OsString> = [
        "plain",
        "deep",
        "file",
        ".hidden",
        "...",
        "closed",
        "passing",
        "in",
        "link",
        "a b\nc",
        "to-folder",
        "to-file",
        "chain",
        "whole",
        "up",
        "here",
        "root",
        "dangling",
        "dangling-whole",
        "round-a",
        "itself",
        "back",
        "into-closed",
        "socket",
        "missing",
        "..",
        ".",
        "",
        "etc",
        "tmp",
    ]
    .map(OsString::from)
    .into();
    names.extend([raw, "n".repeat(255).into(), "n".repeat(256).into()]);
    let mode = |name: &str, mode| {
        std::fs::set_permissions(at(name), std::fs::Permissions::from_mode(mode)).unwrap();
    };
    mode("closed", 0o000);
    mode("passing", 0o111);
    (dir, names)
}

fn open_again(dir: &tempfile::TempDir) {
    for name in ["closed", "passing"] {
        let all = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(dir.path().join(name), all).unwrap();
    }
}

fn same(path: &Path) {
    let (old, new) = (before::canonical(path), canonical(path));
    // Byte for byte: paths are also equal with a `/` too many.
    assert_eq!(old.as_os_str(), new.as_os_str(), "{path:?}");
    let (old, new) = (
        std::fs::canonicalize(path),
        crate::platform::canonicalize(path),
    );
    match (&old, &new) {
        (Ok(a), Ok(b)) => assert_eq!(a.as_os_str(), b.as_os_str(), "{path:?}"),
        (Err(a), Err(b)) => {
            assert_eq!(
                (a.kind(), a.raw_os_error()),
                (b.kind(), b.raw_os_error()),
                "{path:?}"
            )
        }
        _ => panic!("{path:?}: {old:?} before, {new:?} now"),
    }
}

/// A list of names as one path below `base`, or as it stands.
fn joined(base: Option<&Path>, names: &[&OsString]) -> PathBuf {
    let mut raw = base.map_or(vec![], |b| b.as_os_str().as_bytes().to_vec());
    for (i, name) in names.iter().enumerate() {
        if i > 0 || base.is_some() {
            raw.push(b'/');
        }
        raw.extend_from_slice(name.as_bytes());
    }
    PathBuf::from(OsString::from_vec(raw))
}

#[test]
fn every_path_is_resolved_as_before() {
    let (dir, names) = odd_folder();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    // Every one, every two and three below one another.
    for a in &names {
        same(&joined(Some(&base), &[a]));
        for b in &names {
            same(&joined(Some(&base), &[a, b]));
            for c in &names {
                same(&joined(Some(&base), &[a, b, c]));
            }
        }
    }
    let far = format!("/{}", "x/".repeat(3000));
    let far_link = format!("{}/{}", base.display(), "here/".repeat(30));
    let mut others: Vec<String> = [
        "",
        "/",
        "//",
        "/.",
        "/..",
        "/../..",
        ".",
        "..",
        "./",
        "a",
        "a/b",
        "~",
        "~/x",
        "//etc",
        "/etc/",
        "/etc//",
        "/etc/hostname",
        "/etc/hostname/",
        "/etc/hostname/x",
        "/bin",
        "/bin/sh",
        "/usr/bin",
        "/tmp",
        "/var/run",
        "/dev/stdin",
        "/dev/fd/0",
        "/dev/null",
        "/dev/null/x",
        "/proc/self",
        "/proc/self/cwd",
        "/proc/self/exe",
        "/proc/self/root/etc",
        "/proc/self/fd/0",
        "/proc/self/fd/9999",
        "/proc/thread-self",
        "/proc/1/cwd",
        "/proc/1/root/etc",
        "/sys/class/net",
        "/nowhere",
        "/nowhere/at/all",
        "/a\0b",
    ]
    .map(String::from)
    .into();
    others.extend([far, far_link]);
    for path in others {
        same(Path::new(&path));
    }
    // Longer ones, with a few in the middle that lead somewhere else.
    let mut x = 88_172_645_463_325_252u64;
    let mut dice = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    for _ in 0..20_000 {
        let some: Vec<&OsString> = (0..4 + dice(6))
            .map(|_| &names[dice(names.len())])
            .collect();
        same(&joined((dice(8) > 0).then_some(&base), &some));
    }
    open_again(&dir);
}

#[test]
fn what_is_protected_is_covered_as_before() {
    let (dir, names) = odd_folder();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let below: Vec<PathBuf> = (names.iter())
        .flat_map(|a| names.iter().map(|b| joined(Some(&base), &[a, b])))
        .collect();
    let some = |start: usize, step: usize| -> Vec<PathBuf> {
        below.iter().skip(start).step_by(step).cloned().collect()
    };
    let mut covered = 0;
    for n in 0..40 {
        let protected = Protected {
            roots: some(n * 7, 211),
            except: some(n * 3, 97),
        };
        let old = before::protected(&protected);
        for path in below.iter().map(|p| before::canonical(p)) {
            assert_eq!(
                protected.covers_resolved(&path),
                old.covers(&path),
                "{path:?} in {protected:?}"
            );
            covered += usize::from(old.covers(&path));
        }
    }
    assert!(covered > 100, "only {covered} are covered at all");
    open_again(&dir);
}

/// Each gets the other's name, at once.
fn exchange(a: &Path, b: &Path) -> bool {
    let name = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
    let (a, b, here) = (name(a), name(b), libc::AT_FDCWD);
    unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            here,
            a.as_ptr(),
            here,
            b.as_ptr(),
            libc::RENAME_EXCHANGE,
        ) == 0
    }
}

/// A folder and a link that change places all the time: whoever asks in
/// between gets one of the two true answers, and never one file's text under
/// the other one's path.
#[test]
fn a_link_that_comes_and_goes_never_gives_a_third_answer() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    for (folder, text) in [("place", "inside"), ("other", "outside")] {
        std::fs::create_dir_all(base.join(folder).join("deep")).unwrap();
        std::fs::write(base.join(folder).join("deep/file"), text).unwrap();
    }
    symlink("other", base.join("link")).unwrap();
    let exchange = || exchange(&base.join("place"), &base.join("link"));
    if !exchange() {
        return; // Not on this file system.
    }
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        s.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                exchange();
            }
        });
        let (place, other) = (base.join("place/deep"), base.join("other/deep"));
        let mut seen = [0; 3];
        for _ in 0..20_000 {
            for name in ["file", "missing"] {
                let answer = canonical(&place.join(name));
                assert!(
                    [place.join(name), other.join(name)].contains(&answer),
                    "{answer:?}"
                );
            }
            match file_object::Opened::open(&place.join("file")) {
                Err(_) => seen[0] += 1,
                Ok(file) => {
                    let mut text = String::new();
                    std::io::Read::read_to_string(&mut &file.file, &mut text).unwrap();
                    let inside = file.path == place.join("file");
                    assert!(inside || file.path == other.join("file"), "{:?}", file.path);
                    assert_eq!(text, if inside { "inside" } else { "outside" });
                    seen[1 + usize::from(inside)] += 1;
                }
            }
        }
        done.store(true, Ordering::Relaxed);
        assert!(seen[1] > 0 && seen[2] > 0, "{seen:?}: it never changed");
    });
}

/// A search looks up what must not be read once for some files. While a folder
/// of the project and a link to such files change places, nothing in them is
/// ever found: not in Tessera's own data, and not in a folder of keys.
#[tokio::test(flavor = "multi_thread")]
async fn a_search_never_shows_what_a_link_that_comes_and_goes_leads_to() {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    let (mut ctx, data) = crate::engine::test_support::read_ctx(None, true).await;
    let (dir, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let real = |dir: &tempfile::TempDir| std::fs::canonicalize(dir.path()).unwrap();
    ctx.cwd = real(&dir);
    let (place, link) = (ctx.cwd.join("place"), ctx.cwd.join("link"));
    let deep = |folder: &Path, text: &str| {
        std::fs::create_dir_all(folder.join("deep")).unwrap();
        for n in 0..20 {
            std::fs::write(folder.join(format!("deep/file {n}")), text).unwrap();
        }
    };
    deep(&place, "text inside");
    for hidden in [real(&data).join("own"), real(&outside).join(".gnupg")] {
        deep(&hidden, "text that is hidden");
        symlink(&hidden, &link).unwrap();
        if !exchange(&place, &link) {
            return; // Not on this file system.
        }
        let (done, longest) = (AtomicBool::new(false), AtomicU64::new(6_000));
        let (mut all, mut fewer) = (0, 0);
        std::thread::scope(|s| {
            s.spawn(|| {
                // (Now and then it stays long enough for a whole search.)
                for part in (0..60).cycle() {
                    if done.load(Ordering::Relaxed) {
                        return;
                    }
                    exchange(&place, &link);
                    let pause = longest.load(Ordering::Relaxed) * part / 60;
                    std::thread::sleep(std::time::Duration::from_micros(pause));
                }
            });
            for n in 1..=1_000 {
                let args = serde_json::json!({"pattern": "^text"});
                let search = search::Grep.run(args, &ctx);
                let out = tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(search)
                });
                let out = tessera_proto::plain_text(&out.content);
                if out.contains("hidden") {
                    done.store(true, Ordering::Relaxed);
                    panic!("{out}");
                }
                match out.matches("text inside").count() {
                    20 => all += 1,
                    _ => fewer += 1,
                }
                if n >= 300 && all > 0 {
                    break;
                }
                // On a busy computer a search takes longer.
                if n % 30 == 0 && all == 0 {
                    let longer = longest.load(Ordering::Relaxed) * 2;
                    longest.store(longer.min(1_000_000), Ordering::Relaxed);
                }
            }
            done.store(true, Ordering::Relaxed);
        });
        assert!(all > 0 && fewer > 0, "{all} {fewer}: it never changed");
        if !link.is_symlink() {
            exchange(&place, &link);
        }
        std::fs::remove_file(&link).unwrap();
    }
}

/// Nothing on the way to an ordinary project is a link: then the kernel is
/// asked one question for a path, not one for each folder in it.
#[tokio::test]
async fn a_read_resolves_no_path_folder_by_folder() {
    let (mut ctx, home) = crate::engine::test_support::read_ctx(None, true).await;
    let home = std::fs::canonicalize(home.path()).unwrap();
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = libc::O_PATH as u64;
    let size = std::mem::size_of_val(&how);
    let here = libc::AT_FDCWD;
    if unsafe { libc::syscall(libc::SYS_openat2, here, c"/".as_ptr(), &how, size) } < 0 {
        return; // An older kernel.
    }
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::write(base.join("a.txt"), "one\ntwo\n").unwrap();
    ctx.cwd = base.clone();
    let by_parts = |dir: &Path| crate::platform::counted::since("resolved by parts", dir);
    by_parts(&base);
    by_parts(&home);
    for (tool, args) in [
        (
            &files::Read as &dyn Tool,
            serde_json::json!({"path": "a.txt"}),
        ),
        (&search::Grep, serde_json::json!({"pattern": "two"})),
        (&search::Glob, serde_json::json!({"pattern": "*.txt"})),
    ] {
        assert!(matches!(tool.assess(&args, &ctx), Risk::None));
        let out = tool.run(args, &ctx).await;
        assert!(!out.is_error, "{out:?}");
        assert_eq!(
            (by_parts(&base), by_parts(&home)),
            (0, 0),
            "{}",
            tool.name()
        );
    }
    // (It does count what has to be looked up that way.)
    symlink("a.txt", base.join("link")).unwrap();
    files::Read
        .run(serde_json::json!({"path": "link"}), &ctx)
        .await;
    assert!(by_parts(&base) > 0);
}

/// What the sandbox for commands holds is looked up for a command. A file
/// tool only asks whether there is one, and which programs Tessera starts: a
/// written file had the whole description made about twenty times.
#[tokio::test]
async fn a_file_tool_never_has_the_sandbox_described() {
    use crate::platform::counted::since;
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (ctx, data) = crate::engine::test_support::sandboxed_ctx(&base).await;
    let sandbox = || since("the sandbox", data.path());
    let programs = || since("the programs", data.path());
    sandbox();
    programs();
    let (text, more) = ("one\ntwo\n", "one\nthree\n");
    for (tool, args, looks) in [
        (
            &files::Write as &dyn Tool,
            serde_json::json!({"path": "a.txt", "content": text}),
            5,
        ),
        (&files::Read, serde_json::json!({"path": "a.txt"}), 0),
        (&search::Grep, serde_json::json!({"pattern": "two"}), 0),
        (&search::Glob, serde_json::json!({"pattern": "*.txt"}), 0),
        (
            &files::Edit,
            serde_json::json!({"path": "a.txt", "replace": [{"old": "two", "new": "three"}]}),
            5,
        ),
    ] {
        let risk = tool.assess(&args, &ctx);
        assert!(matches!(risk, Risk::None), "{}: {risk:?}", tool.name());
        let out = tool.run(args, &ctx).await;
        assert!(!out.is_error, "{out:?}");
        assert_eq!(sandbox(), 0, "{}", tool.name());
        let looked = programs();
        assert!(looked <= looks, "{}: {looked}", tool.name());
    }
    assert_eq!(std::fs::read_to_string(base.join("a.txt")).unwrap(), more);
    // (It does count.)
    ctx.host.session_sandbox(&ctx.session_id);
    assert_eq!((sandbox(), programs()), (1, 1));
}

/// What must not be read was looked up again for each file of a search.
#[tokio::test]
async fn a_search_looks_up_what_is_protected_for_several_files_at_once() {
    let (mut ctx, data) = crate::engine::test_support::read_ctx(None, true).await;
    let dir = tempfile::tempdir().unwrap();
    for n in 0..400 {
        let folder = dir.path().join(format!("folder {}", n % 7));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(format!("file {n}")), "text\n").unwrap();
    }
    ctx.cwd = std::fs::canonicalize(dir.path()).unwrap();
    let looks = || crate::platform::counted::since("the protected folders", data.path());
    looks();
    let args = serde_json::json!({"pattern": "text", "files_only": true});
    let out = search::Grep.run(args, &ctx).await;
    let out = tessera_proto::plain_text(&out.content);
    assert!(out.starts_with("400 matches in 400 files"), "{out}");
    // (400 files, sixteen at a time, and what each of the threads has left.)
    let looks = looks();
    assert!(looks < 60, "{looks}");
}

/// Beside a file that was opened: the same file as when it is looked for from
/// the top, or none, where there is more to it than its name.
#[test]
fn a_file_beside_another_is_the_same_file_or_none() {
    use std::os::unix::fs::MetadataExt;
    let (dir, names) = odd_folder();
    open_again(&dir);
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (mut found, mut none) = (0, 0);
    for folder in ["", "plain", "plain/deep", ".hidden", "closed/in"] {
        let at = base.join(folder);
        let folder = file_object::Opened::open(&at).unwrap();
        for name in &names {
            let path = folder.path.join(name);
            let Some(beside) = folder.beside(path.clone()) else {
                none += 1;
                continue;
            };
            let open = file_object::Opened::open(&path).unwrap();
            let is = |o: &file_object::Opened| {
                let m = o.file.metadata().unwrap();
                (o.path.clone().into_os_string(), m.dev(), m.ino())
            };
            assert_eq!(is(&beside), is(&open));
            found += 1;
        }
        // Not once the folder is somewhere else.
        let file = folder.path.join("new");
        std::fs::write(&file, "text").unwrap();
        assert!(folder.beside(file.clone()).is_some());
        if at != base {
            std::fs::rename(&at, base.join("moved")).unwrap();
            assert!(folder.beside(file).is_none());
            std::fs::rename(base.join("moved"), &at).unwrap();
        }
    }
    assert!(found > 10 && none > 60, "{found} {none}");
}

/// Where the startup files are was looked up again for every word of a
/// command that is a file.
#[tokio::test]
async fn a_command_with_many_files_looks_up_the_startup_files_once() {
    use crate::platform::counted::here;
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (ctx, _data) = crate::engine::test_support::sandboxed_ctx(&base).await;
    let assess = |files: usize| {
        let mut command = String::from("cat");
        for n in 0..files {
            std::fs::write(base.join(format!("file{n}")), "text").unwrap();
            command.push_str(&format!(" file{n}"));
        }
        here("paths resolved");
        bash::Bash.assess(&serde_json::json!({"command": command}), &ctx);
        here("paths resolved")
    };
    let (one, many) = (assess(1), assess(31));
    let each = (many - one) / 30;
    assert!(each < 40, "{each} for each file ({one} for one)");
}

/// A home folder can be a link to another disk. The account folder in it is
/// the same one by both names, and few paths have the home folder looked up.
#[test]
fn the_account_folder_is_known_where_the_home_folder_is_a_link() {
    use crate::platform::counted::here;
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (home, disk) = (base.join("ann"), base.join("disk/ann"));
    std::fs::create_dir_all(&disk).unwrap();
    symlink(&disk, &home).unwrap();
    let account = |path: PathBuf| claude_state_path_on(&path, false, Some(&home));
    for home in [&home, &disk] {
        assert!(account(home.join(".claude/settings.json")), "{home:?}");
        assert!(account(home.join(".claude.json")), "{home:?}");
        assert!(!account(home.join("project/.claude/settings.json")));
    }
    assert!(!account(base.join("disk/.claude/settings.json")));
    here("paths resolved");
    for path in ["notes.md", ".claude.json", "project/.claude/settings.json"] {
        account(home.join(path));
    }
    account(disk.join("notes.md"));
    assert_eq!(here("paths resolved"), 0);
}

/// What a walk leaves out of the protected places can't matter below its
/// root: every path there is covered, and every folder skipped, as with all.
#[test]
fn a_walk_needs_only_what_is_protected_on_its_way() {
    let (dir, names) = odd_folder();
    open_again(&dir);
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let mut paths = vec![PathBuf::from("/"), base.clone()];
    for a in &names {
        paths.push(joined(Some(&base), &[a]));
        paths.extend(names.iter().map(|b| joined(Some(&base), &[a, b])));
    }
    let paths: Vec<PathBuf> = paths.iter().map(|p| before::canonical(p)).collect();
    let some = |start: usize, step: usize| -> Vec<PathBuf> {
        paths.iter().skip(start).step_by(step).cloned().collect()
    };
    let (mut covered, mut left) = (0, 0);
    for n in 0..12 {
        let all = Protected {
            roots: some(2 + n * 7, 211),
            except: some(2 + n * 3, 97),
        };
        for root in some(n % 5, 37) {
            let few = all.clone().within(&root);
            left += all.roots.len() - few.roots.len();
            for path in paths.iter().filter(|p| p.starts_with(&root)) {
                assert_eq!(few.covers(path), all.covers(path), "{path:?} {root:?}");
                assert_eq!(few.skips(path), all.skips(path), "{path:?} {root:?}");
                covered += usize::from(all.covers(path));
            }
        }
    }
    assert!(covered > 100 && left > 100, "{covered} {left}");
    for path in [".npmrc", "project/.npmrc", ".netrc", ".ssh/id_x", "a.txt"] {
        let home = dirs::home_dir();
        for path in [base.join(path), home.clone().unwrap().join(path)] {
            let asked = credential_file_on(&path, false, home.as_deref());
            assert_eq!(credential_file(&path), asked, "{path:?}");
        }
    }
}

/// Every file and folder of a project was compared with every place that is
/// protected, none of which lies in it.
#[tokio::test]
async fn a_walk_compares_no_file_with_places_elsewhere() {
    let (mut ctx, _data) = crate::engine::test_support::read_ctx(None, true).await;
    let dir = tempfile::tempdir().unwrap();
    ctx.cwd = std::fs::canonicalize(dir.path()).unwrap();
    for n in 0..300 {
        std::fs::write(ctx.cwd.join(format!("file {n}")), "text\n").unwrap();
    }
    let compared = || crate::platform::counted::since("compared with what is protected", &ctx.cwd);
    compared();
    let args = serde_json::json!({"pattern": "file 1*"});
    let out = search::Glob.run(args, &ctx).await;
    assert!(!out.is_error && compared() < 10);
    // (Two for each that is read: as it is called, and resolved.)
    let args = serde_json::json!({"pattern": "text", "glob": "file 1"});
    let out = search::Grep.run(args, &ctx).await;
    let (compared, all) = (compared(), ctx.host.protected_paths().roots.len());
    assert!(!out.is_error && compared < 10 + 2 * all, "{compared}");
}

/// Every check of a file to be written compared its whole path with each of
/// about 75 startup files.
#[test]
fn an_ordinary_file_is_not_compared_with_each_startup_file() {
    use crate::platform::counted::here;
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let startup = files::startup_places();
    here("compared with a startup file");
    assert!(!startup(&base.join("project/src/main.rs")));
    assert_eq!(here("compared with a startup file"), 0);
    // The answer is that of comparing with every one of them.
    let home = dirs::home_dir().unwrap();
    let places = crate::node::server_startup_paths(Some(&home));
    let (mut at, mut not) = (0, 0);
    for place in places.iter().take(200) {
        for path in [
            place.clone(),
            place.join("below/it"),
            place.with_extension("other"),
            place.parent().unwrap().to_path_buf(),
            base.join(place.strip_prefix("/").unwrap()),
        ] {
            let canon = before::canonical(&path);
            let every = |p: &PathBuf| canon.starts_with(before::canonical(p));
            let expected = places.iter().any(every);
            assert_eq!(startup(&path), expected, "{path:?}");
            *(if expected { &mut at } else { &mut not }) += 1;
        }
    }
    assert!(at > 100 && not > 100, "{at} {not}");
}

#[test]
fn a_way_back_out_of_a_missing_folder_is_followed() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(base.join("work/deep/er")).unwrap();
    std::fs::create_dir(base.join("other")).unwrap();
    symlink(base.join("work/deep/er"), base.join("work/link")).unwrap();
    for (path, leads, two) in [
        ("work/nothing/../../other/a", "other/a", false),
        ("work/nothing/at/../../../other/a", "other/a", false),
        ("work/deep/../../other/new/a", "other/new/a", false),
        ("work/./nothing/../a", "work/a", false),
        ("work/a", "work/a", false),
        // Over the link and back: by its letters it is `work/a`.
        ("work/link/../a", "work/deep/a", true),
        ("work/nothing/../link/../a", "work/deep/a", true),
        // Back to the same place either way.
        ("work/deep/er/../a", "work/deep/a", false),
    ] {
        assert_eq!(canonical(&base.join(path)), base.join(leads), "{path}");
        assert_eq!(two_places(&base.join(path)), two, "{path}");
    }
    let root = Path::new("/nothing/../../../etc/hostname-not-there");
    assert_eq!(canonical(root), Path::new("/etc/hostname-not-there"));
}
