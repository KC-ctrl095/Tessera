//! What a video or a recording says about itself at its beginning (or, for many
//! phone videos, at its end): its size as it is shown, how long it runs, what its
//! sound is. The chat keeps its place and says the length before it has loaded.
//!
//! MP4, MOV and M4A (boxes) and WebM and Matroska (EBML elements). The file may
//! come from a model or a web page: only headers and a few numbers are read, a
//! fixed number of them, and whatever makes no sense counts as not said.

use std::io::{Read, Seek, SeekFrom};

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct Head {
    pub size: Option<(u32, u32)>,
    pub duration_ms: Option<u64>,
    /// `aac`, `opus`, `mp3`, another codec's short name, or `none` for a video without sound.
    pub sound: Option<String>,
    /// More than 8 bits a colour (HDR), or stored as RGB.
    pub deep_color: bool,
}

/// Boxes or elements looked at in one file, at most.
const MOST: u32 = 4096;
/// Longer than this isn't a video's length.
const LONGEST_MS: f64 = 30.0 * 24.0 * 3_600_000.0;

struct Source<R> {
    file: R,
    len: u64,
    left: u32,
}

impl<R: Read + Seek> Source<R> {
    fn bytes<const N: usize>(&mut self, at: u64) -> Option<[u8; N]> {
        if at.checked_add(N as u64)? > self.len {
            return None;
        }
        let mut b = [0; N];
        self.file.seek(SeekFrom::Start(at)).ok()?;
        self.file.read_exact(&mut b).ok()?;
        Some(b)
    }
    fn u32(&mut self, at: u64) -> Option<u32> {
        self.bytes(at).map(u32::from_be_bytes)
    }
    fn u64(&mut self, at: u64) -> Option<u64> {
        self.bytes(at).map(u64::from_be_bytes)
    }
    /// One more header is read; none once the file had its share.
    fn step(&mut self) -> Option<()> {
        self.left = self.left.checked_sub(1)?;
        Some(())
    }
    /// All is said: a long film in thousands of parts isn't read on.
    fn enough(&mut self) {
        self.left = 0;
    }
}

/// What the file in `file`, `len` bytes long, says.
pub(super) fn read<R: Read + Seek>(file: R, len: u64) -> Head {
    let mut s = Source {
        file,
        len,
        left: MOST,
    };
    let mut head = Head::default();
    let Some(start) = s.bytes::<8>(0) else {
        return head;
    };
    let mut tracks = Tracks::default();
    if start[..4] == [0x1a, 0x45, 0xdf, 0xa3] {
        webm(&mut s, len, &mut tracks);
    } else if matches!(
        &start[4..],
        b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip"
    ) {
        mp4(&mut s, len, &mut tracks);
    }
    head.size = tracks
        .size
        .filter(|(w, h)| (1..=32_768).contains(w) && (1..=32_768).contains(h));
    head.duration_ms = tracks
        .length()
        .filter(|ms| *ms >= 1.0 && *ms <= LONGEST_MS)
        .map(|ms| ms.round() as u64);
    head.deep_color = tracks.deep;
    head.sound = match tracks.sound {
        None if tracks.video => Some("none".into()),
        other => other,
    };
    head
}

/// What both kinds of file say, as it is found.
#[derive(Default)]
struct Tracks {
    video: bool,
    size: Option<(u32, u32)>,
    sound: Option<String>,
    deep: bool,
    /// How long, in units, of which `scale` make a second.
    units: f64,
    scale: f64,
    // The track being read.
    kind: [u8; 4],
    shown: Option<(u32, u32)>,
    codec: Option<String>,
}

impl Tracks {
    fn length(&self) -> Option<f64> {
        (self.units > 0.0 && self.scale > 0.0).then_some(self.units / self.scale * 1000.0)
    }
    fn begin(&mut self) {
        self.kind = [0; 4];
        self.shown = None;
        self.codec = None;
    }
    fn done(&mut self) {
        match &self.kind {
            b"vide" if !self.video => {
                self.video = true;
                self.size = self.shown;
            }
            b"soun" if self.sound.is_none() => {
                self.sound = Some(self.codec.take().unwrap_or_else(|| "unknown".into()));
            }
            _ => {}
        }
    }
}

