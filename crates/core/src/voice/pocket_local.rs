//! Your own build of the natural voice's program, for a processor the
//! official release doesn't run on (one without AVX2). Off unless
//! the server's settings file names a program and its SHA-256:
//!
//! ```toml
//! [voice.natural_program]
//! path = "/home/user/pocket-tts/target/release/pocket-tts"
//! sha256 = "…"
//! ```
//!
//! Nothing is downloaded for it. The file is read once at start, refused
//! unless its fingerprint is the one in the settings, and copied into
//! Tessera's own voice folder: the copy is what runs, under the same limits
//! as the official program. The model and the voices are still the pinned
//! official files.
use std::path::Path;

use sha2::{Digest, Sha256};

use super::Program;
use crate::voice::catalog::Download;

/// Where the checked copy lives in the voice folder.
pub(in crate::voice) const DIR: &str = "pocket-local";
#[cfg(not(windows))]
const BIN: &str = "pocket-tts";
#[cfg(windows)]
const BIN: &str = "pocket-tts.exe";
/// No build of the program is near this size (the official ones are 20 MB).
const LARGEST: u64 = 256 * 1024 * 1024;

/// The adopted program, for the whole server. Tests keep theirs per thread.
#[cfg(not(test))]
static CHOSEN: parking_lot::RwLock<Option<Program>> = parking_lot::RwLock::new(None);
#[cfg(test)]
thread_local! {
    static CHOSEN: std::cell::Cell<Option<Program>> = const { std::cell::Cell::new(None) };
}

fn choose(program: Option<Program>) {
    #[cfg(not(test))]
    {
        *CHOSEN.write() = program;
    }
    #[cfg(test)]
    CHOSEN.set(program);
}

/// The owner's program, once it was checked and copied.
pub(super) fn program() -> Option<Program> {
    #[cfg(not(test))]
    return *CHOSEN.read();
    #[cfg(test)]
    CHOSEN.get()
}

/// Whether `p` is the owner's program (nothing is downloaded for it).
pub(super) fn is(p: &Program) -> bool {
    p.dir == DIR
}

/// Check the file at `path` against `sha256` and make its copy the program
/// the natural voice runs.
fn adopt(root: &Path, path: &Path, sha256: &str) -> Result<Program, String> {
    let wanted = sha256.trim().to_ascii_lowercase();
    if wanted.len() != 64 || !wanted.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("its sha256 in the settings is not a SHA-256 (64 hex digits)".into());
    }
    if !path.is_absolute() {
        return Err("its path in the settings is not a full path".into());
    }
    let size = std::fs::metadata(path)
        .map_err(|e| format!("it can't be read: {e}"))?
        .len();
    if size == 0 || size > LARGEST {
        return Err("it is empty or far too large to be the program".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("it can't be read: {e}"))?;
    let found = format!("{:x}", Sha256::digest(&bytes));
    if found != wanted {
        return Err(format!(
            "its fingerprint differs from the one in the settings (the file has {found})"
        ));
    }
    let program = Program {
        dir: DIR,
        bin: BIN,
        archive: Download {
            url: "",
            // Once per start of the server.
            sha256: Box::leak(wanted.into_boxed_str()),
            size: 0,
        },
    };
    let dir = root.join(DIR);
    let copy = dir.join(BIN);
    let part = super::Part::Program(program);
    // The copy of an earlier start is used again only if it is still this file.
    let same = part.receipt(root).is_file()
        && part.usable(root)
        && std::fs::read(&copy).is_ok_and(|kept| kept == bytes);
    if !same {
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| format!("its copy can't be made: {e}"))?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o700);
        }
        use std::io::Write;
        options
            .open(&copy)
            .and_then(|mut file| file.write_all(&bytes))
            .map_err(|e| format!("its copy can't be made: {e}"))?;
        part.mark(root)?;
    }
    Ok(program)
}

impl crate::voice::Voice {
    /// Take the owner's own program named in the settings, or none. Called
    /// once when the server starts. A file that doesn't match is refused,
    /// the log says why, and the voice goes on as if none was named.
    pub fn adopt_natural_program(&self, named: Option<&crate::config::NaturalProgram>) {
        let Some(named) = named else {
            choose(None);
            return;
        };
        match adopt(&self.dir, Path::new(&named.path), &named.sha256) {
            Ok(program) => {
                tracing::info!(
                    "the natural voice runs the local program named in the settings ({})",
                    named.path
                );
                choose(Some(program));
            }
            Err(why) => {
                tracing::warn!(
                    "the local program for the natural voice ({}) is not used: {why}",
                    named.path
                );
                choose(None);
                let _ = std::fs::remove_dir_all(self.dir.join(DIR));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::Voice;

    fn named(path: &Path, sha256: &str) -> crate::config::NaturalProgram {
        crate::config::NaturalProgram {
            path: path.to_string_lossy().into_owned(),
            sha256: sha256.into(),
        }
    }

    #[test]
    fn a_local_program_runs_only_with_its_fingerprint_and_is_never_downloaded() {
        let home = tempfile::tempdir().unwrap();
        let voice = Voice::new(home.path());
        let built = home.path().join("my-build");
        std::fs::write(&built, b"a program built here").unwrap();
        let sha = format!("{:x}", Sha256::digest(b"a program built here"));

        // Off by default.
        voice.adopt_natural_program(None);
        assert!(program().is_none());

        // Named with its fingerprint: the copy in the voice folder runs.
        voice.adopt_natural_program(Some(&named(&built, &sha.to_uppercase())));
        let p = super::super::program().expect("the local program is the build for here");
        assert!(is(&p));
        assert_eq!(p.archive.sha256, sha);
        let copy = voice.dir().join(DIR).join(BIN);
        assert_eq!(std::fs::read(&copy).unwrap(), b"a program built here");
        assert_eq!(voice.program_path(p), Some(copy.clone()));
        // The natural voices are offered, and what is downloaded for one is
        // the model, the tokenizer and the voice: never a program.
        assert_eq!(Voice::voice_for("", "en"), super::super::DEFAULT_VOICE);
        let parts = super::super::parts(super::super::DEFAULT_VOICE);
        assert!(
            parts
                .iter()
                .all(|part| !matches!(part, crate::voice::Part::Program(p) if is(p)))
        );
        assert!(parts.iter().any(
            |part| matches!(part, crate::voice::Part::File(rel, _) if rel == "pocket/model.safetensors")
        ));
        // A speed check made with another build doesn't count for this one.
        assert!(super::super::fitness(voice.dir(), &p).is_none());

        // The file changed after it was named: refused, and the copy is gone.
        std::fs::write(&built, b"something else").unwrap();
        voice.adopt_natural_program(Some(&named(&built, &sha)));
        assert!(program().is_none());
        assert!(!copy.exists());

        // A fingerprint that is none, a relative path, a missing file.
        for (path, sha256) in [
            (built.as_path(), "abc"),
            (Path::new("my-build"), sha.as_str()),
            (home.path().join("nothing").as_path(), sha.as_str()),
        ] {
            voice.adopt_natural_program(Some(&named(path, sha256)));
            assert!(program().is_none());
        }
    }
}
