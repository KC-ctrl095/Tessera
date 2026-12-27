//! Messages made smaller before they are sealed (docs/PROTOCOL.md, "Packed
//! messages").
//!
//! Every message by itself: nothing of another one is in the compressor's
//! reach, so what one message says never shows in the length of the next.
//! Nor does what one text in it says show in the length of another: each is
//! packed by itself, and what stands around them without having seen one.
//! Beforehand both sides know only the protocol's own words ([`WORDS`]),
//! which are part of the program.

use std::ops::Range;
use std::sync::{Mutex, PoisonError};

use anyhow::{Result, bail};
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};

/// What small messages mostly consist of, the commonest last. A device says
/// with its login which words it has ([`WORDS_NUMBER`]): changed ones need
/// another number, or a device from before opens them to something else.
const WORDS: &[u8] = include_bytes!("words.txt");
pub const WORDS_NUMBER: u32 = 1;
/// From here on a message is full of its own words.
const WORDS_HELP_BELOW: usize = 16 << 10;

/// A third of the size in a hundredth of a second for a megabyte. (Level 1
/// leaves a third more, level 6 takes twice as long for nothing.)
const LEVEL: Compression = Compression::new(3);

/// A compressor is a third of a megabyte: one is kept for the next message
/// of whichever connection. It starts anew each time (`packs_by_itself`).
static SPARE: Mutex<Option<Compress>> = Mutex::new(None);

/// A message ready to be sealed ([`crate::Sealer::seal_packed`]).
pub struct Packed {
    pub(crate) bytes: Vec<u8>,
    pub(crate) words: bool,
}

/// Under these names stands a word of the program's own, an id or a model's
/// name, never what somebody wrote. Any other string counts as a text, so one
/// that a later version adds does too.
const OURS: [&str; 12] = [
    "id",
    "type",
    "kind",
    "status",
    "session_id",
    "parent_id",
    "call_id",
    "part",
    "provider",
    "model",
    "permission",
    "thinking",
];
/// What stands here has a shape of its own (`Value` in the protocol), with any
/// name in it: it counts as one text.
const FREE: [&str; 4] = ["arguments", "details", "geometry", "opaque"];

/// Packing gains nothing on a text shorter than this.
const SHORT: usize = 64;
/// As far as deflate looks back.
const WINDOW: usize = 32 << 10;

/// `message` packed, for a device that has the words of this number, or
/// nothing where that would save less than an eighth.
pub fn pack(message: &[u8], words: Option<u32>) -> Option<Packed> {
    if is_blob(message) || message.contains(&0) {
        return None;
    }
    let words = words == Some(WORDS_NUMBER) && message.len() < WORDS_HELP_BELOW;
    let spare = || SPARE.lock().unwrap_or_else(PoisonError::into_inner);
    let mut z = spare()
        .take()
        .unwrap_or_else(|| Compress::new(LEVEL, false));
    let bytes = apart(&mut z, message, words);
    z.reset();
    *spare() = Some(z);
    let bytes = bytes.filter(|b| b.len() <= message.len() - message.len() / 8)?;
    Some(Packed { bytes, words })
}