/// A codec's name as the page is told it.
fn codec(name: &[u8]) -> String {
    // Matroska calls them A_AAC, A_OPUS, A_MPEG/L3.
    let n: String = name
        .strip_prefix(b"A_")
        .unwrap_or(name)
        .iter()
        .filter(|b| b.is_ascii_alphanumeric())
        .take(16)
        .map(|b| b.to_ascii_lowercase() as char)
        .collect();
    match n.as_str() {
        "mp4a" => "aac".into(),
        "mpegl3" => "mp3".into(),
        "" => "unknown".into(),
        _ => n,
    }
}

// ── MP4 and MOV ──

type EachBox<'a, R> = &'a mut dyn FnMut(&mut Source<R>, &[u8; 4], u64, u64);

/// Each box between `at` and `end`: its kind, where its content begins and where it ends.
fn boxes<R: Read + Seek>(s: &mut Source<R>, mut at: u64, end: u64, each: EachBox<'_, R>) {
    while at.checked_add(8).is_some_and(|b| b <= end) && s.step().is_some() {
        let (Some(size), Some(kind)) = (s.u32(at), s.bytes::<4>(at + 4)) else {
            return;
        };
        let (body, size) = match size {
            0 => (at + 8, end - at),
            1 => match s.u64(at + 8) {
                Some(n) => (at + 16, n),
                None => return,
            },
            n => (at + 8, u64::from(n)),
        };
        let Some(next) = at.checked_add(size).filter(|n| *n >= body && *n <= end) else {
            return;
        };
        each(s, &kind, body, next);
        at = next;
    }
}

fn mp4<R: Read + Seek>(s: &mut Source<R>, end: u64, t: &mut Tracks) {
    boxes(s, 0, end, &mut |s, kind, body, end| {
        if kind == b"moof" {
            // Its parts begin, and what is said of it came before.
            s.enough();
        }
        if kind != b"moov" {
            return;
        }
        boxes(s, body, end, &mut |s, kind, body, end| match kind {
            b"mvhd" => {
                if let Some((scale, units)) = times(s, body) {
                    t.scale = scale;
                    t.units = t.units.max(units);
                }
            }
            // One written in parts says its whole length here.
            b"mvex" => boxes(s, body, end, &mut |s, kind, body, _| {
                if kind == b"mehd" {
                    let units = match s.bytes::<1>(body) {
                        Some([1]) => s.u64(body + 4).map(|n| n as f64),
                        _ => s.u32(body + 4).map(f64::from),
                    };
                    t.units = t.units.max(units.unwrap_or(0.0));
                }
            }),
            b"trak" => {
                t.begin();
                boxes(s, body, end, &mut |s, kind, body, end| match kind {
                    b"tkhd" => t.shown = shown(s, body),
                    b"mdia" => boxes(s, body, end, &mut |s, kind, body, end| match kind {
                        b"hdlr" => t.kind = s.bytes(body + 8).unwrap_or_default(),
                        b"minf" => boxes(s, body, end, &mut |s, kind, body, end| {
                            if kind == b"stbl" {
                                boxes(s, body, end, &mut |s, kind, body, _| {
                                    if kind == b"stsd" {
                                        // Version and count, then the first description's size.
                                        t.codec = s.bytes::<4>(body + 12).map(|c| codec(&c));
                                        if t.kind == *b"vide" {
                                            t.deep |= described(s, body + 8);
                                        }
                                    }
                                });
                            }
                        }),
                        _ => {}
                    }),
                    _ => {}
                });
                t.done();
            }
            _ => {}
        });
    });
}

