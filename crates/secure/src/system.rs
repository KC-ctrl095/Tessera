//! Programs of the system. What Tessera starts by itself, outside the
//! sandbox its commands run in, is looked for here and never on the `PATH`:
//! `~/.local/bin` often comes first there, and a command may put a program
//! of any name into it.

use std::path::{Path, PathBuf};

/// Folders only an administrator changes. NixOS and Guix keep theirs below
/// `/run/current-system`.
const FOLDERS: [&str; 6] = [
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/run/current-system/sw/bin",
    "/run/current-system/profile/bin",
];

/// The system's own program of this name; `None` where it has none, which
/// callers take like a program that gives no answer.
pub fn system_program(name: &str) -> Option<PathBuf> {
    FOLDERS
        .iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|p| p.is_file())
}

/// A `PATH` of those folders, for a Tessera that this one starts to ask the
/// system something (`tessera service …`).
pub fn system_path() -> String {
    FOLDERS.join(":")
}