/// Every text by itself. A mail the agent read stands beside what the person
/// wrote, a chat's last line beside the names of all others: were one written
/// shorter because the other says the same, the length would tell whoever got
/// words of their own in that a guess was right.
///
/// So the packer goes over the message twice. First with zeros in place of the
/// texts: what stands around them is the same again and again, and is found
/// again at the right distance, as the zeros are as long. (None is ever pointed
/// at: JSON has no zero in it.) Then over the texts, forgetting each before the
/// next. One after the other it is a stream like any, for every device.
fn apart(z: &mut Compress, message: &[u8], words: bool) -> Option<Vec<u8>> {
    let texts = texts(message);
    let longest = texts.iter().map(Range::len).max().unwrap_or(0);
    let zeros = vec![0; longest.min(WINDOW)];
    let mut around = Vec::with_capacity(1024 + texts.len() * 24);
    if words {
        // The other side puts them in front too: told, not sent.
        around.reserve(WORDS.len());
        deflate(z, WORDS, &mut around, FlushCompress::Sync)?;
        around.clear();
    }
    let (mut at, mut ends) = (0, Vec::with_capacity(texts.len()));
    for text in &texts {
        let before = &message[at..text.start];
        deflate(z, before, &mut around, FlushCompress::Sync)?;
        let end = around.len();
        let zeros = &zeros[..text.len().min(WINDOW)];
        deflate(z, zeros, &mut around, FlushCompress::Sync)?;
        around.truncate(end);
        ends.push(end);
        at = text.end;
    }
    deflate(z, &message[at..], &mut around, FlushCompress::Finish)?;
    z.reset();

    let (mut at, mut bytes) = (0, Vec::with_capacity(message.len() / 3 + 256));
    for (text, end) in texts.into_iter().zip(ends) {
        bytes.extend_from_slice(&around[at..end]);
        at = end;
        let text = &message[text];
        if text.len() < SHORT {
            // What came before ends with an empty block: it takes the text.
            let n = text.len() as u16;
            bytes.truncate(bytes.strip_suffix(&[0, 0, 0xff, 0xff])?.len());
            bytes.extend(n.to_le_bytes());
            bytes.extend((!n).to_le_bytes());
            bytes.extend_from_slice(text);
        } else {
            deflate(z, text, &mut bytes, FlushCompress::Full)?;
        }
    }
    bytes.extend_from_slice(&around[at..]);
    Some(bytes)
}

/// Where the texts of a JSON message stand, without their quotes.
fn texts(message: &[u8]) -> Vec<Range<usize>> {
    let (mut texts, mut at) = (Vec::new(), 0);
    while let Some(quote) = message[at..].iter().position(|&b| b == b'"') {
        let start = at + quote;
        at = string_end(message, start);
        let said = start + 1..(at - 1).max(start + 1);
        if message.get(at) != Some(&b':') {
            if !said.is_empty() {
                texts.push(said);
            }
            continue;
        }
        let is = |names: &[&str]| names.iter().any(|n| n.as_bytes() == &message[said.clone()]);
        at += 1;
        match message.get(at) {
            Some(b'"') if is(&OURS) => at = string_end(message, at),
            Some(b'{' | b'[') if is(&FREE) => {
                let start = at;
                at = value_end(message, at);
                texts.push(start..at);
            }
            _ => {}
        }
    }
    texts
}

/// Behind the string whose quote is at `start`.
fn string_end(message: &[u8], start: usize) -> usize {
    let mut at = start + 1;
    while at < message.len() && message[at] != b'"' {
        at += if message[at] == b'\\' { 2 } else { 1 };
    }
    (at + 1).min(message.len())
}

/// Behind the object or list that begins at `start`.
fn value_end(message: &[u8], start: usize) -> usize {
    let (mut at, mut open) = (start, 0);
    while at < message.len() {
        match message[at] {
            b'"' => {
                at = string_end(message, at);
                continue;
            }
            b'{' | b'[' => open += 1,
            b'}' | b']' => open -= 1,
            _ => {}
        }
        at += 1;
        if open == 0 {
            break;
        }
    }
    at
}

/// All of `input`, packed and flushed in one call: there is room for it
/// whatever it is. Nothing where that didn't do: the message goes as it is.
///
/// (Never a second call for the rest: where a block was only half written for
/// want of room, miniz hands out the other half, says that all is well, and
/// keeps up to 257 letters that it had read. The text lost its end.)
fn deflate(z: &mut Compress, input: &[u8], out: &mut Vec<u8>, flush: FlushCompress) -> Option<()> {
    let (from, read, written) = (out.len(), z.total_in(), z.total_out());
    let room = input.len() + input.len() / 8 + 128;
    out.resize(from + room, 0);
    let status = z.compress(input, &mut out[from..], flush).ok()?;
    let wrote = (z.total_out() - written) as usize;
    out.truncate(from + wrote);
    let all = (z.total_in() - read) as usize == input.len() && wrote < room;
    let ended = status == Status::StreamEnd || !matches!(flush, FlushCompress::Finish);
    (all && ended).then_some(())
}