/// A video's description at `at`: whether its colours are more than 8 bits each, or RGB.
fn described<R: Read + Seek>(s: &mut Source<R>, at: u64) -> bool {
    let end = s.u32(at).map_or(at, |n| at + u64::from(n)).min(s.len);
    let mut deep = false;
    // Its own fields come first, then the decoder's configuration and the colours.
    boxes(s, at + 86, end, &mut |s, kind, body, _| {
        deep |= match kind {
            b"hvcC" | b"av1C" | b"avcC" => configured(s, kind, body),
            b"vpcC" => s
                .bytes::<10>(body)
                .is_some_and(|b| b[6] >> 4 > 8 || b[9] == 0),
            b"colr" => s
                .bytes::<10>(body)
                .is_some_and(|b| b.starts_with(b"nclx") && b[8..] == [0, 0]),
            _ => false,
        };
    });
    deep
}

/// The configuration of a decoder (`kind` as MP4 calls it): more than 8 bits a colour.
fn configured<R: Read + Seek>(s: &mut Source<R>, kind: &[u8; 4], body: u64) -> bool {
    match kind {
        b"hvcC" => s.bytes::<1>(body + 17).is_some_and(|[b]| b & 7 > 0),
        b"av1C" => s.bytes::<1>(body + 2).is_some_and(|[b]| b & 0x40 != 0),
        // H.264's profiles for more: High 10, High 4:2:2 and High 4:4:4.
        b"avcC" => s
            .bytes::<1>(body + 1)
            .is_some_and(|[p]| matches!(p, 110 | 122 | 244)),
        _ => false,
    }
}

/// `mvhd`: units per second, and how many the film has.
fn times<R: Read + Seek>(s: &mut Source<R>, body: u64) -> Option<(f64, f64)> {
    let (scale, units) = if s.bytes::<1>(body)? == [1] {
        (s.u32(body + 20)?, s.u64(body + 24)?)
    } else {
        (s.u32(body + 12)?, u64::from(s.u32(body + 16)?))
    };
    // All ones: not known.
    let known = units != u64::MAX && units != u64::from(u32::MAX);
    Some((f64::from(scale), if known { units as f64 } else { 0.0 }))
}

/// `tkhd`: the size it is shown at. A phone films lying down and notes the turn.
fn shown<R: Read + Seek>(s: &mut Source<R>, body: u64) -> Option<(u32, u32)> {
    let at = body + if s.bytes::<1>(body)? == [1] { 52 } else { 40 };
    let (a, b) = (s.u32(at)?, s.u32(at + 4)?);
    let (w, h) = (s.u32(at + 36)? >> 16, s.u32(at + 40)? >> 16);
    Some(if a == 0 && b != 0 { (h, w) } else { (w, h) })
}

// ── WebM and Matroska ──

type EachElement<'a, R> = &'a mut dyn FnMut(&mut Source<R>, u32, u64, u64);

/// Each element between `at` and `end`: its id, where its content begins and where it ends.
fn elements<R: Read + Seek>(s: &mut Source<R>, mut at: u64, end: u64, each: EachElement<'_, R>) {
    while at < end && s.step().is_some() {
        let Some((id, id_len)) = number(s, at, 4, false) else {
            return;
        };
        let Some((size, size_len)) = number(s, at + id_len, 8, true) else {
            return;
        };
        let body = at + id_len + size_len;
        // All ones: its size isn't known, it runs to the end of what it is in.
        let next = if size == (1 << (7 * size_len)) - 1 {
            end
        } else {
            match body.checked_add(size) {
                Some(n) => n.min(end),
                None => return,
            }
        };
        if next < body {
            return;
        }
        each(s, id as u32, body, next);
        at = next;
    }
}

/// A number whose first byte says how many bytes it has (`most` of them at most).
fn number<R: Read + Seek>(
    s: &mut Source<R>,
    at: u64,
    most: u32,
    strip: bool,
) -> Option<(u64, u64)> {
    let [first] = s.bytes::<1>(at)?;
    let n = first.leading_zeros() + 1;
    if n > most {
        return None;
    }
    let mut v = u64::from(first);
    if strip {
        v &= (1 << (8 - n)) - 1;
    }
    for i in 1..u64::from(n) {
        v = v << 8 | u64::from(s.bytes::<1>(at + i)?[0]);
    }
    Some((v, u64::from(n)))
}

