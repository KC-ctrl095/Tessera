//! How a program takes a new version: found out, never guessed.

use std::path::Path;

use tessera_proto::{ByHand, UpdateWay};

/// What updates a Tessera by hand (Linux, macOS): the installer, run again.
pub const HAND_LINE: &str = concat!(
    "curl -fsSL ",
    env!("CARGO_PKG_REPOSITORY"),
    "/releases/latest/download/install.sh | sh"
);
/// The same in PowerShell.
pub const HAND_LINE_WINDOWS: &str = concat!(
    "irm ",
    env!("CARGO_PKG_REPOSITORY"),
    "/releases/latest/download/install.ps1 | iex"
);

/// What to say, and what to run there: one list, for this program and for
/// another computer's, which says only which installation it is. `program`:
/// where it is known exactly.
pub fn by_hand(kind: ByHand, program: Option<&Path>) -> UpdateWay {
    let (why, command) = match kind {
        ByHand::Source => (
            "This Tessera was built from its source here.",
            Some("git pull && sh scripts/install.sh"),
        ),
        ByHand::Image => (
            "Tessera runs in a container, which always starts from its image. Start it from an image with the new version.",
            None,
        ),
        ByHand::Apt => (
            "Tessera was installed with apt, which updates it too.",
            Some("sudo apt update && sudo apt install --only-upgrade tessera"),
        ),
        ByHand::Pacman => (
            "Tessera was installed with pacman, which updates it too.",
            Some("sudo pacman -Syu"),
        ),
        ByHand::Dnf => (
            "Tessera was installed with a package, which updates it too.",
            Some("sudo dnf upgrade tessera"),
        ),
        ByHand::Nix => (
            "Tessera was installed with Nix, which updates it too.",
            Some("nix profile upgrade --all"),
        ),
        ByHand::Homebrew => (
            "Tessera was installed with Homebrew, which updates it too.",
            Some("brew upgrade tessera"),
        ),
        ByHand::Snap => (
            "Tessera was installed with Snap, which updates it too.",
            Some("sudo snap refresh tessera"),
        ),
        // The person may, as administrator; the server then only has to
        // start again, which it can.
        ByHand::Folder => {
            let (at, run) = match program {
                Some(p) => (
                    format!("in {}", p.parent().unwrap_or(p).display()),
                    format!("sudo {} update", p.display()),
                ),
                None => (
                    "in a folder of the administrator".into(),
                    "sudo tessera update".into(),
                ),
            };
            return UpdateWay::ByHand {
                kind,
                why: format!("Tessera's program is {at}, where it may not change anything itself."),
                command: Some(run),
            };
        }
        ByHand::Unpacked => (
            "This Tessera wasn't put here by its setup.",
            Some(HAND_LINE_WINDOWS),
        ),
        ByHand::Other => ("This Tessera can't update itself.", None),
    };
    UpdateWay::ByHand {
        kind,
        why: why.into(),
        command: command.map(str::to_string),
    }
}

/// What there is to know about a program file.
#[cfg(not(windows))]
#[derive(Debug, Default, Clone)]
pub(super) struct Facts {
    /// Cargo made it, and it still lies where it was made.
    pub built_here: bool,
    /// It is part of an image that comes back as it was.
    pub image: bool,
    /// The package manager that put it there.
    pub package: Option<ByHand>,
    /// Its folder can be changed by us.
    pub writable: bool,
}

#[cfg(not(windows))]
pub(super) fn decide(program: &Path, f: &Facts) -> UpdateWay {
    let kind = if f.built_here {
        ByHand::Source
    } else if f.image {
        ByHand::Image
    } else if let Some(package) = f.package {
        package
    } else if !f.writable {
        ByHand::Folder
    } else {
        return UpdateWay::Itself;
    };
    by_hand(kind, Some(program))
}

pub fn way(program: &Path) -> UpdateWay {
    #[cfg(windows)]
    return super::windows::way(program);
    #[cfg(not(windows))]
    decide(program, &facts(program))
}

#[cfg(not(windows))]
fn facts(program: &Path) -> Facts {
    let folder = program.parent().unwrap_or(Path::new("/"));
    Facts {
        // What cargo keeps at the top of its `target` folder.
        built_here: folder
            .ancestors()
            .take(8)
            .any(|d| d.join(".rustc_info.json").exists()),
        image: in_image(folder),
        package: package(program),
        writable: writable(folder),
    }
}

/// Docker, Podman and Kubernetes start a container from its image again. A
/// folder of its own there (a volume, a home that is mounted) stays. Other
/// containers (LXC, a machine of its own) keep everything.
#[cfg(not(windows))]
fn in_image(folder: &Path) -> bool {
    let container = ["/.dockerenv", "/run/.containerenv"]
        .iter()
        .any(|f| Path::new(f).exists())
        || std::env::var_os("KUBERNETES_SERVICE_HOST").is_some();
    container && super::one_disk(folder, Path::new("/"))
}

#[cfg(not(windows))]
pub(super) fn package(program: &Path) -> Option<ByHand> {
    let path = program.to_str()?;
    if path.starts_with("/nix/store/") {
        return Some(ByHand::Nix);
    }
    if path.contains("/Cellar/") {
        return Some(ByHand::Homebrew);
    }
    if path.starts_with("/snap/") {
        return Some(ByHand::Snap);
    }
    // Packages own what is below /usr and /opt, not /usr/local or a home.
    if path.starts_with("/usr/local/")
        || !["/usr/", "/opt/", "/bin/"]
            .iter()
            .any(|d| path.starts_with(d))
    {
        return None;
    }
    let owns = |ask: &str, args: &[&str]| {
        tessera_secure::system_program(ask).is_some_and(|ask| {
            std::process::Command::new(ask)
                .args(args)
                .arg(path)
                .stdin(std::process::Stdio::null())
                .output()
                .is_ok_and(|o| o.status.success())
        })
    };
    if owns("dpkg-query", &["-S"]) {
        return Some(ByHand::Apt);
    }
    if owns("pacman", &["-Qoq"]) {
        return Some(ByHand::Pacman);
    }
    if owns("rpm", &["-qf"]) {
        return Some(ByHand::Dnf);
    }
    None
}

/// Whether we may put a file into `folder` (its rights, and not a disk that
/// is read-only).
#[cfg(unix)]
fn writable(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(folder.as_os_str().as_bytes())
        .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK | libc::X_OK) } == 0)
}
#[cfg(not(any(unix, windows)))]
fn writable(_: &Path) -> bool {
    false
}
