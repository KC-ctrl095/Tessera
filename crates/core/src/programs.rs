//! What Tessera starts by itself outside the command sandbox: Claude Code's
//! installer and sign-in, `cloudflared`, the browser, MCP servers. A command
//! that could change one of their files would run outside the sandbox the
//! next time Tessera starts it. So commands see them as they are and can't
//! change them ([`crate::sandbox::Spec::programs`] and `held`), and the file
//! tools refuse.
//!
//! What a program loads by itself is its own business and isn't covered: a
//! script given to an MCP server as an argument, a package `npx` downloads.

use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};

/// Files (or whole folders) and links as they must stay.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Kept {
    pub files: Vec<PathBuf>,
    /// Links on the way to them, held in place: `~/.local/bin/claude` can't
    /// be pointed elsewhere, while other programs still come and go beside it.
    pub links: Vec<PathBuf>,
}

/// The system's own folders: only an administrator changes those.
#[cfg(unix)]
fn of_the_system(p: &Path) -> bool {
    ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/nix", "/snap"]
        .iter()
        .any(|d| p.starts_with(d))
        && !p.starts_with("/usr/local")
}

/// This account can change `p` or put another in its place.
fn changeable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let may = |p: &Path| {
            std::ffi::CString::new(p.as_os_str().as_bytes())
                // SAFETY: a terminated path that outlives the call.
                .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK) } == 0)
        };
        !of_the_system(p) && (may(p) || p.parent().is_some_and(may))
    }
    #[cfg(not(unix))]
    {
        let _ = p;
        true
    }
}

impl Kept {
    /// Keep the program `name` (a path, or a name on the `PATH`) as it is:
    /// its links, its file, and what runs it when it is a script. `whole`:
    /// also what belongs to it, the folder of versions or the package.
    pub fn program(&mut self, name: &Path, whole: bool) {
        self.add(name, whole, 0);
    }

    fn add(&mut self, name: &Path, whole: bool, depth: u32) {
        let Some(path) = name
            .to_str()
            .and_then(crate::platform::find_program)
            .and_then(|p| std::path::absolute(p).ok())
        else {
            return;
        };
        let Some(real) = self.follow(&path) else {
            return;
        };
        let part = whole.then(|| belongs_to(&real)).flatten();
        self.folder(part.unwrap_or_else(|| real.clone()));
        if depth < 3
            && let Some(by) = interpreter(&real)
        {
            self.add(&by, false, depth + 1);
        }
    }

    /// Keep a file or a whole folder, when it is there.
    pub fn folder(&mut self, p: PathBuf) {
        if changeable(&p) && p.exists() && !self.files.iter().any(|f| p.starts_with(f)) {
            self.files.push(p);
        }
    }

    /// Where `path` really is; every link on the way is held.
    fn follow(&mut self, path: &Path) -> Option<PathBuf> {
        let mut left: VecDeque<PathBuf> = path.components().map(|c| c.as_os_str().into()).collect();
        let mut at = PathBuf::new();
        let mut links = 0;
        while let Some(part) = left.pop_front() {
            match part.components().next() {
                Some(Component::ParentDir) => {
                    at.pop();
                }
                Some(Component::CurDir) | None => {}
                Some(_) => {
                    let next = at.join(&part);
                    let Ok(to) = std::fs::read_link(&next) else {
                        at = next;
                        continue;
                    };
                    links += 1;
                    if links > 40 {
                        return None;
                    }
                    if changeable(&next) && !self.links.contains(&next) {
                        self.links.push(next);
                    }
                    for c in to.components().rev() {
                        left.push_front(c.as_os_str().into());
                    }
                }
            }
        }
        at.exists().then_some(at)
    }
}

/// The folder a program's updates change too: Claude Code's versions, or the
/// package of an npm install.
fn belongs_to(real: &Path) -> Option<PathBuf> {
    let dir = real.parent()?;
    if dir.ends_with("versions") {
        return Some(dir.into());
    }
    real.ancestors()
        .find(|d| {
            d.parent().is_some_and(|p| {
                p.ends_with("node_modules")
                    || p.parent().is_some_and(|g| g.ends_with("node_modules"))
                        && p.file_name()
                            .is_some_and(|n| n.to_string_lossy().starts_with('@'))
            }) && !d.file_name().is_some_and(|n| {
                let n = n.to_string_lossy();
                n.starts_with('@') || n == ".bin"
            })
        })
        .map(Path::to_path_buf)
}

/// What a script's first line runs it with.
fn interpreter(file: &Path) -> Option<PathBuf> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(file)
        .ok()?
        .take(256)
        .read_to_end(&mut head)
        .ok()?;
    let line = head.strip_prefix(b"#!")?.split(|b| *b == b'\n').next()?;
    let line = std::str::from_utf8(line).ok()?;
    let mut words = line.split_whitespace();
    let first = words.next()?;
    if !first.ends_with("/env") {
        return Some(first.into());
    }
    words
        .find(|w| !w.starts_with('-') && !w.contains('='))
        .map(PathBuf::from)
}

