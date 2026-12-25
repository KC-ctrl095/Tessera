//! Just enough of zip to open a 3MF: the file list and stored or deflated
//! entries, with bounds on what they unpack to.

use std::io::Read;

use crate::mesh::Budget;

/// The most one model file inside may unpack to.
pub(crate) const MAX_ENTRY: u64 = 384 << 20;
/// The most entries listed, and the longest name of one.
const MAX_ENTRIES: usize = 10_000;
const MAX_NAME: usize = 1024;

pub(crate) struct Zip<'a> {
    bytes: &'a [u8],
    entries: Vec<Entry>,
}

struct Entry {
    name: String,
    method: u16,
    encrypted: bool,
    packed: u64,
    size: u64,
    header: u64,
}

fn number(bytes: &[u8], at: usize, len: usize) -> Result<u64, String> {
    let part = at
        .checked_add(len)
        .and_then(|end| bytes.get(at..end))
        .ok_or("is a damaged zip archive")?;
    Ok(part.iter().rev().fold(0, |n, &b| (n << 8) | u64::from(b)))
}

impl<'a> Zip<'a> {
    pub fn open(bytes: &'a [u8]) -> Result<Self, String> {
        // The end record is last, followed only by a comment of at most 64 KB.
        let from = bytes.len().saturating_sub(22 + 0xFFFF);
        let end = bytes[from..]
            .windows(4)
            .rposition(|w| w == b"PK\x05\x06")
            .map(|i| from + i)
            .ok_or("isn't a complete zip archive (a 3MF is one)")?;
        let mut count = number(bytes, end + 10, 2)?;
        let mut at = number(bytes, end + 16, 4)?;
        // Larger archives keep the real numbers in a second record.
        if let Some(locator) = end
            .checked_sub(20)
            .filter(|&l| bytes[l..].starts_with(b"PK\x06\x07"))
        {
            let record = usize::try_from(number(bytes, locator + 8, 8)?)
                .ok()
                .filter(|&r| bytes.get(r..).is_some_and(|b| b.starts_with(b"PK\x06\x06")))
                .ok_or("is a damaged zip archive")?;
            count = number(bytes, record + 32, 8)?;
            at = number(bytes, record + 48, 8)?;
        }
        let mut at = usize::try_from(at).map_err(|_| "is a damaged zip archive")?;
        let mut entries = Vec::new();
        for _ in 0..count.min(MAX_ENTRIES as u64) {
            if !bytes
                .get(at..)
                .is_some_and(|b| b.starts_with(b"PK\x01\x02"))
            {
                return Err("is a damaged zip archive".into());
            }
            let flags = number(bytes, at + 8, 2)?;
            let method = number(bytes, at + 10, 2)? as u16;
            let mut packed = number(bytes, at + 20, 4)?;
            let mut size = number(bytes, at + 24, 4)?;
            let name_len = number(bytes, at + 28, 2)? as usize;
            let extra_len = number(bytes, at + 30, 2)? as usize;
            let comment_len = number(bytes, at + 32, 2)? as usize;
            let mut header = number(bytes, at + 42, 4)?;
            let name_at = at + 46;
            let name = bytes
                .get(name_at..name_at + name_len)
                .filter(|n| n.len() <= MAX_NAME)
                .ok_or("is a damaged zip archive")?;
            // The 64-bit sizes, present only for the fields that overflowed.
            let mut extra = name_at + name_len;
            let extra_end = extra + extra_len;
            while extra + 4 <= extra_end {
                let id = number(bytes, extra, 2)?;
                let len = number(bytes, extra + 2, 2)? as usize;
                if id == 1 {
                    let mut field = extra + 4;
                    for value in [&mut size, &mut packed, &mut header] {
                        if *value == 0xFFFF_FFFF {
                            *value = number(bytes, field, 8)?;
                            field += 8;
                        }
                    }
                }
                extra += 4 + len;
            }
            entries.push(Entry {
                name: String::from_utf8_lossy(name).replace('\\', "/"),
                method,
                encrypted: flags & 1 != 0,
                packed,
                size,
                header,
            });
            at = extra_end + comment_len;
        }
        Ok(Zip { bytes, entries })
    }

    pub fn has(&self, path: &str) -> bool {
        self.find(path).is_some()
    }

    fn find(&self, path: &str) -> Option<&Entry> {
        let path = path.trim_start_matches('/');
        self.entries
            .iter()
            .find(|e| e.name.trim_start_matches('/').eq_ignore_ascii_case(path))
    }

    /// The unpacked text of an entry of at most `max` bytes.
    pub fn text(&self, path: &str, max: u64, budget: &mut Budget) -> Result<String, String> {
        let entry = self
            .find(path)
            .ok_or_else(|| "is missing a part it refers to".to_string())?;
        if entry.encrypted {
            return Err("is password protected".into());
        }
        if entry.size > max.min(budget.unpacked) {
            return Err("unpacks to more than can be read".into());
        }
        let header = usize::try_from(entry.header).map_err(|_| "is a damaged zip archive")?;
        if !self
            .bytes
            .get(header..)
            .is_some_and(|b| b.starts_with(b"PK\x03\x04"))
        {
            return Err("is a damaged zip archive".into());
        }
        let start = header
            + 30
            + number(self.bytes, header + 26, 2)? as usize
            + number(self.bytes, header + 28, 2)? as usize;
        let data = usize::try_from(entry.packed)
            .ok()
            .and_then(|n| start.checked_add(n))
            .and_then(|end| self.bytes.get(start..end))
            .ok_or("is cut short")?;
        let out = match entry.method {
            0 => data.to_vec(),
            8 => {
                // The announced size is not trusted: reading stops at it.
                let mut out = Vec::with_capacity(entry.size as usize);
                flate2::read::DeflateDecoder::new(data)
                    .take(entry.size + 1)
                    .read_to_end(&mut out)
                    .map_err(|_| "has damaged compressed data")?;
                out
            }
            _ => return Err("uses a compression other than deflate".into()),
        };
        if out.len() as u64 > entry.size {
            return Err("unpacks to more than it announces".into());
        }
        budget.unpacked -= out.len() as u64;
        String::from_utf8(out).map_err(|_| "has text that isn't UTF-8".into())
    }
}
