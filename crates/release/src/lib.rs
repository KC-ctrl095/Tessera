//! Tessera's published releases: read, prove, fetch, unpack.
//!
//! A release is announced by one small file in the project's repository,
//! `releases/latest.json`, with an Ed25519 signature beside it
//! (`latest.json.sig`). Whatever updates itself (the server, another
//! computer, an app) proves that signature with the public key built into it
//! (`keys.txt`) and then takes only what the file lists: a build by name from
//! that version's release, proven by its size and SHA-256. Whoever serves the
//! files, or passes them on, can't change what gets installed; and nothing
//! here ever offers an older version.
//!
//! What is done with a proven build is up to whom it is for: the server and
//! other computers in `tessera-core`, the apps in their own shells.

use std::collections::BTreeMap;
use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};

mod fetch;
mod unpack;
pub use fetch::{download, latest};
pub use unpack::unpack;

/// The kind of `latest.json` this build understands.
pub const SCHEMA: u32 = 1;
/// The file is a few kilobytes; anything bigger isn't one.
pub const MAX_MANIFEST: usize = 128 * 1024;
/// No build is this big.
pub const MAX_FILE: u64 = 1 << 30;
/// What is signed is this line and then the file: a signature made for
/// anything else never counts here.
const CONTEXT: &[u8] = b"tessera release\n";
/// The lines a release may say about itself.
const MAX_NOTES: usize = 12;

/// A published release (`releases/latest.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Release {
    pub schema: u32,
    /// "0.3.0".
    pub version: String,
    /// The day it was published, "2026-12-24".
    pub date: String,
    /// What is new, a sentence each.
    #[serde(default)]
    pub notes: Vec<String>,
    /// Its builds, by platform (see [`cli_platform`], [`desktop_platform`]).
    pub files: BTreeMap<String, File>,
    /// SHA-256 of the certificate the Android app is signed with (lowercase
    /// hex): Android installs an update only over the same one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_certificate: Option<String>,
}

/// One build of a release.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct File {
    /// Its name among the release's files, e.g. `tessera-linux-x86_64.tar.gz`.
    pub name: String,
    pub size: u64,
    /// Lowercase hex.
    pub sha256: String,
}

/// A release whose signature was proven, with the proof: whoever gets it from
/// us (an app, another computer) proves it again for itself ([`prove`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Signed {
    pub release: Release,
    /// `latest.json` as it was published, to the byte.
    pub manifest: String,
    /// Its signature, base64.
    pub signature: String,
}

/// Why something about a release didn't work, in words for the person.
#[derive(Debug, Clone, PartialEq)]
pub enum Problem {
    /// This build has no key to prove releases with (built from source).
    NoSource,
    Offline,
    /// It answered, but not with a release (an HTTP status).
    Refused(u16),
    NothingPublished,
    /// Not signed by a key this build knows.
    NotSigned,
    /// Signed, but this build can't read it: a newer kind of file.
    TooNew,
    /// The release has no build for this platform.
    NotForThis(String),
    /// The build is not the one the release lists.
    Damaged,
    /// Bytes needed, bytes free.
    NoRoom(u64, u64),
    /// Reading or writing here failed.
    Disk(String),
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoSource => f.write_str(
                "This build of Tessera was made from source, so it can't look for new versions.",
            ),
            Self::Offline => f.write_str("GitHub can't be reached right now."),
            Self::Refused(status) => write!(
                f,
                "GitHub didn't hand it over (error {status}). Try again later."
            ),
            Self::NothingPublished => f.write_str("No version has been published yet."),
            Self::NotSigned => {
                f.write_str("The new version isn't signed by Tessera's maker, so it wasn't used.")
            }
            Self::TooNew => f.write_str(
                "The new version can't be installed from here. Download it from the release page.",
            ),
            Self::NotForThis(platform) => write!(
                f,
                "The new version has no build for this device ({platform})."
            ),
            Self::Damaged => {
                f.write_str("The download arrived damaged and wasn't used. Try again.")
            }
            Self::NoRoom(needs, free) => write!(
                f,
                "There isn't enough room: it needs {} MB, {} MB are free.",
                needs.div_ceil(1_000_000),
                free / 1_000_000
            ),
            Self::Disk(why) => write!(f, "The new version couldn't be written: {why}"),
        }
    }
}

impl std::error::Error for Problem {}

impl From<std::io::Error> for Problem {
    fn from(e: std::io::Error) -> Self {
        Self::Disk(e.to_string())
    }
}

/// Where releases are announced and kept, and whose signature counts.
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    /// The folder `latest.json` is in.
    feed: String,
    /// The folder with one folder of builds a version (`v0.3.0`).
    files: String,
    /// The folder with one page a version, for people.
    pages: String,
    keys: Vec<[u8; 32]>,
}

impl Source {
    /// The source this program was built for: its own repository on GitHub.
    pub fn built_in() -> Result<Self, Problem> {
        // Test builds of the apps, which have no environment of their own.
        if let (Some(at), Some(key)) = (
            option_env!("TESSERA_BUILD_UPDATE_SOURCE"),
            option_env!("TESSERA_BUILD_UPDATE_KEY"),
        ) {
            return Self::at(at, key);
        }
        Self::github(env!("CARGO_PKG_REPOSITORY"), include_str!("../keys.txt"))
    }

    /// [`built_in`](Self::built_in), or the one named in the environment
    /// (`TESSERA_UPDATE_SOURCE` and `TESSERA_UPDATE_KEY`: tests, a mirror).
    pub fn current() -> Result<Self, Problem> {
        match (
            std::env::var("TESSERA_UPDATE_SOURCE"),
            std::env::var("TESSERA_UPDATE_KEY"),
        ) {
            (Ok(at), Ok(key)) => Self::at(&at, &key),
            _ => Self::built_in(),
        }
    }

