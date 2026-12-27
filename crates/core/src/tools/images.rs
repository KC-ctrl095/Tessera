//! Pictures sent to models: what every provider accepts.
//!
//! An image stays in the conversation and goes with every later request, so
//! one a provider refuses breaks every turn after it, and a needlessly big
//! one slows each of them. Models look at no more than ~1,600–2,600 pixels
//! a side; larger pictures are only shrunk on their side.

use base64::Engine;
use std::path::Path;

/// The largest picture sent: under 5 MB once base64-encoded, the limit of
/// Claude on Amazon Bedrock and Google Cloud (Anthropic's own API takes 10).
pub const MAX_BYTES: usize = 3_600_000;
/// Anthropic refuses pictures more than 8000 pixels on a side.
pub const MAX_SIDE: u32 = 8000;

/// From this many bytes of base64 on a picture is only held while somebody
/// needs it (`store/pictures.rs`, `llm/body.rs`).
pub(crate) const BIG: usize = 16 * 1024;

/// What to do about a picture that is too big.
pub const SHRINK_HINT: &str = "Make a smaller copy and look at that instead, e.g. \
`magick in.png -resize '2000x2000>' -quality 85 small.jpg` (ImageMagick) or \
`ffmpeg -i in.png -vf \"scale='min(2000,iw)':-2\" small.jpg`.";