/// A program somebody installed for the whole computer, to be started outside
/// the sandbox. macOS and Windows have no sandbox to get out of: there it is
/// the first one on the `PATH`.
pub(crate) fn installed(name: &str) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    return tessera_secure::system_program(name).or_else(|| {
        let own = Path::new("/usr/local/bin").join(name);
        (own.is_file() && !changeable(&own)).then_some(own)
    });
    #[cfg(not(target_os = "linux"))]
    crate::platform::find_program(name)
}

/// The folders of the `PATH` with those in the home folder last: what
/// Tessera starts outside the sandbox finds the system's programs first, not
/// one of the same name that a command left in `~/.local/bin`.
pub(crate) fn system_first(path: &std::ffi::OsStr, home: &Path) -> Vec<PathBuf> {
    let (own, system): (Vec<PathBuf>, Vec<PathBuf>) =
        std::env::split_paths(path).partition(|d| d.starts_with(home));
    system.into_iter().chain(own).collect()
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn program(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        std::fs::set_permissions(path, PermissionsExt::from_mode(0o755)).unwrap();
    }

    /// Runs `test` again with a program of each of these names first on the
    /// `PATH`, as a command could leave them in `~/.local/bin`: none of them
    /// may be started.
    #[cfg(target_os = "linux")]
    pub(crate) fn nothing_from_the_path(test: &str, run: impl FnOnce()) {
        if std::env::var_os("TESSERA_STAND_INS").is_some() {
            return run();
        }
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "dpkg-query",
            "ffmpeg",
            "nmcli",
            "pacman",
            "python3",
            "rpm",
            "systemctl",
            "tar",
            "timeout",
            "unzip",
        ] {
            program(&dir.path().join(name), "#!/bin/sh\n: > \"$0.ran\"\n");
        }
        let path = std::env::var("PATH").unwrap();
        let again = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env("PATH", format!("{}:{path}", dir.path().display()))
            .env("TESSERA_STAND_INS", "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&again.stdout);
        assert!(
            again.status.success() && said.contains("1 passed"),
            "{said}"
        );
        let ran: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".ran"))
            .collect();
        assert!(ran.is_empty(), "{test} started {ran:?}");
    }

    #[test]
    fn a_link_counts_with_its_target_and_the_folder_of_versions() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(dir.path()).unwrap();
        let versions = root.join("share/claude/versions");
        program(&versions.join("2.1.354"), "x");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        symlink("../share/claude/versions/2.1.354", root.join("bin/claude")).unwrap();
        let mut kept = Kept::default();
        kept.program(&root.join("bin/claude"), true);
        assert_eq!(kept.links, [root.join("bin/claude")]);
        assert_eq!(kept.files, [versions]);
    }

    #[test]
    fn a_script_counts_with_what_runs_it_and_a_package_as_a_whole() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(dir.path()).unwrap();
        let node = root.join("versions-of-node/v22/bin/node");
        program(&node, "x");
        let package = root.join("lib/node_modules/@maker/tool");
        program(
            &package.join("cli.js"),
            &format!("#!{} --flag\n", node.display()),
        );
        std::fs::create_dir_all(root.join("bin")).unwrap();
        symlink(package.join("cli.js"), root.join("bin/tool")).unwrap();
        // A folder on the way that is a link itself.
        symlink(root.join("bin"), root.join("current")).unwrap();
        let mut kept = Kept::default();
        kept.program(&root.join("current/tool"), true);
        assert_eq!(kept.links, [root.join("current"), root.join("bin/tool")]);
        assert_eq!(kept.files, [package.clone(), node.clone()]);
        // Not the whole package where someone may be working on it.
        let mut kept = Kept::default();
        kept.program(&root.join("bin/tool"), false);
        assert_eq!(kept.files, [package.join("cli.js"), node]);
    }

    #[test]
    fn the_systems_own_programs_and_missing_ones_need_nothing() {
        let mut kept = Kept::default();
        kept.program(Path::new("/bin/sh"), true);
        kept.program(Path::new("/nowhere/at/all"), true);
        kept.program(Path::new("no-such-program-anywhere"), true);
        assert_eq!(kept, Kept::default());
    }

    #[test]
    fn the_home_folders_programs_come_last() {
        let path = std::ffi::OsString::from("/home/me/.local/bin:/usr/bin:/home/me/bin:/bin");
        assert_eq!(
            system_first(&path, Path::new("/home/me")),
            ["/usr/bin", "/bin", "/home/me/.local/bin", "/home/me/bin"].map(PathBuf::from)
        );
    }
}