    fn github(repository: &str, keys: &str) -> Result<Self, Problem> {
        let repository = repository.trim_end_matches('/').trim_end_matches(".git");
        let name = repository
            .strip_prefix("https://github.com/")
            .ok_or(Problem::NoSource)?;
        let source = Self {
            feed: format!("https://raw.githubusercontent.com/{name}/main/releases"),
            files: format!("{repository}/releases/download"),
            pages: format!("{repository}/releases/tag"),
            keys: read_keys(keys),
        };
        (!source.keys.is_empty())
            .then_some(source)
            .ok_or(Problem::NoSource)
    }

    /// Everything in one folder: `latest.json` and a folder a version. Over
    /// https, or from this computer itself.
    pub fn at(folder: &str, keys: &str) -> Result<Self, Problem> {
        let folder = folder.trim().trim_end_matches('/');
        let url = url::Url::parse(folder).map_err(|_| Problem::NoSource)?;
        let keys = read_keys(keys);
        let safe = url.scheme() == "https" || (url.scheme() == "http" && is_here(&url));
        if !safe || keys.is_empty() {
            return Err(Problem::NoSource);
        }
        Ok(Self {
            feed: folder.into(),
            files: folder.into(),
            pages: folder.into(),
            keys,
        })
    }

    pub fn manifest_url(&self) -> String {
        format!("{}/latest.json", self.feed)
    }

    pub fn signature_url(&self) -> String {
        format!("{}/latest.json.sig", self.feed)
    }

    pub fn file_url(&self, version: &str, file: &File) -> String {
        format!("{}/v{version}/{}", self.files, file.name)
    }

    /// The page about a version, for people.
    pub fn page(&self, version: &str) -> String {
        format!("{}/v{version}", self.pages)
    }

    /// Read `manifest` if `signature` (base64) was made for it by one of this
    /// source's keys, and it is a release this build understands.
    pub fn prove(&self, manifest: &str, signature: &str) -> Result<Signed, Problem> {
        let sig = STANDARD
            .decode(signature.trim())
            .map_err(|_| Problem::NotSigned)?;
        let signed = [CONTEXT, manifest.as_bytes()].concat();
        let ok = manifest.len() <= MAX_MANIFEST
            && self.keys.iter().any(|key| {
                ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
                    .verify(&signed, &sig)
                    .is_ok()
            });
        if !ok {
            return Err(Problem::NotSigned);
        }
        // The kind first: a later one may look different altogether.
        #[derive(Deserialize)]
        struct Kind {
            schema: u32,
        }
        let kind: Kind = serde_json::from_str(manifest).map_err(|_| Problem::TooNew)?;
        if kind.schema != SCHEMA {
            return Err(Problem::TooNew);
        }
        let mut release: Release = serde_json::from_str(manifest).map_err(|_| Problem::TooNew)?;
        let sound = semver::Version::parse(&release.version).is_ok()
            && release.files.values().all(File::sound);
        if !sound {
            return Err(Problem::TooNew);
        }
        release.notes.truncate(MAX_NOTES);
        Ok(Signed {
            release,
            manifest: manifest.into(),
            signature: signature.trim().into(),
        })
    }
}

/// [`Source::prove`] for the source of this program.
pub fn prove(manifest: &str, signature: &str) -> Result<Signed, Problem> {
    Source::current()?.prove(manifest, signature)
}

impl File {
    /// A plain name, a size and a hash that can be ones.
    fn sound(&self) -> bool {
        !self.name.is_empty()
            && self.name.len() <= 128
            && !self.name.starts_with('.')
            && self
                .name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
            && (1..=MAX_FILE).contains(&self.size)
            && self.sha256.len() == 64
            && self
                .sha256
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }
}

impl Release {
    /// Its build for `platform`.
    pub fn file(&self, platform: &str) -> Result<&File, Problem> {
        self.files
            .get(platform)
            .ok_or_else(|| Problem::NotForThis(platform.into()))
    }
}

/// Whether `a` is a later version than `b`. What isn't a version is never
/// later, and nothing is later than what isn't one.
pub fn newer(a: &str, b: &str) -> bool {
    match (semver::Version::parse(a), semver::Version::parse(b)) {
        (Ok(a), Ok(b)) => a.cmp_precedence(&b).is_gt(),
        _ => false,
    }
}

/// The platform of the `tessera` program this is built into: a `.tar.gz`
/// with `tessera` in it (Linux, macOS), a `.zip` on Windows.
pub fn cli_platform() -> String {
    format!("{}-{}-cli", std::env::consts::OS, std::env::consts::ARCH)
}

/// Lowercase hex, as hashes are written in a feed.
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The platform of the desktop app: a `.tar.gz` with `tessera-desktop` in it
/// (Linux), the setup on Windows, which brings the server along.
pub fn desktop_platform() -> String {
    format!(
        "{}-{}-desktop",
        std::env::consts::OS,
        std::env::consts::ARCH
    )
}

/// The platform of the Android app.
pub fn android_platform() -> String {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        other => other,
    };
    format!("android-{arch}")
}

/// An address on this computer itself.
fn is_here(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => name == "localhost",
        None => false,
    }
}

fn read_keys(text: &str) -> Vec<[u8; 32]> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|l| STANDARD.decode(l).ok()?.try_into().ok())
        .collect()
}

#[cfg(test)]
mod tests;