pub fn mime_for_path(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub fn mime_for_bytes(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xff, 0xd8]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// A bounded raster picture. The headers, not the file name or a machine's
/// claimed dimensions, say which kind of picture it is and how large.
///
/// Nothing is decoded here, on purpose: a decoder allocates by what the file
/// claims (a crafted JPEG of a few hundred bytes asked one for 4 GiB per
/// colour component), and even an honest 8000 x 8000 picture costs one
/// 0.5 to 1 GB. A picture whose data is cut short or damaged is stored; a
/// provider that refuses it marks it, and it is not sent again.
pub fn size_for_mime(bytes: &[u8], mime: &str) -> Result<(u32, u32), String> {
    if let Some(why) = unfit(bytes) {
        return Err(why);
    }
    let (w, h) = read(bytes)?;
    if w == 0 || h == 0 || mime_for_bytes(bytes) != Some(mime) {
        return Err(NO_HEADER.into());
    }
    Ok((w, h))
}

/// Why the picture in `bytes` can't be sent to a model as it is.
pub fn unfit(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_BYTES {
        return Some(format!(
            "it is {} and models take at most {} per picture",
            crate::util::human_bytes(bytes.len() as u64),
            crate::util::human_bytes(MAX_BYTES as u64)
        ));
    }
    match size(bytes) {
        Some((w, h)) if w.max(h) > MAX_SIDE => Some(format!(
            "it is {w}×{h} pixels and models take at most {MAX_SIDE} on a side"
        )),
        _ => None,
    }
}

/// [`unfit`] for base64 data, decoding only the header.
pub fn unfit_base64(data: &str) -> Option<String> {
    let data = data.trim();
    let padding = data.bytes().rev().take_while(|b| *b == b'=').count();
    let len = (data.len() / 4 * 3).saturating_sub(padding);
    if len > MAX_BYTES {
        return Some(format!(
            "it is {} and models take at most {} per picture",
            crate::util::human_bytes(len as u64),
            crate::util::human_bytes(MAX_BYTES as u64)
        ));
    }
    match size_base64(data) {
        Some((w, h)) if w.max(h) > MAX_SIDE => Some(format!(
            "it is {w}×{h} pixels and models take at most {MAX_SIDE} on a side"
        )),
        _ => None,
    }
}

/// Read the dimensions without allocating or decoding the raster again.
pub(crate) fn size_base64(data: &str) -> Option<(u32, u32)> {
    let data = data.trim();
    let head = |limit| {
        base64::engine::general_purpose::STANDARD
            .decode(&data.as_bytes()[..data.len().min(limit) / 4 * 4])
            .ok()
    };
    let prefix = head(48)?;
    size(&prefix).or_else(|| {
        // JPEG headers can sit behind a large EXIF block.
        prefix
            .starts_with(&[0xff, 0xd8])
            .then(|| size(&head(128 * 1024)?))
            .flatten()
    })
}

/// Whether a picture is drawn turned by a quarter: a camera's JPEG has that
/// note at its beginning.
pub(crate) fn turned_base64(data: &str) -> bool {
    let data = data.trim();
    let head = |limit| {
        base64::engine::general_purpose::STANDARD
            .decode(&data.as_bytes()[..data.len().min(limit) / 4 * 4])
            .unwrap_or_default()
    };
    let first = head(48);
    first.starts_with(&[0xff, 0xd8])
        && first.windows(4).any(|w| w == b"Exif")
        && crate::engine::lies_down(&head(128 * 1024))
}

/// Image cost at the default detail level (Tessera does not set detail).
#[derive(Clone, Copy, Default)]
pub(crate) enum TokenRule {
    /// An uncapped 14-pixel grid is a conservative built-in fallback, not
    /// a claim about an unknown server's tokenizer or image resizing.
    #[default]
    Builtin,
    Claude(bool),
    OpenAiTiles(u64, u64),
    OpenAiPatches(u32, u32, u64),
    Gemini(u64),
}

impl TokenRule {
    pub(crate) fn for_model(provider: Option<&str>, model: &str) -> Self {
        use TokenRule::*;
        let model = model.split(':').next().unwrap_or(model);
        let family = |id: &str| {
            model == id
                || model
                    .strip_prefix(id)
                    .is_some_and(|tail| tail.starts_with('-'))
        };
        match provider {
            // https://platform.claude.com/docs/en/build-with-claude/vision
            Some("anthropic") => {
                let mut numbers = model
                    .split(['-', '.'])
                    .filter_map(|s| s.parse::<u32>().ok());
                Claude(matches!(
                    (numbers.next(), numbers.next()),
                    (Some(5..), _) | (Some(4), Some(7..))
                ))
            }
            // https://developers.openai.com/api/docs/guides/images-vision#calculating-costs
            Some("openai") => {
                if family("gpt-6-astra")
                    || family("gpt-6.3-astra")
                    || ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]
                        .into_iter()
                        .any(family)
                {
                    OpenAiPatches(65_535, 30_000, 120)
                } else if family("gpt-5.5") {
                    OpenAiPatches(6000, 10_000, 120)
                } else if family("gpt-5.4") {
                    OpenAiPatches(2048, 2500, 120)
                } else if family("gpt-5.2") || family("gpt-4.1-mini") {
                    OpenAiPatches(2048, 6144, if family("gpt-4.1-mini") { 162 } else { 120 })
                } else if let Some((_, weight)) = [
                    ("gpt-5-mini", 120),
                    ("gpt-5-nano", 150),
                    ("gpt-4.1-nano", 246),
                    ("o4-mini", 172),
                ]
                .into_iter()
                .find(|(id, _)| family(id))
                {
                    OpenAiPatches(2048, 1536, weight)
                } else if family("gpt-4o-mini") {
                    OpenAiTiles(2833, 5667)
                } else if family("gpt-4o") || family("gpt-4.1") {
                    OpenAiTiles(85, 170)
                } else if family("gpt-5.1")
                    || model == "gpt-5"
                    || model
                        .strip_prefix("gpt-5-")
                        .is_some_and(|r| r.starts_with("20"))
                {
                    OpenAiTiles(70, 140)
                } else if family("o1") || family("o3") {
                    OpenAiTiles(75, 150)
                } else {
                    Builtin
                }
            }
            // https://docs.cloud.google.com/gemini/platform/models/capabilities/image-understanding
            Some("google") if model.starts_with("gemini-3") || model.starts_with("gemini-4") => {
                Gemini(if family("gemini-3-pro-image") {
                    560
                } else {
                    1120
                })
            }
            _ => Builtin,
        }
    }

    pub(crate) fn tokens(self, w: u32, h: u32) -> u64 {
        let patches =
            |side, w: u32, h: u32| u64::from(w.div_ceil(side)) * u64::from(h.div_ceil(side));
        match self {
            Self::Builtin => patches(14, w, h),
            Self::Gemini(n) => n,
            Self::Claude(high) => {
                // The largest aspect-preserving size that fits both limits.
                // https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
                let (edge, limit) = if high { (2576, 4784) } else { (1568, 1568) };
                let (long, short) = (w.max(h), w.min(h));
                let other = |n| {
                    (f64::from(n) * f64::from(short) / f64::from(long))
                        .round_ties_even()
                        .max(1.0) as u32
                };
                let (mut lo, mut hi) = (1, long.min(edge));
                while lo < hi {
                    let mid = hi - (hi - lo) / 2;
                    if patches(28, mid, other(mid)) <= limit {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }
                patches(28, lo, other(lo))
            }
            Self::OpenAiTiles(base, tile) => {
                let scale = (2048.0 / f64::from(w.max(h)))
                    .min(768.0 / f64::from(w.min(h)))
                    .min(1.0);
                let (w, h) = (
                    (f64::from(w) * scale).floor(),
                    (f64::from(h) * scale).floor(),
                );
                base + tile * ((w / 512.0).ceil() as u64) * ((h / 512.0).ceil() as u64)
            }
            Self::OpenAiPatches(edge, limit, weight) => {
                let scale = (f64::from(edge) / f64::from(w.max(h))).min(1.0);
                let (w, h) = (
                    (f64::from(w) * scale).round().max(1.0),
                    (f64::from(h) * scale).round().max(1.0),
                );
                let count = ((w / 32.0).ceil() as u64) * ((h / 32.0).ceil() as u64);
                let n = if count <= u64::from(limit) {
                    count
                } else if limit == 30_000 {
                    // Original-detail images above this many patches are rejected, not resized.
                    count
                } else {
                    let shrink = (1024.0 * f64::from(limit) / (w * h)).sqrt();
                    let (x, y) = (w * shrink / 32.0, h * shrink / 32.0);
                    let adjust = (x.floor().max(1.0) / x)
                        .min(y.floor().max(1.0) / y)
                        .min(1.0);
                    patches(
                        32,
                        (w * shrink * adjust + 1e-8).floor().max(1.0) as u32,
                        (h * shrink * adjust + 1e-8).floor().max(1.0) as u32,
                    )
                    .min(u64::from(limit))
                };
                (n * weight).div_ceil(100)
            }
        }
    }
}

/// Width and height of a PNG, JPEG, GIF or WebP picture, from its headers.
/// A prefix of the file is enough when it holds the first header.
pub fn size(b: &[u8]) -> Option<(u32, u32)> {
    read(b).ok()
}

const NO_HEADER: &str = "it has no matching picture header";
const DISAGREE: &str = "its headers are damaged or disagree about its size";

/// The one reader of picture headers: every size Tessera acts on comes from
/// here. It hops from header to header the way a decoder finds them, reads
/// no pixel data and allocates nothing. Where two decoders could take
/// different headers for the size (bytes between JPEG segments, a second
/// frame header, a frame larger than its canvas), the picture has no size.
/// Data that ends early is not an error.
fn read(b: &[u8]) -> Result<(u32, u32), &'static str> {
    match mime_for_bytes(b) {
        Some("image/png") => png(b),
        Some("image/jpeg") => jpeg(b),
        Some("image/gif") => gif(b),
        Some("image/webp") => webp(b),
        _ => Err(NO_HEADER),
    }
}