/// A packed message as it was, at most `limit` bytes: one that would become
/// larger is refused where it passes the limit, not after.
pub(crate) fn unpack(packed: &[u8], words: bool, limit: usize) -> Result<Vec<u8>> {
    let mut z = Decompress::new(false);
    let known = if words { WORDS.len() } else { 0 };
    let limit = known + limit;
    let mut out = Vec::with_capacity(limit.min(known + packed.len() * 4 + 256));
    if words {
        // The words as a block of their own, as the packer had them before.
        let n = WORDS.len() as u16;
        let head = [&[0][..], &n.to_le_bytes(), &(!n).to_le_bytes(), WORDS].concat();
        z.decompress_vec(&head, &mut out, FlushDecompress::None)?;
    }
    let start = z.total_in();
    loop {
        let (had, taken) = (out.len(), z.total_in() - start);
        let status =
            z.decompress_vec(&packed[taken as usize..], &mut out, FlushDecompress::None)?;
        let taken = (z.total_in() - start) as usize;
        if status == Status::StreamEnd {
            if taken != packed.len() {
                bail!("more than one packed message");
            }
            out.drain(..known);
            return Ok(out);
        }
        if out.len() < out.capacity() && out.len() == had {
            bail!("a packed message was cut short");
        }
        if out.len() >= limit {
            bail!("message too large");
        }
        out.reserve_exact(out.len().max(256).min(limit - out.len()));
    }
}

