//! What is written down about an update: `pending.json` while the new
//! program is on trial, `last.json` how the last one went.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tessera_proto::UpdateOutcome;

use super::Here;

/// Starts a new program gets to come up.
pub const TRIES: u32 = 3;

/// An update that isn't over yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pending {
    /// The new version, and the one before.
    pub version: String,
    pub from: String,
    /// The program file both are about.
    pub program: PathBuf,
    pub at: u64,
    #[serde(default)]
    pub by_itself: bool,
    /// The user's other computers come next.
    #[serde(default)]
    pub computers: bool,
    /// The program file was the new version already: another Tessera that
    /// shares it put it there, and whether it stays is that one's affair.
    #[serde(default)]
    pub shared: bool,
    /// The new program isn't in its place yet: it lies in our data and has
    /// this SHA-256. The program before puts it there when it starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// How often the new program was started and didn't stay up.
    #[serde(default)]
    pub starts: u32,
    /// What it said when it last ended.
    #[serde(default)]
    pub trouble: Option<String>,
    /// The version before goes back in its place; why, for the person.
    #[serde(default)]
    pub back: Option<String>,
}

/// An update that is over.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Done {
    #[serde(flatten)]
    pub outcome: UpdateOutcome,
    #[serde(default)]
    pub computers: bool,
    /// It failed for a reason that may be gone tomorrow.
    #[serde(default)]
    pub retry: bool,
}

/// What a program that starts makes of the note it finds.
#[derive(Debug, PartialEq)]
pub(super) enum Start {
    /// It is the one before, and the new one (of this SHA-256) waits to take
    /// its place.
    Place(String),
    /// It is the new one: on trial.
    Try,
    /// It is the new one and had its chances: put the one before back.
    PutBack(String),
    /// It is the one before, put back.
    CameBack(String),
    /// It is the one before: the update never got as far as the new one.
    Interrupted,
    /// Somebody installed another version since.
    Forget,
}

impl Pending {
    pub(super) fn found_by(&self, version: &str) -> Start {
        if version == self.from {
            return match (&self.back, &self.sha256) {
                (Some(why), _) => Start::CameBack(why.clone()),
                // (Something ends it each time it tries: enough.)
                (None, Some(sha256)) if self.starts < TRIES => Start::Place(sha256.clone()),
                (None, _) => Start::Interrupted,
            };
        }
        if version != self.version {
            return Start::Forget;
        }
        match &self.back {
            // (The power went between that decision and doing it.)
            Some(why) => Start::PutBack(why.clone()),
            None if self.starts >= TRIES => Start::PutBack(self.gave_up()),
            None => Start::Try,
        }
    }

    fn gave_up(&self) -> String {
        let said = self
            .trouble
            .as_deref()
            .map(|t| format!(" It said: {t}"))
            .unwrap_or_default();
        format!(
            "Tessera {} didn't keep running here, so {} runs again.{said}",
            self.version, self.from
        )
    }

    #[cfg(unix)]
    pub(super) fn hung(&self) -> String {
        format!(
            "Tessera {} started but didn't answer for five minutes, so {} runs again.",
            self.version, self.from
        )
    }

    pub(super) fn done(&self, ok: bool, message: String, retry: bool) -> Done {
        Done {
            outcome: UpdateOutcome {
                version: self.version.clone(),
                from: self.from.clone(),
                at: crate::util::now_ms(),
                ok,
                message,
                by_itself: self.by_itself,
            },
            computers: self.computers && ok,
            retry,
        }
    }
}

fn read<T: DeserializeOwned>(file: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

impl Here {
    fn write<T: Serialize>(&self, name: &str, what: &T) -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(&self.dir)?;
        let file = self.named(name);
        let new = file.with_extension(format!("tmp{}", std::process::id()));
        // On the disk before it counts: it has to be right after a power cut.
        // (Nothing in it is secret, so it needs no more than the folder has.)
        let written = std::fs::File::create(&new)
            .and_then(|mut f| {
                f.write_all(&serde_json::to_vec_pretty(what)?)?;
                f.sync_all()
            })
            .and_then(|()| crate::platform::put_in_place(&new, &file));
        if written.is_err() {
            let _ = std::fs::remove_file(&new);
        }
        written?;
        super::synced(Some(&self.dir));
        Ok(())
    }

    pub fn pending(&self) -> Option<Pending> {
        read(&self.named("pending"))
    }

    pub(super) fn note(&self, p: &Pending) -> std::io::Result<()> {
        self.write("pending", p)
    }

    pub(super) fn forget(&self) {
        let _ = std::fs::remove_file(self.named("pending"));
        super::synced(Some(&self.dir));
    }

    /// How the last update went.
    pub fn last(&self) -> Option<Done> {
        read(&self.named("last"))
    }

    pub fn record(&self, d: &Done) {
        if let Err(e) = self.write("last", d) {
            tracing::warn!("couldn't keep how the update went: {e}");
        }
    }
}
