//! Getting a release's files.

use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{File, MAX_MANIFEST, Problem, Release, Signed, Source};

/// How long a server may take to answer, or to send the next piece.
const QUIET: Duration = Duration::from_secs(30);
/// A download that breaks off goes on where it was, this often.
const TRIES: u32 = 5;

/// A connection of its own: it follows GitHub to where it keeps the files,
/// never to an address without encryption, and carries nothing of this
/// server's but Tessera's version.
fn client(source: &Source) -> Result<reqwest::Client, Problem> {
    let here = !source.feed.starts_with("https://");
    reqwest::Client::builder()
        .user_agent("tessera")
        .redirect(reqwest::redirect::Policy::limited(5))
        .https_only(!here)
        .connect_timeout(QUIET)
        .read_timeout(QUIET)
        .build()
        .map_err(|e| Problem::Disk(e.to_string()))
}

/// The newest release, its signature proven.
pub async fn latest(source: &Source) -> Result<Signed, Problem> {
    let http = client(source)?;
    let (manifest, signature) = tokio::try_join!(
        text(&http, source.manifest_url(), MAX_MANIFEST),
        text(&http, source.signature_url(), 1024),
    )?;
    source.prove(&manifest, &signature)
}

async fn text(http: &reqwest::Client, url: String, most: usize) -> Result<String, Problem> {
    let mut wait = Duration::from_millis(500);
    let mut reply = loop {
        let reply = http.get(&url).send().await.map_err(|_| Problem::Offline)?;
        match reply.status().as_u16() {
            200 => break reply,
            404 => return Err(Problem::NothingPublished),
            // GitHub's nearest copy often says no the first time it is asked for
            // a file it doesn't have yet.
            408 | 429 | 500..=599 if wait < Duration::from_secs(5) => {
                tokio::time::sleep(wait).await;
                wait *= 2;
            }
            status => return Err(Problem::Refused(status)),
        }
    };
    let mut bytes = Vec::new();
    while let Some(piece) = reply.chunk().await.map_err(|_| Problem::Offline)? {
        if bytes.len() + piece.len() > most {
            return Err(Problem::NotSigned);
        }
        bytes.extend_from_slice(&piece);
    }
    String::from_utf8(bytes).map_err(|_| Problem::NotSigned)
}

/// Fetch `file` of `release` to `to` (a new file, or one left by an earlier
/// try, which is replaced). `so_far` hears how many bytes there are. When
/// this returns well, `to` is exactly the build the release lists; otherwise
/// nothing is left behind.
pub async fn download(
    source: &Source,
    release: &Release,
    file: &File,
    to: &Path,
    so_far: impl FnMut(u64),
) -> Result<(), Problem> {
    let done = fetch(source, release, file, to, so_far).await;
    if done.is_err() {
        let _ = tokio::fs::remove_file(to).await;
    }
    done
}

async fn fetch(
    source: &Source,
    release: &Release,
    file: &File,
    to: &Path,
    mut so_far: impl FnMut(u64),
) -> Result<(), Problem> {
    let http = client(source)?;
    let url = source.file_url(&release.version, file);
    let mut out = tokio::fs::File::create(to).await?;
    let mut hash = Sha256::new();
    let mut have = 0u64;
    let mut last = Problem::Offline;
    for attempt in 0..TRIES {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
        }
        let mut ask = http.get(&url);
        if have > 0 {
            ask = ask.header("range", format!("bytes={have}-"));
        }
        let Ok(mut reply) = ask.send().await else {
            continue;
        };
        match reply.status().as_u16() {
            206 if have > 0 => {}
            // From the start (again): what there was is dropped.
            200 => {
                if have > 0 {
                    use tokio::io::AsyncSeekExt;
                    out.set_len(0).await?;
                    out.rewind().await?;
                    (hash, have) = (Sha256::new(), 0);
                }
            }
            status @ (408 | 429 | 500..=599) => {
                last = Problem::Refused(status);
                continue;
            }
            status => return Err(Problem::Refused(status)),
        }
        last = Problem::Offline;
        while let Ok(Some(piece)) = reply.chunk().await {
            have += piece.len() as u64;
            if have > file.size {
                return Err(Problem::Damaged);
            }
            hash.update(&piece);
            out.write_all(&piece).await?;
            so_far(have);
        }
        if have == file.size {
            out.flush().await?;
            out.sync_all().await?;
            return (crate::hex(&hash.finalize()) == file.sha256)
                .then_some(())
                .ok_or(Problem::Damaged);
        }
    }
    Err(last)
}