fn take<const N: usize>(b: &[u8], i: usize) -> Option<[u8; N]> {
    b.get(i..i.checked_add(N)?)?.try_into().ok()
}
fn be16(b: &[u8], i: usize) -> Option<u32> {
    take(b, i).map(|v| u16::from_be_bytes(v).into())
}
fn be32(b: &[u8], i: usize) -> Option<u32> {
    take(b, i).map(u32::from_be_bytes)
}
fn le16(b: &[u8], i: usize) -> Option<u32> {
    take(b, i).map(|v| u16::from_le_bytes(v).into())
}
fn le24(b: &[u8], i: usize) -> Option<u32> {
    take(b, i).map(|[x, y, z]| u32::from_le_bytes([x, y, z, 0]))
}

/// A frame at `at`, `len` long, lies inside a side of `side` pixels.
fn inside(at: u32, len: u32, side: u32) -> bool {
    u64::from(at) + u64::from(len) <= u64::from(side)
}

fn png(b: &[u8]) -> Result<(u32, u32), &'static str> {
    // The header is the first chunk, 13 bytes long, at a fixed place.
    if b.get(8..16) != Some(b"\0\0\0\x0dIHDR") {
        return Err(NO_HEADER);
    }
    let (w, h) = be32(b, 16).zip(be32(b, 20)).ok_or(NO_HEADER)?;
    // Then length, name, data and checksum for every chunk.
    let mut i = 33;
    while let (Some(len), Some(name)) = (be32(b, i), take::<4>(b, i.saturating_add(4))) {
        match &name {
            b"IHDR" => return Err(DISAGREE),
            b"IEND" => break,
            // An animation frame: sequence number, size, then position.
            b"fcTL" => {
                if let (Some(fw), Some(fh), Some(x), Some(y)) = (
                    be32(b, i + 12),
                    be32(b, i + 16),
                    be32(b, i + 20),
                    be32(b, i + 24),
                ) && !(inside(x, fw, w) && inside(y, fh, h))
                {
                    return Err(DISAGREE);
                }
            }
            _ => {}
        }
        i = i.saturating_add(12).saturating_add(len as usize);
    }
    Ok((w, h))
}

fn jpeg(b: &[u8]) -> Result<(u32, u32), &'static str> {
    let mut found = None;
    let mut i = 2;
    // Up to the first scan every segment must start where the one before
    // ended. A reader that skips stray bytes and one that takes them for a
    // segment would find different frame headers.
    while let Some([ff, marker]) = take(b, i) {
        if ff != 0xff {
            return Err(DISAGREE);
        }
        // Fill bytes may come before a marker.
        if marker == 0xff {
            i += 1;
            continue;
        }
        // Start of frame: not the tables C4 and CC, not the reserved C8.
        let frame = matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc);
        match marker {
            // The first scan, or the end of the picture.
            0xda | 0xd9 => break,
            // Tables, the restart interval, application data and comments.
            0xc4 | 0xcc | 0xdb | 0xdd | 0xe0..=0xef | 0xfe => {}
            _ if frame => {}
            // Markers without a length, reserved or hierarchical ones:
            // decoders do not agree on what follows them.
            _ => return Err(DISAGREE),
        }
        let Some(len) = be16(b, i + 2) else { break };
        if len < 2 {
            return Err(DISAGREE);
        }
        if frame {
            // Length, precision, height, width, components (3 bytes each).
            let (Some(h), Some(w), Some([n])) = (be16(b, i + 5), be16(b, i + 7), take(b, i + 9))
            else {
                break;
            };
            if found.is_some() || len != 8 + 3 * u32::from(n) {
                return Err(DISAGREE);
            }
            found = Some((w, h));
        }
        i += 2 + len as usize;
    }
    found.ok_or(NO_HEADER)
}