/// A whole number of up to 8 bytes.
fn whole<R: Read + Seek>(s: &mut Source<R>, body: u64, end: u64) -> Option<u64> {
    if end - body > 8 {
        return None;
    }
    (body..end).try_fold(0, |v: u64, at| {
        Some(v << 8 | u64::from(s.bytes::<1>(at)?[0]))
    })
}

fn webm<R: Read + Seek>(s: &mut Source<R>, end: u64, t: &mut Tracks) {
    // Nanoseconds per unit, unless it says otherwise.
    let mut tick = 1_000_000.0;
    let (mut info, mut tracks) = (false, false);
    elements(s, 0, end, &mut |s, id, body, end| {
        // Segment
        if id != 0x1853_8067 {
            return;
        }
        elements(s, body, end, &mut |s, id, body, end| {
            match id {
                // Info: TimestampScale, Duration
                0x1549_a966 => elements(s, body, end, &mut |s, id, body, end| match id {
                    0x2a_d7b1 => tick = whole(s, body, end).unwrap_or(0) as f64,
                    0x4489 => {
                        t.units = match end - body {
                            4 => s.bytes(body).map(f32::from_be_bytes).map(f64::from),
                            8 => s.bytes(body).map(f64::from_be_bytes),
                            _ => None,
                        }
                        .unwrap_or(0.0);
                    }
                    _ => {}
                }),
                // Tracks: TrackEntry
                0x1654_ae6b => elements(s, body, end, &mut |s, id, body, end| {
                    if id == 0xae {
                        t.begin();
                        entry(s, body, end, t);
                        t.done();
                    }
                }),
                _ => {}
            }
            info |= id == 0x1549_a966;
            tracks |= id == 0x1654_ae6b;
            if info && tracks {
                s.enough();
            }
        });
    });
    t.scale = if tick > 0.0 { 1e9 / tick } else { 0.0 };
}

