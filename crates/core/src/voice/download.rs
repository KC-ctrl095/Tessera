//! A partial file is never visible to a speech engine. Resume only the same
//! pin, and check the final size and SHA-256 over the entire file every time.
use super::{Blocked, catalog::Download, suffixed};
use futures::StreamExt;
use reqwest::header::{CONTENT_RANGE, RANGE};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How much of a download is checked, hashed, written and paced at a time.
/// By the packet that was a thousand waits and looks at the disk a second.
const PIECE: usize = 1024 * 1024;

pub(super) fn partial(dest: &Path, pin: &Download) -> PathBuf {
    suffixed(dest, &format!(".{}-{}.part", pin.size, pin.sha256))
}

async fn read_hash(path: &Path) -> std::io::Result<Sha256> {
    let mut file = std::fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 64 * 1024];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            return Ok(hash);
        }
        hash.update(&buf[..read]);
        tokio::task::yield_now().await;
    }
}

pub(super) async fn matches_pin(path: &Path, pin: &Download) -> Result<bool, String> {
    if !path
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() == pin.size)
    {
        return Ok(false);
    }
    let hash = read_hash(path)
        .await
        .map_err(|e| format!("can't read saved voice file: {e}"))?;
    Ok(format!("{:x}", hash.finalize()) == pin.sha256)
}

pub(super) async fn fetch(
    http: &reqwest::Client,
    pin: &Download,
    dest: &Path,
    progress: impl Fn(u64),
    admit: impl Fn(u64) -> Result<(), Blocked>,
    resume: bool,
) -> Result<(), Blocked> {
    use reqwest::StatusCode;
    let name = pin.url.rsplit('/').next().unwrap_or(pin.url);
    let save = |e| Blocked::Failed(format!("can't save {name}: {e}"));
    let bad_pin = || {
        Blocked::Failed(format!(
            "{name} isn't the expected file (its fingerprint differs); not used"
        ))
    };
    let net = |e: reqwest::Error| {
        if e.is_redirect() {
            Blocked::Failed(format!("couldn't download {name}: redirect refused"))
        } else {
            Blocked::Offline
        }
    };
    let part = if resume {
        partial(dest, pin)
    } else {
        suffixed(dest, ".part")
    };
    let result = async {
        let mut got = if resume {
            part.metadata().map_or(0, |m| m.len())
        } else {
            0
        };
        if got > pin.size {
            return Err(bad_pin());
        }
        admit(got)?;
        if got == pin.size && got > 0 {
            if matches_pin(&part, pin).await? {
                crate::platform::put_in_place(&part, dest).map_err(save)?;
                progress(got);
                return Ok(());
            }
            return Err(bad_pin());
        }
        let mut req = http.get(pin.url).timeout(Duration::from_secs(30 * 60));
        if got != 0 {
            req = req.header(RANGE, format!("bytes={got}-"));
        }
        let response = req.send().await.map_err(net)?;
        match response.status() {
            StatusCode::OK => got = 0, // The mirror doesn't support resume. Restart safely.
            StatusCode::PARTIAL_CONTENT if got > 0 => {
                let expected = format!("bytes {got}-{}/{}", pin.size - 1, pin.size);
                if response
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    != Some(expected.as_str())
                {
                    return Err(bad_pin());
                }
            }
            status
                if resume
                    && (status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS) =>
            {
                return Err(Blocked::Offline);
            }
            status => {
                return Err(Blocked::Failed(format!(
                    "couldn't download {name} (HTTP {})",
                    status.as_u16()
                )));
            }
        }
        let mut options = std::fs::OpenOptions::new();
        options
            .create(true)
            .write(true)
            .append(got > 0)
            .truncate(got == 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&part).map_err(save)?;
        admit(got)?;
        let mut hash = if got == 0 {
            Sha256::new()
        } else {
            read_hash(&part).await.map_err(save)?
        };
        progress(got);
        let mut body = response.bytes_stream();
        let started = tokio::time::Instant::now();
        let initial = got;
        let mut piece = Vec::with_capacity(PIECE);
        let mut ended = None;
        while ended.is_none() {
            match body.next().await {
                Some(Ok(chunk)) => piece.extend_from_slice(&chunk),
                // What came before the line broke is kept for the next try.
                Some(Err(e)) => ended = Some(Err(net(e))),
                None => ended = Some(Ok(())),
            }
            if got + piece.len() as u64 > pin.size {
                return Err(Blocked::Failed(format!(
                    "{name} is larger than expected; not used"
                )));
            }
            if ended.is_none() && piece.len() < PIECE {
                continue;
            }
            admit(got)?;
            hash.update(&piece);
            file.write_all(&piece).map_err(save)?;
            got += piece.len() as u64;
            piece.clear();
            admit(got)?;
            progress(got);
            if resume {
                // Don't take the whole link if its upstream is much faster than we need.
                let elapsed = Duration::from_micros((got - initial) / 4);
                tokio::time::sleep_until(started + elapsed).await;
            }
        }
        ended.transpose()?;
        drop(file);
        if got != pin.size || format!("{:x}", hash.finalize()) != pin.sha256 {
            return Err(bad_pin());
        }
        admit(got)?;
        crate::platform::put_in_place(&part, dest).map_err(save)
    }
    .await;
    if let Err(e) = &result
        && (!resume || !matches!(e, Blocked::Offline | Blocked::Metered))
    {
        let _ = std::fs::remove_file(&part);
    }
    result
}

#[cfg(test)]
pub(super) async fn fetch_test(
    http: &reqwest::Client,
    pin: &Download,
    dest: &Path,
    progress: impl Fn(u64),
) -> Result<(), String> {
    fetch_checked_test(http, pin, dest, progress, |_| Ok(())).await
}

#[cfg(test)]
pub(super) async fn fetch_checked_test(
    http: &reqwest::Client,
    pin: &Download,
    dest: &Path,
    progress: impl Fn(u64),
    admit: impl Fn(u64) -> Result<(), String>,
) -> Result<(), String> {
    fetch(
        http,
        pin,
        dest,
        progress,
        |n| admit(n).map_err(Blocked::Disk),
        false,
    )
    .await
    .map_err(|e| e.status().1)
}