/// Mostly pictures, sound or files (base64 in a message): packed already.
/// Words have a space or a mark every so often, such data has none.
fn is_blob(message: &[u8]) -> bool {
    const LOOK: usize = 160;
    if message.len() < 8 * LOOK {
        return false;
    }
    let step = (message.len() - LOOK) / 8;
    let plain = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_');
    let blobs = (0..=8).filter(|i| message[i * step..][..LOOK].iter().all(plain));
    blobs.count() >= 5
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(text: &str) -> Vec<u8> {
        format!(r#"{{"event":{{"type":"stream_delta","session_id":"01m5abcdefgh","delta":{{"part":"text","index":0,"text":"{text}"}}}}}}"#).into_bytes()
    }

    #[test]
    fn a_message_comes_back_as_it_was() {
        let long = event(&"Something said, and said again. ".repeat(40_000));
        for message in [
            &event("Hello")[..],
            &event("x")[..],
            b"",
            &long,
            &long[..WORDS_HELP_BELOW],
        ] {
            for words in [None, Some(WORDS_NUMBER), Some(WORDS_NUMBER + 1)] {
                let Some(p) = pack(message, words) else {
                    assert!(message.len() < 200);
                    continue;
                };
                assert!(p.bytes.len() < message.len());
                assert_eq!(
                    p.words,
                    words == Some(WORDS_NUMBER) && message.len() < WORDS_HELP_BELOW
                );
                assert!(unpack(&p.bytes, p.words, message.len()).unwrap() == message);
            }
        }
    }

    #[test]
    fn the_words_make_a_small_event_half_as_large() {
        let small = event("a few words of it");
        let with = pack(&small, Some(WORDS_NUMBER)).unwrap();
        assert!(
            with.bytes.len() * 2 < small.len(),
            "{} of {}",
            with.bytes.len(),
            small.len()
        );
    }

    /// Nothing of an earlier message is in what is sent, not even in its
    /// length: the same message packs to the same bytes whatever came before.
    #[test]
    fn packs_by_itself() {
        let secret = "the-same-long-word-in-both-of-them";
        let message = event(&format!("{secret} {}", "and more. ".repeat(30)));
        let alone = std::thread::spawn({
            let message = message.clone();
            move || {
                *SPARE.lock().unwrap() = None;
                pack(&message, None).unwrap().bytes
            }
        });
        let alone = alone.join().unwrap();
        for before in [event(&secret.repeat(400)), message.clone(), event("z")] {
            for words in [None, Some(WORDS_NUMBER)] {
                pack(&before, words);
                assert_eq!(pack(&message, None).unwrap().bytes, alone);
            }
        }
    }

    /// Words from outside stand beside a person's own in one message: a mail
    /// the agent read in one entry and what the person wrote in another, a
    /// chat's last line beside its name and beside the names of all others.
    /// Whoever sees only the lengths must not see which guess is the right one,
    /// wherever the two stand.
    #[test]
    fn what_stands_in_one_text_never_shows_in_the_length_of_another() {
        let more = "A machine runs what the chat asks for, and says what came of it. ".repeat(6);
        let page = r#"{"id":7,"result":{"info":{"id":"01m5","title":"@","cwd":"/home/user/@"},"entries":[
            {"seq":1,"kind":"user","content":[{"type":"text","text":"MORE@, what should I do?"},{"type":"text","text":"@"}]},
            {"seq":2,"kind":"assistant","content":[{"type":"tool_call","id":"call_1","name":"@","arguments":{"id":"@"}}]},
            {"seq":3,"kind":"tool_result","call_id":"call_1","content":[{"type":"text","text":"MORE A new mail came in: @"}],"details":{"status":"@"}}]}}"#;
        let state = r#"{"event":{"type":"session_updated","session":{"id":"01m5","title":"@","kind":"chat","cwd":"/home/user/@",
            "model":{"provider":"claude-code","model":"opus"},"commands":[{"call_id":"c1","what":"@","since":1}],"preview":"A new mail came in: @",
            "task":{"goal":"MORE@","plan":[{"text":"@","status":"done"}],"notes":["@","@"]},"now":{"needs":[{"kind":"question","what":"@"}],"doing":"@"}}}}"#;
        let list = r#"{"id":3,"result":{"sessions":[{"id":"01m5","title":"@","kind":"chat","preview":"MORE @"},{"id":"01m6","title":"@","kind":"job","preview":"@"}]}}"#;
        let hits = r#"{"id":3,"result":[{"session_id":"01m5","session_title":"@","seq":7,"snippet":"MORE «@»"},{"session_id":"01m6","session_title":"@","seq":9,"snippet":"@"}]}"#;
        let truth = "Second mortgage at Harbour Savings";
        let wrong = "Interview at Kestrel on 12 January";
        for message in [page, state, list, hits] {
            let texts: Vec<&str> = message.split('@').collect();
            let places = texts.len() - 1;
            // The words `said` at `places`, and something as long everywhere else.
            let len = |said: [(usize, &str); 2], words| {
                let mut whole = texts[0].to_string();
                for (n, text) in texts[1..].iter().enumerate() {
                    let here = said.iter().find(|(place, _)| *place == n);
                    whole.push_str(here.map_or("Nothing that anybody would look for", |h| h.1));
                    whole.push_str(text);
                }
                let whole = whole.replace("MORE", &more).replace("\n            ", "");
                let packed = pack(whole.as_bytes(), words).unwrap();
                let back = unpack(&packed.bytes, packed.words, whole.len()).unwrap();
                assert!(back == whole.as_bytes());
                packed.bytes.len() as i64
            };
            for (own, foreign) in (0..places).flat_map(|a| (0..places).map(move |b| (a, b))) {
                if own != foreign {
                    for words in [None, Some(WORDS_NUMBER)] {
                        // What a guess costs beside other words is taken off.
                        let seen = |guess| {
                            let beside =
                                |own_words| len([(own, own_words), (foreign, guess)], words);
                            beside(truth) - beside("Good morning")
                        };
                        assert_eq!(seen(truth), seen(wrong), "{own} and {foreign} of {message}");
                    }
                }
            }
        }
    }

    /// What tools, services and devices put into the protocol in a shape of
    /// their own may have any name in it, also one of [`OURS`].
    #[test]
    fn what_has_a_shape_of_its_own_counts_as_one_text() {
        let mut found = 0;
        for line in include_str!("../../proto/src/lib.rs").lines() {
            let field = line.trim().trim_start_matches("pub ").split_once(": ");
            let Some((name, "Value," | "Option<Value>,")) = field else {
                continue;
            };
            found += 1;
            // (An answer as a whole.)
            assert!(FREE.contains(&name) || name == "result", "{name}");
        }
        assert!(found >= FREE.len(), "{found}");
    }

    /// Whatever it is given, JSON or not, comes back as it was.
    #[test]
    fn a_message_in_pieces_comes_back_as_it_was() {
        let mut n = 7u32;
        let mut any = move |below: usize| {
            n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (n >> 12) as usize % below
        };
        const PIECES: [&str; 18] = [
            "{",
            "}",
            "[",
            "]",
            ",",
            ":",
            "\"",
            "\"",
            "\\",
            "7",
            "ä",
            "\"id\":\"",
            "\"text\":\"",
            "\"details\":{",
            "\"arguments\":",
            "\",\"",
            "Words that come more than once. ",
            "\"},{\"",
        ];
        let mut z = Compress::new(LEVEL, false);
        for round in 0..3_000 {
            let mut message: String = (0..any(60)).map(|_| PIECES[any(PIECES.len())]).collect();
            if round % 100 == 0 {
                // Longer than the packer looks back, and then the same around it.
                let long = "0123456789 and more ".repeat(1 + any(4_000));
                message = format!(r#"{{"id":"{message}","text":"{long}","id":"{message}"}}"#);
            }
            for words in [false, true] {
                z.reset();
                let bytes = apart(&mut z, message.as_bytes(), words).unwrap();
                let back = unpack(&bytes, words, message.len()).unwrap();
                assert!(back == message.as_bytes(), "{message}");
            }
        }
    }

    /// Made-up words, which pack to about two fifths, as English does.
    fn prose(length: usize) -> String {
        let mut seed = 7u32;
        let mut any = move |below: u32| {
            seed = seed.wrapping_add(0x9e37_79b9);
            let z = (seed ^ (seed >> 16)).wrapping_mul(0x85eb_ca6b);
            let z = (z ^ (z >> 13)).wrapping_mul(0xc2b2_ae35);
            (z ^ (z >> 16)) % below
        };
        // The first ones oftener than the others.
        let mut often = move |below: u32| (any(below).min(any(below)), any(12));
        let mut word = || -> String {
            let letters = 3 + often(8).0;
            let letter = |_| char::from(b"etaoinshrdlucmfwypvbgkjqxz"[often(26).0 as usize]);
            (0..letters).map(letter).collect()
        };
        let words: Vec<String> = (0..4000).map(|_| word()).collect();
        let mut text = String::new();
        while text.len() < length {
            let (n, end) = often(4000);
            text.push_str(&words[n as usize]);
            text.push_str(if end == 0 { ". " } else { " " });
        }
        text.truncate(length);
        text
    }

    /// The packer ends a block of its own accord when its room for one is
    /// full, with up to 257 letters read ahead. A text that ends there came
    /// back without its end, or not at all.
    #[test]
    fn a_long_text_keeps_its_end() {
        let text = prose(300_000);
        // Something comes out though nobody asked for it: a block was full.
        let mut z = Compress::new(LEVEL, false);
        let (mut room, mut full) = (vec![0; 256 << 10], Vec::new());
        for (n, piece) in text.as_bytes().chunks(16).enumerate() {
            let before = z.total_out();
            z.compress(piece, &mut room, FlushCompress::None).unwrap();
            if z.total_out() > before {
                full.push(n * 16 + piece.len());
            }
        }
        assert!(full.len() >= 2, "or the test proves nothing");
        for end in full {
            for length in (end - 320..end + 64).step_by(16) {
                let page = event(&text[..length]);
                let packed = pack(&page, None).unwrap();
                let back = unpack(&packed.bytes, false, page.len());
                assert!(back.is_ok_and(|b| b == page), "a text of {length} letters");
            }
        }
    }

    /// A few bytes that would become gigabytes stop at the limit.
    #[test]
    fn a_message_grows_no_larger_than_the_limit() {
        let zeros = vec![b'0'; 40 << 20];
        let mut z = Compress::new(LEVEL, false);
        let mut bytes = Vec::with_capacity(1 << 20);
        deflate(&mut z, &zeros, &mut bytes, FlushCompress::Finish).unwrap();
        assert!(bytes.len() < 200 << 10);
        assert_eq!(unpack(&bytes, false, 40 << 20).unwrap().len(), 40 << 20);
        for limit in [0, 1, 1000, (40 << 20) - 1] {
            let e = unpack(&bytes, false, limit).unwrap_err().to_string();
            assert_eq!(e, "message too large");
        }
        // Cut, and with something behind it.
        assert!(unpack(&bytes[..bytes.len() - 1], false, 64 << 20).is_err());
        assert!(unpack(&[&bytes[..], b"more"].concat(), false, 64 << 20).is_err());
        assert!(unpack(b"", false, 1000).is_err());
        assert!(unpack(b"\xff\xff\xff", false, 1000).is_err());
    }

    /// The room for more ends at the limit, also where that is a few bytes on.
    #[test]
    fn close_to_the_limit_it_ends_in_words() {
        let mut z = Compress::new(LEVEL, false);
        let mut bytes = Vec::with_capacity(1 << 10);
        deflate(&mut z, &[b'0'; 20_000], &mut bytes, FlushCompress::Finish).unwrap();
        // A hundred bytes more than the room it begins with.
        let limit = bytes.len() * 4 + 256 + 100;
        let e = unpack(&bytes, false, limit).unwrap_err().to_string();
        assert_eq!(e, "message too large");
    }

    #[test]
    fn pictures_and_files_go_as_they_are() {
        let mut n = 7u32;
        let mut base64 = |len: usize| -> String {
            const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            (0..len)
                .map(|_| {
                    n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    ABC[(n >> 26) as usize] as char
                })
                .collect()
        };
        assert!(
            pack(
                format!(
                    r#"{{"id":3,"result":{{"mime":"image/webp","data":"{}"}}}}"#,
                    base64(300_000)
                )
                .as_bytes(),
                None
            )
            .is_none()
        );
        // A small one among words does not keep the words from being packed.
        let mixed = event(&format!(
            "{} {}",
            base64(4_000),
            "A sentence like many. ".repeat(900)
        ));
        assert!(pack(&mixed, None).is_some());
    }

    /// The words are part of the protocol: other words, another number.
    #[test]
    fn the_words_keep_their_number() {
        use sha2::{Digest, Sha256};
        let hash = crate::b64(&Sha256::digest(WORDS));
        assert_eq!(
            (WORDS_NUMBER, hash.as_str()),
            (1, "KVpmMshOcNDOvn9LqCmJsq5IUhpyFQh1JwiQrcQE4+Y=")
        );
        assert!(WORDS.len() < 1 << 15 && WORDS.is_ascii());
    }

    /// One call has room for whatever it is given: letters that don't pack at
    /// all too, and lengths around those where a block ends.
    #[test]
    fn one_call_has_room_for_whatever_it_is() {
        let mut n = 7u32;
        let mut any = move |letters: u32| {
            n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((n >> 8) % letters + 1) as u8
        };
        let mut z = Compress::new(LEVEL, false);
        for letters in [2, 16, 64, 128, 255] {
            for size in [
                1, 31, 32, 33, 47, 48, 49, 64, 257, 4_000, 31_743, 31_745, 32_767, 32_769, 58_000,
                65_537, 85_180, 85_212, 300_000,
            ] {
                let input: Vec<u8> = (0..size).map(|_| any(letters)).collect();
                for flush in [
                    FlushCompress::Sync,
                    FlushCompress::Full,
                    FlushCompress::Finish,
                ] {
                    z.reset();
                    let mut out = Vec::new();
                    deflate(&mut z, &input, &mut out, flush).unwrap();
                    let most = size + size / 500 + 64;
                    assert!(
                        out.len() <= most,
                        "{letters} letters, {size}: {}",
                        out.len()
                    );
                    if matches!(flush, FlushCompress::Finish) {
                        assert!(unpack(&out, false, size).unwrap() == input);
                    }
                }
            }
        }
    }
}
