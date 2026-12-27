//! One program out of a release's `.tar.gz`.

use std::io::{self, Read, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::{MAX_FILE, Problem};

/// Write the file `name` of the archive to `to`, a new file only its owner
/// can change and anyone may run. Everything else in the archive is passed
/// over: no path of it is ever used, so none can lead anywhere. Returns the
/// SHA-256 of what the archive holds: whoever uses the file later can see
/// whether it still is that.
pub fn unpack(archive: &Path, name: &str, to: &Path) -> Result<String, Problem> {
    let mut tar = flate2::read::GzDecoder::new(io::BufReader::new(std::fs::File::open(archive)?));
    let done = member(&mut tar, name, to);
    if done.is_err() {
        let _ = std::fs::remove_file(to);
    }
    done
}

fn member(tar: &mut impl Read, name: &str, to: &Path) -> Result<String, Problem> {
    let mut head = [0u8; 512];
    loop {
        // Two empty blocks end an archive, and so does its end.
        if tar.read_exact(&mut head).is_err() || head.iter().all(|b| *b == 0) {
            return Err(Problem::Damaged);
        }
        let size = octal(&head[124..136]).ok_or(Problem::Damaged)?;
        let kind = head[156];
        let its = text(&head[..100]);
        if matches!(kind, b'0' | 0) && its.trim_start_matches("./") == name {
            if size == 0 || size > MAX_FILE {
                return Err(Problem::Damaged);
            }
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o755);
            }
            let mut out = options.open(to)?;
            let mut read = Hashed(tar.take(size), Sha256::new());
            if io::copy(&mut read, &mut out)? != size {
                return Err(Problem::Damaged);
            }
            out.flush()?;
            out.sync_all()?;
            return Ok(crate::hex(&read.1.finalize()));
        }
        // Its contents, filled up to whole blocks.
        let skip = size.div_ceil(512) * 512;
        if io::copy(&mut tar.take(skip), &mut io::sink())? != skip {
            return Err(Problem::Damaged);
        }
    }
}

/// What is read through it is counted into the hash.
struct Hashed<R>(R, Sha256);

impl<R: Read> Read for Hashed<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        self.1.update(&buf[..n]);
        Ok(n)
    }
}

fn text(field: &[u8]) -> String {
    let end = field.iter().position(|b| *b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

fn octal(field: &[u8]) -> Option<u64> {
    let t = text(field);
    let t = t.trim();
    if t.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(t, 8).ok()
}