fn gif(b: &[u8]) -> Result<(u32, u32), &'static str> {
    let (w, h) = le16(b, 6).zip(le16(b, 8)).ok_or(NO_HEADER)?;
    // A colour table, when the flags say one follows.
    let table = |flags: u8| {
        if flags & 0x80 != 0 {
            3usize << ((flags & 7) + 1)
        } else {
            0
        }
    };
    // Data comes in blocks of up to 255 bytes; an empty one ends them.
    let skip_blocks = |mut i: usize| {
        while let Some(&n) = b.get(i) {
            i += 1 + usize::from(n);
            if n == 0 {
                break;
            }
        }
        i
    };
    let Some(&flags) = b.get(10) else {
        return Ok((w, h));
    };
    let mut i = 13 + table(flags);
    while let Some(&block) = b.get(i) {
        match block {
            0x3b => break,
            // An extension: its label, then data blocks.
            0x21 => {
                // A decoder expecting a fixed header must reach the same
                // next block as a reader following the length byte.
                let size = match b.get(i + 1) {
                    Some(0xf9) => Some(4),
                    Some(0xff) => Some(11),
                    Some(0x01) => Some(12),
                    _ => None,
                };
                if let (Some(expected), Some(actual)) = (size, b.get(i + 2))
                    && *actual != expected
                {
                    return Err(DISAGREE);
                }
                i = skip_blocks(i + 2);
            }
            // A frame: position, size, flags, then its compressed data.
            // Some decoders grow the picture to a frame that sticks out.
            0x2c => {
                let (Some(x), Some(y), Some(fw), Some(fh), Some(&flags)) = (
                    le16(b, i + 1),
                    le16(b, i + 3),
                    le16(b, i + 5),
                    le16(b, i + 7),
                    b.get(i + 9),
                ) else {
                    break;
                };
                if !(inside(x, fw, w) && inside(y, fh, h)) {
                    return Err(DISAGREE);
                }
                i = skip_blocks(i + 11 + table(flags));
            }
            _ => return Err(DISAGREE),
        }
    }
    Ok((w, h))
}

/// RIFF chunks in `b` from `i` on: each name and the data present for it.
fn chunks(b: &[u8], mut i: usize) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        let name = take(b, i)?;
        let len = u32::from_le_bytes(take(b, i.checked_add(4)?)?) as usize;
        let data = &b[i + 8..b.len().min((i + 8).saturating_add(len))];
        // Chunks are padded to an even length.
        i = (i + 8).saturating_add(len).saturating_add(len & 1);
        Some((name, data))
    })
}

/// The size a lossy or lossless WebP image states in its own first bytes.
fn webp_image(name: &[u8; 4], data: &[u8]) -> Option<(u32, u32)> {
    match name {
        // A key frame: its tag, a start code, then 14 bits for each side.
        b"VP8 " => {
            let [tag, _, _, c0, c1, c2] = take(data, 0)?;
            (tag & 1 == 0 && [c0, c1, c2] == [0x9d, 0x01, 0x2a])
                .then_some((le16(data, 6)? & 0x3fff, le16(data, 8)? & 0x3fff))
        }
        b"VP8L" => {
            let [sign, a, b, c, d] = take(data, 0)?.map(u32::from);
            (sign == 0x2f).then_some((
                1 + (a | (b & 0x3f) << 8),
                1 + (b >> 6 | c << 2 | (d & 0xf) << 10),
            ))
        }
        _ => None,
    }
}

