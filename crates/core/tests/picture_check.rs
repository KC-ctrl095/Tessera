//! What checking a picture costs in memory. The check reads headers only;
//! this program of its own counts every allocation its thread makes, so a
//! decoder that comes back (a crafted JPEG once asked one for 4 GiB per
//! colour component) fails here and not on somebody's small server.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

use tessera_core::tools::images::{MAX_BYTES, size_for_mime};

/// While a measurement runs, one request above this is refused, so a
/// regression ends this program instead of taking the computer's memory.
const REFUSE_ABOVE: usize = 256 << 20;
/// What a check may hold at its peak: room for the sentence of a refusal.
const SMALL: usize = 4096;

thread_local! {
    static MEASURING: Cell<bool> = const { Cell::new(false) };
    static HELD: Cell<isize> = const { Cell::new(0) };
    static PEAK: Cell<isize> = const { Cell::new(0) };
}

struct Counting;

fn count(change: isize) {
    let _ = HELD.try_with(|held| {
        held.set(held.get() + change);
        let _ = PEAK.try_with(|peak| peak.set(peak.get().max(held.get())));
    });
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() > REFUSE_ABOVE && MEASURING.try_with(Cell::get).unwrap_or(false) {
            return std::ptr::null_mut();
        }
        count(layout.size() as isize);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(-(layout.size() as isize));
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// The most memory `check` held at once, beyond what was held before it.
fn peak<T>(check: impl FnOnce() -> T) -> (T, usize) {
    HELD.set(0);
    PEAK.set(0);
    MEASURING.set(true);
    let out = check();
    MEASURING.set(false);
    (out, PEAK.get().max(0) as usize)
}

fn be(n: u32) -> [u8; 4] {
    n.to_be_bytes()
}
fn le24(n: u32) -> [u8; 3] {
    let [a, b, c, _] = n.to_le_bytes();
    [a, b, c]
}

/// A PNG of this size whose data fills `len` bytes, as an animation whose
/// frames each cover the whole picture.
fn png(side: u32, len: usize) -> Vec<u8> {
    let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    b.extend_from_slice(&[be(side), be(side)].concat());
    b.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    while b.len() + 70_000 < len {
        b.extend_from_slice(&[be(26), *b"fcTL", be(0), be(side), be(side)].concat());
        b.extend_from_slice(&[0; 18]);
        b.extend_from_slice(&[be(65_536), *b"IDAT"].concat());
        b.resize(b.len() + 65_536 + 4, 0x5a);
    }
    b.extend_from_slice(&[be(0), *b"IEND", be(0)].concat());
    b
}

/// A JPEG frame header for three components, and the header of a scan.
fn frame(side: u16) -> Vec<u8> {
    let [hi, lo] = side.to_be_bytes();
    vec![
        0xff, 0xc0, 0, 17, 8, hi, lo, hi, lo, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    ]
}
const SCAN: [u8; 14] = [0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];

/// A JPEG of this size: half of `len` in application segments before the
/// frame header (a large profile, a preview), the rest as scan data.
fn jpeg(side: u16, len: usize) -> Vec<u8> {
    let mut b = vec![0xff, 0xd8];
    while b.len() + 70_000 < len / 2 {
        b.extend_from_slice(&[0xff, 0xe2, 0xff, 0xff]);
        b.resize(b.len() + 65_533, 0xc0);
    }
    b.extend_from_slice(&frame(side));
    b.extend_from_slice(&SCAN);
    b.resize(len.max(b.len() + 2) - 2, 0x5a);
    b.extend_from_slice(&[0xff, 0xd9]);
    b
}

/// A GIF of this size whose frames, each the whole screen, fill `len` bytes.
fn gif(side: u16, len: usize) -> Vec<u8> {
    let side = side.to_le_bytes();
    let mut b = b"GIF89a".to_vec();
    b.extend_from_slice(&[side[0], side[1], side[0], side[1], 0, 0, 0]);
    while b.len() + 70_000 < len {
        b.extend_from_slice(&[0x21, 0xf9, 4, 0, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0]);
        b.extend_from_slice(&[side[0], side[1], side[0], side[1], 0, 8]);
        for _ in 0..256 {
            b.push(255);
            b.resize(b.len() + 255, 0x5a);
        }
        b.push(0);
    }
    b.push(0x3b);
    b
}

/// An animated WebP of this size whose frames, each the whole canvas with a
/// lossy image saying so, fill `len` bytes.
fn webp(side: u32, len: usize) -> Vec<u8> {
    let chunk = |name: &[u8; 4], data: &[u8]| {
        let mut b = name.to_vec();
        b.extend_from_slice(&(data.len() as u32).to_le_bytes());
        b.extend_from_slice(data);
        b.resize(b.len() + data.len() % 2, 0);
        b
    };
    let mut image = vec![0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a];
    image.extend_from_slice(&[(side as u16).to_le_bytes(), (side as u16).to_le_bytes()].concat());
    image.resize(65_536, 0x5a);
    let mut anmf = [le24(0), le24(0), le24(side - 1), le24(side - 1), le24(40)].concat();
    anmf.push(0);
    anmf.extend_from_slice(&chunk(b"VP8 ", &image));
    let mut canvas = vec![0x02, 0, 0, 0];
    canvas.extend_from_slice(&[le24(side - 1), le24(side - 1)].concat());
    let mut body = b"WEBP".to_vec();
    body.extend_from_slice(&chunk(b"VP8X", &canvas));
    body.extend_from_slice(&chunk(b"ANIM", &[0; 6]));
    while body.len() + 70_000 < len {
        body.extend_from_slice(&chunk(b"ANMF", &anmf));
    }
    let mut b = b"RIFF".to_vec();
    b.extend_from_slice(&(body.len() as u32).to_le_bytes());
    b.extend_from_slice(&body);
    b
}

/// Makes a picture of this side length whose file is about this long.
type Make = fn(u32, usize) -> Vec<u8>;

const KINDS: [(&str, Make); 4] = [
    ("image/png", png),
    ("image/jpeg", |side, len| jpeg(side as u16, len)),
    ("image/gif", |side, len| gif(side as u16, len)),
    ("image/webp", webp),
];

#[test]
fn checking_the_largest_allowed_pictures_takes_no_memory_to_speak_of() {
    for (mime, make) in KINDS {
        let small = make(16, 0);
        let large = make(8000, MAX_BYTES);
        assert!(
            large.len() > MAX_BYTES - 80_000 && large.len() <= MAX_BYTES,
            "{mime}: {}",
            large.len()
        );
        let (size, least) = peak(|| size_for_mime(&small, mime));
        assert_eq!(size, Ok((16, 16)), "{mime}");
        let (size, most) = peak(|| size_for_mime(&large, mime));
        assert_eq!(size, Ok((8000, 8000)), "{mime}");
        println!(
            "{mime}: {} bytes at 8000 x 8000, peak {most} bytes held; 16 x 16, peak {least}",
            large.len()
        );
        // Constant: the largest picture costs what the smallest does.
        assert_eq!(most, least, "{mime}");
        assert!(most <= SMALL, "{mime}: {most} bytes");
    }
}

#[test]
fn a_refused_picture_costs_no_more_than_its_refusal() {
    // The security review's JPEG: `FF 00` taken for a segment of 256 bytes
    // hides a frame header of 65535 x 65535; a small one follows it.
    let mut crafted = vec![0xff, 0xd8, 0xff, 0x00, 0x01, 0x00];
    crafted.extend_from_slice(&frame(65535));
    crafted.extend_from_slice(&SCAN);
    crafted.resize(260, 0);
    crafted.extend_from_slice(&frame(8));
    crafted.extend_from_slice(&SCAN);
    crafted.extend_from_slice(&[0x5a; 64]);
    // Two frame headers, the large one second.
    let mut two = vec![0xff, 0xd8];
    two.extend_from_slice(&frame(8));
    two.extend_from_slice(&frame(65535));
    two.extend_from_slice(&SCAN);
    // A WebP canvas of 16 x 16 around an image that says 16383 x 16383.
    let mut inner = webp(16, 0);
    inner.extend_from_slice(b"VP8 \x0a\0\0\0\x30\x01\0\x9d\x01\x2a\xff\x3f\xff\x3f");
    // A GIF frame of 65535 x 65535 on a screen of 8 x 8.
    let mut wide = b"GIF89a\x08\0\x08\0\0\0\0\x2c\0\0\0\0".to_vec();
    wide.extend_from_slice(&[0xff, 0xff, 0xff, 0xff, 0, 2, 2, 0x44, 0x01, 0, 0x3b]);
    // Larger than a model takes, and empty.
    let over = png(8001, 0);
    let empty = png(0, 0);
    for (name, bytes, mime, why) in [
        ("hidden frame header", &crafted, "image/jpeg", "disagree"),
        ("two frame headers", &two, "image/jpeg", "disagree"),
        ("image larger than canvas", &inner, "image/webp", "disagree"),
        ("frame larger than screen", &wide, "image/gif", "disagree"),
        ("over the limit", &over, "image/png", "at most 8000"),
        ("empty", &empty, "image/png", "no matching picture header"),
    ] {
        let (answer, most) = peak(|| size_for_mime(bytes, mime));
        let refusal = answer.expect_err(name);
        assert!(refusal.contains(why), "{name}: {refusal}");
        println!("{name}: refused, peak {most} bytes held");
        assert!(most <= SMALL, "{name}: {most} bytes");
    }
}

/// Cut anywhere after its first header (in the JPEG here that one comes
/// after half the file), a picture is still measured the same, from memory
/// that does not grow with it.
#[test]
fn a_picture_cut_short_costs_the_same() {
    for (mime, make) in KINDS {
        let whole = make(8000, 400_000);
        let half = whole.len() / 2;
        for len in [half + 40, half + 70_001, whole.len() - 1] {
            let (size, most) = peak(|| size_for_mime(&whole[..len], mime));
            assert_eq!(size, Ok((8000, 8000)), "{mime} cut at {len}");
            assert!(most <= SMALL, "{mime} cut at {len}: {most} bytes");
        }
    }
}