/// TrackEntry: TrackType, CodecID, Video with its pixels and the shape they are shown in.
fn entry<R: Read + Seek>(s: &mut Source<R>, body: u64, end: u64, t: &mut Tracks) {
    let mut private = None;
    elements(s, body, end, &mut |s, id, body, end| match id {
        0x83 => {
            t.kind = match whole(s, body, end) {
                Some(1) => *b"vide",
                Some(2) => *b"soun",
                _ => [0; 4],
            }
        }
        0x86 => {
            let mut name = Vec::new();
            for at in body..end.min(body + 24) {
                name.extend(s.bytes::<1>(at).unwrap_or_default());
            }
            t.codec = Some(codec(&name));
        }
        0x63a2 => private = Some(body),
        0xe0 => {
            let (mut pixels, mut display, mut unit) = ((0, 0), (0, 0), 0);
            elements(s, body, end, &mut |s, id, body, end| {
                if id == 0x55b0 {
                    // Colour: its matrix (0: RGB), bits, and transfer (16 and 18: HDR).
                    elements(s, body, end, &mut |s, id, body, end| {
                        t.deep |= match (id, whole(s, body, end)) {
                            (0x55b1, Some(matrix)) => matrix == 0,
                            (0x55b2, Some(bits)) => bits > 8,
                            (0x55ba, Some(transfer)) => matches!(transfer, 16 | 18),
                            _ => false,
                        };
                    });
                }
                let mut n = || whole(s, body, end).and_then(|n| u32::try_from(n).ok());
                match id {
                    0xb0 => pixels.0 = n().unwrap_or(0),
                    0xba => pixels.1 = n().unwrap_or(0),
                    0x54b0 => display.0 = n().unwrap_or(0),
                    0x54ba => display.1 = n().unwrap_or(0),
                    0x54b2 => unit = n().unwrap_or(0),
                    _ => {}
                }
            });
            // A display size in anything but pixels is a shape, not a size.
            t.shown = Some(if unit == 0 && display.0 > 0 && display.1 > 0 {
                display
            } else {
                pixels
            });
        }
        _ => {}
    });
    if let (Some(at), Some(codec)) = (private, t.codec.as_deref()) {
        t.deep |= match codec {
            "vmpeghisohevc" => configured(s, b"hvcC", at),
            "vav1" => configured(s, b"av1C", at),
            "vmpeg4isoavc" => configured(s, b"avcC", at),
            _ => false,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const WIDE: &[u8] = include_bytes!("heads/wide.mp4");
    const TURNED: &[u8] = include_bytes!("heads/turned.mov");
    const PARTS: &[u8] = include_bytes!("heads/parts.mp4");
    const SMALL: &[u8] = include_bytes!("heads/small.webm");
    const LIVE: &[u8] = include_bytes!("heads/live.webm");
    const MEMO: &[u8] = include_bytes!("heads/memo.m4a");

    /// An HEVC film of 8 bits.
    const PLAIN: &[u8] = include_bytes!("heads/plain-hevc.mp4");
    const DEEP: [(&str, &[u8]); 7] = [
        ("HEVC", include_bytes!("heads/deep-hevc.mp4")),
        ("HEVC in Matroska", include_bytes!("heads/deep-hevc.mkv")),
        ("H.264", include_bytes!("heads/deep-h264.mp4")),
        ("H.264 in Matroska", include_bytes!("heads/deep-h264.mkv")),
        ("AV1", include_bytes!("heads/deep-av1.mp4")),
        ("VP9 for HDR", include_bytes!("heads/deep-vp9.webm")),
        ("RGB", include_bytes!("heads/rgb-vp9.webm")),
    ];

    fn of(b: &[u8]) -> Head {
        read(Cursor::new(b), b.len() as u64)
    }
    fn head(size: Option<(u32, u32)>, sound: Option<&str>) -> Head {
        Head {
            size,
            duration_ms: None,
            sound: sound.map(Into::into),
            deep_color: false,
        }
    }
    /// The same but for the length, and that within a frame or two of 1.5 s.
    #[track_caller]
    fn says(b: &[u8], want: Head) {
        let got = of(b);
        let ms = got.duration_ms.expect("a length");
        assert!((1400..=1600).contains(&ms), "{ms} ms");
        assert_eq!(
            Head {
                duration_ms: None,
                ..got
            },
            want
        );
    }

    #[test]
    fn real_files_say_their_size_length_and_sound() {
        // Its index is at the end, as phones write it.
        says(WIDE, head(Some((64, 36)), Some("aac")));
        // Filmed upright: stored lying down with a turn.
        says(TURNED, head(Some((36, 64)), Some("none")));
        says(SMALL, head(Some((64, 36)), Some("opus")));
        says(MEMO, head(None, Some("aac")));
    }

    #[test]
    fn deep_colours_are_told_from_ordinary_ones() {
        for (name, b) in DEEP {
            assert!(of(b).deep_color, "{name}");
        }
        for b in [WIDE, TURNED, PARTS, SMALL, LIVE, MEMO, PLAIN] {
            assert!(!of(b).deep_color);
        }
    }

    #[test]
    fn what_a_file_does_not_say_is_left_open() {
        let live = of(LIVE);
        assert_eq!(live, head(Some((64, 36)), Some("none")));
        let parts = of(PARTS);
        assert_eq!(
            (parts.size, parts.sound.as_deref()),
            (Some((64, 36)), Some("aac"))
        );
        for junk in [
            &b""[..],
            b"RIFF",
            b"\x1a\x45\xdf\xa3",
            b"\0\0\0\x08ftyp",
            b"plain text, not a video",
        ] {
            assert_eq!(of(junk), Head::default());
        }
    }

    #[test]
    fn boxes_of_every_size_form() {
        let make = |kind: &[u8; 4], body: &[u8]| {
            [&(body.len() as u32 + 8).to_be_bytes()[..], kind, body].concat()
        };
        // `mvhd` in its long form: 90,000 units a second, 180,000 of them.
        let mut mvhd = vec![1, 0, 0, 0];
        mvhd.extend([0; 16]);
        mvhd.extend(90_000u32.to_be_bytes());
        mvhd.extend(180_000u64.to_be_bytes());
        let moov = make(b"moov", &make(b"mvhd", &mvhd));
        // A 64-bit box before it, and one that runs to the end.
        let long = [
            &1u32.to_be_bytes()[..],
            b"mdat",
            &24u64.to_be_bytes(),
            &[7; 8],
        ]
        .concat();
        let file = [make(b"ftyp", b"isom"), long, moov].concat();
        assert_eq!(of(&file).duration_ms, Some(2000));
        let mut open = file.clone();
        let at = open.len() - make(b"moov", &make(b"mvhd", &mvhd)).len();
        open[at..at + 4].fill(0);
        assert_eq!(of(&open).duration_ms, Some(2000));
        // A box that claims more than there is, or less than its own head.
        for n in [2u32, 7, u32::MAX] {
            let mut bad = file.clone();
            bad[at..at + 4].copy_from_slice(&n.to_be_bytes());
            assert_eq!(of(&bad), Head::default());
        }
    }

    /// Counts what is read, so a file that lies can't cost more than its share.
    struct Counted<'a>(Cursor<&'a [u8]>, &'a mut u32);
    impl Read for Counted<'_> {
        fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
            *self.1 += 1;
            self.0.read(b)
        }
    }
    impl Seek for Counted<'_> {
        fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
            self.0.seek(to)
        }
    }
    fn cost(b: &[u8]) -> u32 {
        let mut n = 0;
        let head = read(Counted(Cursor::new(b), &mut n), b.len() as u64);
        if let Some((w, h)) = head.size {
            assert!((1..=32_768).contains(&w) && (1..=32_768).contains(&h));
        }
        assert!(head.duration_ms.unwrap_or(0) as f64 <= LONGEST_MS);
        assert!(head.sound.unwrap_or_default().len() <= 16);
        n
    }

    #[test]
    fn a_long_film_costs_no_more_than_a_short_one() {
        // WebM: thousands of clusters after what is said of it. (Its last element runs to the end.)
        let long = [SMALL, &b"\x1f\x43\xb6\x75\x84abcd".repeat(3000)].concat();
        let at = long.windows(4).position(|w| w == [0x18, 0x53, 0x80, 0x67]);
        let mut long = long.clone();
        // The segment's size, not known: it holds all that follows.
        long[at.unwrap() + 4..at.unwrap() + 12]
            .copy_from_slice(&[1, 255, 255, 255, 255, 255, 255, 255]);
        assert_eq!(of(&long), of(SMALL));
        assert_eq!(cost(&long), cost(SMALL));
        // MP4 written in parts.
        let part = &b"\0\0\0\x0cmoofabcd\0\0\0\x0cmdatabcd".repeat(1000)[..];
        let long = [PARTS, part].concat();
        assert_eq!(of(&long), of(PARTS));
        assert_eq!(cost(&long), cost(PARTS));
    }

    #[test]
    fn broken_files_cost_little_and_never_panic() {
        let most = MOST * 16;
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut any = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        for file in [WIDE, TURNED, PARTS, SMALL, LIVE, MEMO, DEEP[1].1, DEEP[4].1] {
            for end in (0..file.len()).step_by(7) {
                assert!(cost(&file[..end]) <= most);
            }
            // The numbers near the headers are what a hostile file bends.
            for _ in 0..4000 {
                let mut b = file.to_vec();
                for _ in 0..1 + any(12) {
                    let at = any(b.len());
                    b[at] = [0, 1, 0x7f, 0x80, 0xff, any(256) as u8][any(6)];
                }
                assert!(cost(&b) <= most);
            }
        }
        // Nothing but tiny boxes, and nothing but elements that never say their size.
        let tiny = [&b"\0\0\0\x08ftyp"[..], &b"\0\0\0\x08free".repeat(200_000)].concat();
        assert!(cost(&tiny) <= most);
        let open = [
            &b"\x1a\x45\xdf\xa3\x80"[..],
            &b"\x18\x53\x80\x67\xff".repeat(100_000),
        ]
        .concat();
        assert!(cost(&open) <= most);
    }
}