fn webp(b: &[u8]) -> Result<(u32, u32), &'static str> {
    let mut all = chunks(b, 12);
    let (first, data) = all.next().ok_or(NO_HEADER)?;
    if &first != b"VP8X" {
        // One image and nothing else.
        return webp_image(&first, data).ok_or(NO_HEADER);
    }
    // A container: flags, then the canvas, each side less one in 24 bits.
    let (w, h) = le24(data, 4).zip(le24(data, 7)).ok_or(NO_HEADER)?;
    let (w, h) = (w + 1, h + 1);
    // Every image in it says its own size again. A decoder that goes by
    // that one must not find another size than the canvas promised.
    for (name, data) in all {
        match &name {
            b"VP8X" => return Err(DISAGREE),
            b"VP8 " | b"VP8L" => {
                if webp_image(&name, data).is_some_and(|size| size != (w, h)) {
                    return Err(DISAGREE);
                }
            }
            // An animation frame: position in steps of two, size less one,
            // duration and flags, then its own image chunks.
            b"ANMF" => {
                let (Some(x), Some(y), Some(fw), Some(fh)) =
                    (le24(data, 0), le24(data, 3), le24(data, 6), le24(data, 9))
                else {
                    break;
                };
                let frame = (fw + 1, fh + 1);
                if !(inside(2 * x, frame.0, w) && inside(2 * y, frame.1, h))
                    || chunks(data, 16)
                        .any(|(name, data)| webp_image(&name, data).is_some_and(|s| s != frame))
                {
                    return Err(DISAGREE);
                }
            }
            _ => {}
        }
    }
    Ok((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 6, 0, 0, 0]);
        b
    }

    fn jpeg(w: u16, h: u16) -> Vec<u8> {
        // SOI, an APP0 segment, then SOF0.
        let mut b = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, b'J', b'F', b'I', b'F'];
        b.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&[3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
        b
    }

    /// A JPEG frame header (three components) and the header of a scan.
    fn frame(w: u16, h: u16) -> Vec<u8> {
        let mut b = vec![0xff, 0xc0, 0x00, 0x11, 0x08];
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&[3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
        b
    }
    const SCAN: [u8; 14] = [
        0xff, 0xda, 0x00, 0x0c, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 0x3f, 0,
    ];

    /// A GIF with one colour table and these frames (x, y, width, height).
    fn gif(screen: (u16, u16), frames: &[(u16, u16, u16, u16)]) -> Vec<u8> {
        let mut b = b"GIF89a".to_vec();
        b.extend_from_slice(&screen.0.to_le_bytes());
        b.extend_from_slice(&screen.1.to_le_bytes());
        b.extend_from_slice(&[0x80, 0, 0, 0, 0, 0, 255, 255, 255]);
        for (x, y, w, h) in frames {
            // A graphic control extension, then the frame and its data.
            b.extend_from_slice(&[0x21, 0xf9, 4, 0, 0, 0, 0, 0, 0x2c]);
            for n in [x, y, w, h] {
                b.extend_from_slice(&n.to_le_bytes());
            }
            b.extend_from_slice(&[0, 2, 2, 0x44, 0x01, 0]);
        }
        b.push(0x3b);
        b
    }

    fn chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut b = name.to_vec();
        b.extend_from_slice(&(data.len() as u32).to_le_bytes());
        b.extend_from_slice(data);
        b.resize(b.len() + data.len() % 2, 0);
        b
    }
    fn webp(chunks: &[Vec<u8>]) -> Vec<u8> {
        let body = chunks.concat();
        let mut b = b"RIFF".to_vec();
        b.extend_from_slice(&(body.len() as u32 + 4).to_le_bytes());
        b.extend_from_slice(b"WEBP");
        b.extend_from_slice(&body);
        b
    }
    /// A lossy WebP image chunk: a key frame's tag, start code and size.
    fn vp8(w: u16, h: u16) -> Vec<u8> {
        let mut data = vec![0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a];
        data.extend_from_slice(&w.to_le_bytes());
        data.extend_from_slice(&h.to_le_bytes());
        data.extend_from_slice(&[0; 6]);
        chunk(b"VP8 ", &data)
    }
    fn le24(n: u32) -> [u8; 3] {
        let [a, b, c, _] = n.to_le_bytes();
        [a, b, c]
    }
    fn vp8x(w: u32, h: u32) -> Vec<u8> {
        let mut data = vec![0x02, 0, 0, 0];
        data.extend_from_slice(&le24(w - 1));
        data.extend_from_slice(&le24(h - 1));
        chunk(b"VP8X", &data)
    }
    /// An animation frame at (x, y) holding one image chunk.
    fn anmf(x: u32, y: u32, w: u32, h: u32, image: &[u8]) -> Vec<u8> {
        let mut data = Vec::new();
        for n in [x / 2, y / 2, w - 1, h - 1, 40] {
            data.extend_from_slice(&le24(n));
        }
        data.push(0);
        data.extend_from_slice(image);
        chunk(b"ANMF", &data)
    }

    /// A PNG chunk after the header (the checksum is not read).
    fn png_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut b = (data.len() as u32).to_be_bytes().to_vec();
        b.extend_from_slice(name);
        b.extend_from_slice(data);
        b.extend_from_slice(&[0; 4]);
        b
    }
    /// An animated PNG's frame header: number, size, position, timing.
    fn fctl(w: u32, h: u32, x: u32, y: u32) -> Vec<u8> {
        let mut data = Vec::new();
        for n in [0, w, h, x, y] {
            data.extend_from_slice(&n.to_be_bytes());
        }
        data.extend_from_slice(&[0; 6]);
        png_chunk(b"fcTL", &data)
    }

    fn refused(bytes: &[u8], mime: &str) {
        assert_eq!(size(bytes), None, "{mime}");
        assert_eq!(size_for_mime(bytes, mime), Err(DISAGREE.into()), "{mime}");
    }

    /// The security review's file: `FF 00` read as a segment 256 bytes long
    /// hides a frame header of 65535 x 65535 that a decoder would use, and
    /// the small one after it was what Tessera measured.
    #[test]
    fn a_jpeg_whose_real_frame_header_hides_behind_stray_bytes_has_no_size() {
        let mut crafted = vec![0xff, 0xd8, 0xff, 0x00, 0x01, 0x00];
        crafted.extend_from_slice(&frame(65535, 65535));
        crafted.extend_from_slice(&SCAN);
        crafted.resize(260, 0);
        crafted.extend_from_slice(&frame(8, 8));
        crafted.extend_from_slice(&SCAN);
        refused(&crafted, "image/jpeg");
        // Any other bytes between two segments are refused the same way.
        let mut stray = jpeg(8, 8);
        stray.splice(10..10, [0x00, 0x00]);
        refused(&stray, "image/jpeg");
    }

    #[test]
    fn a_jpeg_with_two_frame_headers_has_no_size() {
        for (first, second) in [(8, 65535), (65535, 8), (8, 8)] {
            let mut two = jpeg(first, first);
            two.extend_from_slice(&frame(second, second));
            two.extend_from_slice(&SCAN);
            refused(&two, "image/jpeg");
        }
    }

    #[test]
    fn jpeg_segments_are_read_the_way_every_decoder_reads_them() {
        let with = |before: &[u8]| {
            let mut b = vec![0xff, 0xd8];
            b.extend_from_slice(before);
            b.extend_from_slice(&frame(640, 480));
            b.extend_from_slice(&SCAN);
            b
        };
        // Tables, application data, a comment and fill bytes are fine.
        for fine in [
            &[][..],
            &[0xff, 0xdb, 0, 3, 0],
            &[0xff, 0xc4, 0, 3, 0],
            &[0xff, 0xdd, 0, 4, 0, 0],
            &[0xff, 0xe1, 0, 4, 0xff, 0xc0],
            &[0xff, 0xfe, 0, 2],
            &[0xff, 0xff, 0xff, 0xfe, 0, 2],
        ] {
            let bytes = with(fine);
            assert_eq!(size_for_mime(&bytes, "image/jpeg"), Ok((640, 480)));
        }
        // A marker without a length (restart, start, a zero), a reserved or
        // hierarchical one, or a length that cannot be: no size.
        for odd in [
            &[0xff, 0xd0, 0, 4, 0, 0][..],
            &[0xff, 0xd8],
            &[0xff, 0x01],
            &[0xff, 0x02, 0, 2],
            &[0xff, 0xc8, 0, 2],
            &[0xff, 0xde, 0, 2],
            &[0xff, 0xf7, 0, 2],
            &[0xff, 0xe0, 0, 1],
        ] {
            refused(&with(odd), "image/jpeg");
        }
        // A frame header whose length does not match its components.
        let mut long = with(&[]);
        long[5] = 0x14;
        refused(&long, "image/jpeg");
        // A scan or the end before any frame header: nothing to measure.
        for early in [&SCAN[..], &[0xff, 0xd9]] {
            let bytes = with(early);
            assert_eq!(size(&bytes), None);
            assert_eq!(size_for_mime(&bytes, "image/jpeg"), Err(NO_HEADER.into()));
        }
    }

    /// A small canvas around an image that says 16383 x 16383 in its own
    /// header, which a decoder allocates by.
    #[test]
    fn a_webp_container_and_the_images_in_it_must_agree() {
        let fine = webp(&[vp8x(16, 16), chunk(b"ICCP", &[0; 3]), vp8(16, 16)]);
        assert_eq!(size_for_mime(&fine, "image/webp"), Ok((16, 16)));
        refused(&webp(&[vp8x(16, 16), vp8(16383, 16383)]), "image/webp");
        refused(
            &webp(&[vp8x(16, 16), vp8(16, 16), vp8x(9, 9)]),
            "image/webp",
        );
        // A lossless image in the container, the same rule.
        let lossless = |w: u32, h: u32| {
            let bits = (w - 1) | (h - 1) << 14;
            let mut data = vec![0x2f];
            data.extend_from_slice(&bits.to_le_bytes());
            chunk(b"VP8L", &data)
        };
        assert_eq!(size(&webp(&[lossless(300, 200)])), Some((300, 200)));
        assert_eq!(
            size(&webp(&[vp8x(300, 200), lossless(300, 200)])),
            Some((300, 200))
        );
        refused(&webp(&[vp8x(300, 200), lossless(300, 201)]), "image/webp");
        // Animation frames lie inside the canvas and hold what they say.
        let moving = |frames: &[Vec<u8>]| {
            let mut all = vec![vp8x(64, 32), chunk(b"ANIM", &[0; 6])];
            all.extend_from_slice(frames);
            webp(&all)
        };
        let fine = moving(&[
            anmf(0, 0, 64, 32, &vp8(64, 32)),
            anmf(32, 16, 32, 16, &vp8(32, 16)),
        ]);
        assert_eq!(size_for_mime(&fine, "image/webp"), Ok((64, 32)));
        refused(&moving(&[anmf(34, 0, 32, 16, &vp8(32, 16))]), "image/webp");
        refused(&moving(&[anmf(0, 18, 32, 16, &vp8(32, 16))]), "image/webp");
        refused(
            &moving(&[anmf(0, 0, 32, 16, &vp8(16383, 16383))]),
            "image/webp",
        );
        // A plain lossy image must be a key frame with its start code.
        let mut plain = webp(&[vp8(640, 480)]);
        assert_eq!(size_for_mime(&plain, "image/webp"), Ok((640, 480)));
        plain[23] = 0;
        assert_eq!(size(&plain), None);
    }

    #[test]
    fn gif_extensions_with_fixed_headers_must_use_their_declared_size() {
        for (label, size) in [(0xf9, 4), (0xff, 11), (0x01, 12)] {
            for n in [0, size - 1, size, size + 1] {
                let mut bytes = gif((8, 8), &[]);
                bytes.pop();
                bytes.extend([0x21, label, n]);
                bytes.extend(vec![0; n as usize]);
                bytes.extend([0, 0x3b]);
                assert_eq!(
                    size_for_mime(&bytes, "image/gif").is_ok(),
                    n == size,
                    "{label} {n}"
                );
            }
        }
    }

    #[test]
    fn a_gif_frame_must_fit_its_screen() {
        let fine = gif((64, 32), &[(0, 0, 64, 32), (32, 16, 32, 16)]);
        assert_eq!(size_for_mime(&fine, "image/gif"), Ok((64, 32)));
        // Some decoders grow the picture to a frame that sticks out.
        refused(&gif((8, 8), &[(0, 0, 65535, 65535)]), "image/gif");
        refused(
            &gif((64, 32), &[(0, 0, 64, 32), (1, 0, 64, 32)]),
            "image/gif",
        );
        refused(&gif((64, 32), &[(0, 17, 64, 16)]), "image/gif");
        // Anything but a frame, an extension or the end between frames.
        let mut odd = gif((64, 32), &[(0, 0, 64, 32)]);
        let end = odd.len() - 1;
        odd.insert(end, 0x7f);
        refused(&odd, "image/gif");
    }

    #[test]
    fn a_png_has_one_header_and_its_frames_fit() {
        let with = |chunks: &[Vec<u8>]| {
            let mut b = png(64, 32);
            b.extend_from_slice(&[0; 4]);
            b.extend_from_slice(&chunks.concat());
            b
        };
        let data = png_chunk(b"IDAT", &[0; 9]);
        let fine = with(&[
            fctl(64, 32, 0, 0),
            data.clone(),
            fctl(32, 16, 32, 16),
            png_chunk(b"IEND", &[]),
        ]);
        assert_eq!(size_for_mime(&fine, "image/png"), Ok((64, 32)));
        refused(
            &with(&[data.clone(), png(9000, 9000)[8..].to_vec()]),
            "image/png",
        );
        refused(&with(&[fctl(64, 33, 0, 0)]), "image/png");
        refused(&with(&[data, fctl(64, 32, 1, 0)]), "image/png");
        refused(&with(&[fctl(u32::MAX, 1, 1, 0)]), "image/png");
        // What follows the end of the picture is not read.
        let after = with(&[png_chunk(b"IEND", &[]), fctl(999, 999, 0, 0)]);
        assert_eq!(size(&after), Some((64, 32)));
        // A header chunk of another length is not a header.
        let mut short = png(64, 32);
        short[11] = 12;
        assert_eq!(size(&short), None);
    }

    /// Nothing is decoded, so a picture whose data is cut short is stored
    /// when its headers are sound (RF3 refused these by decoding them). A
    /// provider that refuses one marks it; it is not sent again.
    #[test]
    fn a_picture_cut_short_is_stored_when_its_headers_are_sound() {
        let mut real = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut real, 1, 1);
            encoder.set_color(png::ColorType::Rgb);
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&[0, 128, 0])
                .unwrap();
        }
        assert_eq!(size_for_mime(&real, "image/png"), Ok((1, 1)));
        real.truncate(42);
        assert_eq!(size_for_mime(&real, "image/png"), Ok((1, 1)));
        let mut cut = jpeg(12, 12);
        assert_eq!(size_for_mime(&cut, "image/jpeg"), Ok((12, 12)));
        cut.extend_from_slice(&SCAN);
        cut.extend_from_slice(b"the scan ends here");
        assert_eq!(size_for_mime(&cut, "image/jpeg"), Ok((12, 12)));
        for (whole, mime) in [
            (gif((4, 4), &[(0, 0, 4, 4), (0, 0, 4, 4)]), "image/gif"),
            (webp(&[vp8x(4, 4), vp8(4, 4)]), "image/webp"),
            (webp(&[vp8(4, 4)]), "image/webp"),
        ] {
            // Wherever it ends after its first header, the size is the same.
            for len in 30..=whole.len() {
                assert_eq!(size_for_mime(&whole[..len], mime), Ok((4, 4)), "{len}");
            }
        }
        // Without a whole first header there is nothing to go by.
        for (start, mime) in [
            (&png(1, 1)[..20], "image/png"),
            (&jpeg(1, 1)[..17], "image/jpeg"),
            (&gif((1, 1), &[])[..9], "image/gif"),
            (&webp(&[vp8(1, 1)])[..29], "image/webp"),
        ] {
            assert_eq!(size_for_mime(start, mime), Err(NO_HEADER.into()));
        }
    }

    #[test]
    fn an_empty_or_oversized_picture_is_refused_by_its_header() {
        for (w, h) in [(0, 10), (10, 0), (0, 0)] {
            for (bytes, mime) in [
                (png(w, h), "image/png"),
                (jpeg(w as u16, h as u16), "image/jpeg"),
                (gif((w as u16, h as u16), &[]), "image/gif"),
                (webp(&[vp8(w as u16, h as u16)]), "image/webp"),
            ] {
                assert_eq!(size_for_mime(&bytes, mime), Err(NO_HEADER.into()));
            }
        }
        for (w, h) in [(8001, 8000), (8000, 8001), (16383, 16383)] {
            for (bytes, mime) in [
                (png(w, h), "image/png"),
                (jpeg(w as u16, h as u16), "image/jpeg"),
                (gif((w as u16, h as u16), &[]), "image/gif"),
                (webp(&[vp8(w as u16, h as u16)]), "image/webp"),
                (webp(&[vp8x(w, h)]), "image/webp"),
            ] {
                let why = size_for_mime(&bytes, mime).unwrap_err();
                assert!(why.contains("at most 8000 on a side"), "{mime}: {why}");
            }
        }
        // The largest allowed size is fine in every format.
        for (bytes, mime) in [
            (png(8000, 8000), "image/png"),
            (jpeg(8000, 8000), "image/jpeg"),
            (gif((8000, 8000), &[(0, 0, 8000, 8000)]), "image/gif"),
            (webp(&[vp8x(8000, 8000), vp8(8000, 8000)]), "image/webp"),
        ] {
            assert_eq!(size_for_mime(&bytes, mime), Ok((8000, 8000)));
        }
        // The headers say what it is, not the name it came with.
        assert_eq!(
            size_for_mime(&png(4, 4), "image/jpeg"),
            Err(NO_HEADER.into())
        );
    }

    #[test]
    fn sizes_come_from_the_header() {
        assert_eq!(size(&png(1920, 1080)), Some((1920, 1080)));
        assert_eq!(size(&jpeg(4032, 3024)), Some((4032, 3024)));
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[0x40, 0x01, 0xf0, 0x00]);
        assert_eq!(size(&gif), Some((320, 240)));
        let mut webp = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();
        webp.extend_from_slice(&[0x7f, 0x07, 0x00, 0x37, 0x04, 0x00]);
        assert_eq!(size(&webp), Some((1920, 1080)));
        assert_eq!(size(b"not a picture"), None);
    }

    #[test]
    fn token_estimates_use_documented_examples_and_a_labelled_fallback() {
        let tokens = |provider, model, w, h| TokenRule::for_model(provider, model).tokens(w, h);
        assert_eq!(
            tokens(Some("anthropic"), "claude-sonnet-4-6", 1920, 1080),
            1560
        );
        assert_eq!(
            tokens(Some("anthropic"), "claude-opus-4-7", 3840, 2160),
            4784
        );
        assert_eq!(tokens(Some("openai"), "gpt-4o-2024-08-06", 1024, 1024), 765);
        assert_eq!(tokens(Some("openai"), "gpt-4o-mini", 1024, 1024), 25501);
        assert_eq!(tokens(Some("openai"), "gpt-5.4", 2048, 2048), 3000);
        assert_eq!(tokens(Some("openai"), "gpt-5.5", 2048, 2048), 4916);
        assert_eq!(tokens(Some("google"), "gemini-3.5-flash", 4000, 3000), 1120);
        assert_eq!(tokens(None, "gpt-4o", 1080, 2400), 13416);
    }

    #[test]
    fn too_big_or_too_wide_pictures_are_named() {
        assert!(unfit(&png(1920, 1080)).is_none());
        assert!(unfit(&png(9000, 400)).unwrap().contains("9000×400 pixels"));
        let big = vec![0u8; MAX_BYTES + 1];
        assert!(unfit(&big).unwrap().contains("at most"));
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        assert!(unfit_base64(&b64(&jpeg(1600, 1200))).is_none());
        assert!(
            unfit_base64(&b64(&jpeg(12000, 800)))
                .unwrap()
                .contains("12000×800")
        );
        assert!(unfit_base64(&b64(&big)).is_some());
    }
}
