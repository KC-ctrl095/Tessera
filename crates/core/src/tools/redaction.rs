//! Redaction at text and structured output boundaries.

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;
use tokio::time::Instant;

/// The credential policy shared by tool output and tools that must redact
/// before taking a slice of the output.
pub(crate) fn text(text: &str, secrets: &[String], patterns: bool) -> String {
    if patterns {
        super::redact(text, secrets)
    } else {
        super::redact_known(text, secrets)
    }
}

/// JSON has no opaque binary fields. Object keys are text too.
pub fn value(value: &mut Value, secrets: &[String], patterns: bool) {
    let clean = |s: &str| text(s, secrets, patterns);
    match value {
        Value::String(text) => *text = clean(text),
        Value::Array(items) => {
            for item in items {
                self::value(item, secrets, patterns);
            }
        }
        Value::Object(items) => {
            for (key, mut item) in std::mem::take(items) {
                self::value(&mut item, secrets, patterns);
                items.insert(clean(&key), item);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// Only an explicit top-level file name counts, not a path inside a command.
pub(crate) fn writes_source(arguments: &Value) -> bool {
    if arguments.get("command").is_some() {
        return false;
    }
    const SOURCE: &[&str] = &[
        "py", "pyi", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "rs", "go", "java",
        "kt", "kts", "scala", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "swift", "rb", "php",
        "lua", "dart", "ex", "exs", "hs", "ml", "zig",
    ];
    ["path", "file_path"].iter().any(|key| {
        arguments
            .get(key)
            .and_then(Value::as_str)
            .and_then(|s| std::path::Path::new(s).extension())
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| SOURCE.iter().any(|s| s.eq_ignore_ascii_case(ext)))
    })
}

/// The exception for code applies to string values, never to object keys.
pub(crate) fn authored_value(value: &mut Value, secrets: &[String], patterns: bool, source: bool) {
    if !patterns {
        return self::value(value, secrets, false);
    }
    match value {
        Value::String(s) => *s = super::redact_authored(s, secrets, source),
        Value::Array(items) => {
            for item in items {
                authored_value(item, secrets, patterns, source);
            }
        }
        Value::Object(items) => {
            for (key, mut item) in std::mem::take(items) {
                authored_value(&mut item, secrets, patterns, source);
                items.insert(text(&key, secrets, patterns), item);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// One ordered byte stream. Nothing is published or truncated until a possible
/// secret suffix and the UTF-8 decoder's remainder have been held back. Short
/// secrets also need their following character and the preceding token context.
pub struct Stream {
    /// By their first byte, the longest first: every letter of what a command
    /// prints is looked at, and most begin none of them.
    secrets: Vec<Vec<String>>,
    pending: String,
    utf8: Vec<u8>,
    hold: usize,
    previous: Option<char>,
    terminal: Option<u8>,
}

impl Stream {
    pub fn new(mut secrets: Vec<String>) -> Self {
        secrets.retain(|s| !s.is_empty());
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
        secrets.dedup();
        let hold = secrets.first().map_or(0, |s| s.len().saturating_add(4));
        let mut by_first = vec![Vec::new(); 256];
        for secret in secrets {
            by_first[usize::from(secret.as_bytes()[0])].push(secret);
        }
        Self {
            secrets: by_first,
            pending: String::new(),
            utf8: Vec::new(),
            hold,
            previous: None,
            terminal: None,
        }
    }

    /// Strip terminal escape sequences statefully before comparing values.
    pub fn terminal(secrets: Vec<String>) -> Self {
        let mut stream = Self::new(secrets);
        stream.terminal = Some(0);
        stream
    }

    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.take(bytes);
        self.drain(self.pending.len().saturating_sub(self.hold))
    }

    fn take(&mut self, bytes: &[u8]) {
        if let Some(state) = self.terminal.as_mut() {
            for &byte in bytes {
                match *state {
                    0 if byte == 0x1b => *state = 1,
                    0 => self.utf8.push(byte),
                    1 => {
                        *state = match byte {
                            b'[' => 2,
                            b']' => 3,
                            b'(' | b')' => 5,
                            _ => 0,
                        }
                    }
                    2 if (0x40..=0x7e).contains(&byte) => *state = 0,
                    3 if byte == 7 => *state = 0,
                    3 if byte == 0x1b => *state = 4,
                    4 if byte == b'\\' || byte == 7 => *state = 0,
                    4 => *state = 3,
                    5 => *state = 0,
                    _ => {}
                }
            }
        } else {
            self.utf8.extend_from_slice(bytes);
        }
        decode_lossy(&mut self.utf8, &mut self.pending, false);
    }

    pub fn finish(&mut self) -> String {
        decode_lossy(&mut self.utf8, &mut self.pending, true);
        self.drain(self.pending.len())
    }

    /// Up to where nothing can change any more, whatever comes next: a stored
    /// value could only begin behind it.
    fn certain(&self) -> usize {
        let text = self.pending.as_str();
        let from = crate::util::ceil_char(text, text.len().saturating_sub(self.hold));
        let begins = |at: &usize| {
            let rest = &text[*at..];
            let first = usize::from(rest.as_bytes()[0]);
            self.secrets[first].iter().any(|s| s.starts_with(rest))
        };
        let mut ends = text[from..].char_indices().map(|(at, _)| from + at);
        ends.find(begins).unwrap_or(text.len())
    }

    /// The lines that are whole, also those that `\r` begins anew.
    fn lines(&mut self) -> String {
        let text = &self.pending[..self.certain()];
        let end = text.rfind(['\n', '\r']);
        self.drain(end.map_or(0, |at| at + usize::from(text[at..].starts_with('\n'))))
    }

    /// And what is there of the next one, without a word that goes on in what
    /// is held back and a `\r` that nothing follows yet.
    fn rest(&mut self) -> String {
        let mut text = &self.pending[..self.certain()];
        if text.len() < self.pending.len() {
            let words = text.trim_end_matches(char::is_alphanumeric);
            // (No word is that long, and what is held back must stay small.)
            if text.len() - words.len() < 64 {
                text = words;
            }
        }
        self.drain(text.strip_suffix('\r').unwrap_or(text).len())
    }

    fn drain(&mut self, limit: usize) -> String {
        let text = self.pending.as_str();
        let word = |c: char| c.is_alphanumeric() || c == '_';
        let mut out = String::new();
        let mut at = 0;
        while at < limit {
            let first = usize::from(text.as_bytes()[at]);
            let matched = self.secrets[first].iter().find(|s| {
                if !text[at..].starts_with(s.as_str()) {
                    return false;
                }
                if s.chars().count() >= super::WHOLE_TOKEN_BELOW {
                    return true;
                }
                !(s.chars().next().is_some_and(word) && self.previous.is_some_and(word)
                    || s.chars().last().is_some_and(word)
                        && text[at + s.len()..].chars().next().is_some_and(word))
            });
            if let Some(secret) = matched {
                out.push_str("[REDACTED]");
                self.previous = secret.chars().last();
                at += secret.len();
            } else {
                let c = text[at..].chars().next().unwrap();
                out.push(c);
                self.previous = Some(c);
                at += c.len_utf8();
            }
        }
        self.pending.drain(..at);
        out
    }
}

/// How long the beginning of a line waits for the rest of it.
const LINE_WAIT: Duration = Duration::from_millis(500);
/// One that is longer doesn't wait.
const LONG_LINE: usize = 4 * 1024;

/// What the person watching a command sees of it: its lines, each when it is
/// whole, and what there is of the last one after a moment. A [`Stream`] keeps
/// back the same number of bytes whatever they are. This keeps back only what
/// a stored value could begin with, so it is for the person alone: an agent
/// that sees which endings are missing can print guesses until it has a stored
/// value, letter by letter.
#[derive(Clone)]
pub struct Watched(Arc<Mutex<Watching>>);

struct Watching {
    stream: Stream,
    show: Box<dyn Fn(&str) + Send>,
    /// Since when the beginning of a line waits.
    since: Option<Instant>,
    /// Something looks after it (`Watched::rest`).
    timer: bool,
}

impl Watched {
    /// `show` gets each piece, in order. One that begins with `\r` writes the
    /// line that stands there anew (`util::append_output`).
    pub fn new(secrets: Vec<String>, show: impl Fn(&str) + Send + 'static) -> Self {
        Self(Arc::new(Mutex::new(Watching {
            stream: Stream::terminal(secrets),
            show: Box::new(show),
            since: None,
            timer: false,
        })))
    }

    pub fn push(&self, bytes: &[u8]) {
        let mut seen = self.0.lock();
        seen.stream.take(bytes);
        let lines = seen.stream.lines();
        seen.show(&lines);
        if seen.stream.pending.len() > LONG_LINE {
            let rest = seen.stream.rest();
            seen.show(&rest);
        }
        if seen.stream.pending.is_empty() {
            return;
        }
        seen.since.get_or_insert_with(Instant::now);
        if !std::mem::replace(&mut seen.timer, true) {
            tokio::spawn(self.clone().rest());
        }
    }

    /// Shows the beginning of a line once it has waited.
    async fn rest(self) {
        loop {
            let left = self.0.lock().waits();
            let Some(left) = left else { return };
            tokio::time::sleep(left).await;
        }
    }

    pub fn finish(&self) {
        let mut seen = self.0.lock();
        let rest = seen.stream.finish();
        seen.show(&rest);
        seen.since = None;
    }
}

impl Watching {
    /// How much longer. None: nothing waits any more.
    fn waits(&mut self) -> Option<Duration> {
        let left = self.since.map(|s| LINE_WAIT.saturating_sub(s.elapsed()));
        if left.is_some_and(|left| !left.is_zero()) {
            return left;
        }
        self.timer = false;
        if self.since.take().is_some() {
            let rest = self.stream.rest();
            self.show(&rest);
        }
        None
    }

    fn show(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        // (What waited is out.)
        self.since = None;
        let mut piece = super::bash::strip_ansi(text);
        let line = text.split('\n').next().unwrap_or_default();
        if line.trim_end_matches('\r').contains('\r') {
            piece.insert(0, '\r');
        }
        if !piece.is_empty() {
            (self.show)(&piece);
        }
    }
}

fn decode_lossy(bytes: &mut Vec<u8>, text: &mut String, end: bool) {
    loop {
        match std::str::from_utf8(bytes) {
            Ok(valid) => {
                text.push_str(valid);
                bytes.clear();
                return;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                text.push_str(std::str::from_utf8(&bytes[..valid]).unwrap());
                bytes.drain(..valid);
                if let Some(invalid) = error.error_len() {
                    text.push('\u{fffd}');
                    bytes.drain(..invalid);
                } else {
                    if end {
                        text.push_str(&String::from_utf8_lossy(bytes));
                        bytes.clear();
                    }
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streams_without_secrets_publish_short_progress_without_waiting_for_exit() {
        for secrets in [vec![], vec![String::new()]] {
            let mut stream = Stream::terminal(secrets);
            assert_eq!(stream.push(b"ready\n"), "ready\n");
            assert_eq!(stream.push(b"started\n"), "started\n");
            assert_eq!(stream.push(b"\x1b[31mnext\x1b[0m\n"), "next\n");
            assert!(stream.push(&[0xc3]).is_empty());
            assert_eq!(stream.push(&[0xa9]), "\u{e9}");
            assert!(stream.finish().is_empty());
        }
    }
    #[test]
    fn terminal_sequences_are_removed_before_redaction_at_every_split() {
        let input = b"before fixture-\x1b[31mvalue\x1b[0m-123456 after\x1b]0;title\x07";
        for split in 0..=input.len() {
            let mut stream = Stream::terminal(vec!["fixture-value-123456".into()]);
            let mut out = stream.push(&input[..split]);
            out.push_str(&stream.push(&input[split..]));
            out.push_str(&stream.finish());
            assert_eq!(out, "before [REDACTED] after");
        }
    }
    #[test]
    fn invalid_bytes_do_not_discard_a_following_split_codepoint() {
        let secret = "caf\u{e9}-\u{1f33b}-value";
        let input = [
            b"\xff before ".as_slice(),
            secret.as_bytes(),
            b" after\xf0\x9f",
        ]
        .concat();
        for split in 0..=input.len() {
            let mut stream = Stream::new(vec![secret.into()]);
            let mut out = stream.push(&input[..split]);
            out.push_str(&stream.push(&input[split..]));
            out.push_str(&stream.finish());
            assert_eq!(
                out, "\u{fffd} before [REDACTED] after\u{fffd}",
                "split {split}"
            );
        }
    }

    #[test]
    fn every_byte_split_is_redacted_including_utf8_and_short_tokens() {
        for secret in ["fixture-value-123456", "caf\u{e9}-\u{1f33b}-value", "4821"] {
            let input = format!("before {secret} after \u{1f33b}");
            for split in 0..=input.len() {
                let mut stream = Stream::new(vec![secret.into()]);
                let mut out = stream.push(&input.as_bytes()[..split]);
                out.push_str(&stream.push(&input.as_bytes()[split..]));
                out.push_str(&stream.finish());
                assert_eq!(out, "before [REDACTED] after \u{1f33b}", "split {split}");
                assert!(stream.finish().is_empty());
            }
        }
    }

    #[test]
    fn streaming_short_token_context_and_overlapping_values_match_whole_redaction() {
        let secrets = vec![
            "4821".into(),
            "fixture-long-value".into(),
            "long-value".into(),
        ];
        let text = "48210 14821 x4821 4821_ (4821) fixture-long-value fixture-long-value";
        for size in 1..=text.len() {
            let mut stream = Stream::new(secrets.clone());
            let mut out = String::new();
            for chunk in text.as_bytes().chunks(size) {
                out.push_str(&stream.push(chunk));
            }
            out.push_str(&stream.finish());
            assert_eq!(out, super::super::redact_known(text, &secrets));
        }
    }

    /// What the agent reads so far says nothing of the end that is missing,
    /// not even whether a saved value could begin there.
    #[test]
    fn the_agents_copy_keeps_back_the_same_whatever_it_ends_with() {
        let secret = "fixture-value-123456";
        for cut in 0..secret.len() {
            for end in [&secret[..cut], &"x".repeat(cut)] {
                let mut stream = Stream::terminal(vec![secret.into()]);
                let text = format!("a line that is over\nand one that is not {end}");
                let read = stream.push(text.as_bytes());
                assert_eq!(read, text[..text.len() - secret.len() - 4]);
            }
        }
    }

    /// What a person has seen, piece by piece.
    fn watched(secrets: &[String]) -> (Watched, Arc<Mutex<String>>) {
        let seen = Arc::new(Mutex::new(String::new()));
        let screen = seen.clone();
        let show = move |text: &str| crate::util::append_output(&mut screen.lock(), text);
        (Watched::new(secrets.to_vec(), show), seen)
    }

    async fn silence(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_person_sees_whole_lines_and_the_beginning_of_one_after_a_moment() {
        for secrets in [vec![], vec!["fixture-value-123456".to_string()]] {
            let (command, seen) = watched(&secrets);
            command.push(b"Compiling the planner\nLinking the pl");
            assert_eq!(*seen.lock(), "Compiling the planner\n");
            silence(300).await;
            command.push(b"anner\nChecking");
            assert_eq!(*seen.lock(), "Compiling the planner\nLinking the planner\n");
            // The moment is that of this line, not of the one before.
            silence(499).await;
            assert!(!seen.lock().contains("Checking"));
            silence(2).await;
            assert!(seen.lock().ends_with("\nChecking"));
            // One that grows is seen to grow.
            for _ in 0..20 {
                command.push(b".");
                silence(100).await;
            }
            let dots = seen.lock().matches('.').count();
            assert!((15..=20).contains(&dots), "{dots}");
            command.push(b" ok\r\n");
            assert!(seen.lock().ends_with("\nChecking.................... ok\n"));
            command.push(b"last");
            command.finish();
            assert!(seen.lock().ends_with(" ok\nlast"));
            silence(1000).await;
            assert!(seen.lock().ends_with(" ok\nlast"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_secret_cut_by_silence_is_never_seen_wherever_it_is_cut() {
        let key = "--- a key ---\nfirst line of it\nsecond line of it\n--- end ---";
        let sets: [&[&str]; 6] = [
            &["fixture-value-123456"],
            &["caf\u{e9}-\u{1f33b}-value"],
            &["4821"],
            &["fixture-long-value", "long-value", "value-and-more"],
            &["aaaaaaaaaa", "aaab"],
            &[key],
        ];
        for set in sets {
            let secrets: Vec<String> = set.iter().map(|s| s.to_string()).collect();
            for secret in set {
                for text in [
                    format!("before {secret} after\n"),
                    format!("before\n{secret}\nafter {secret}{secret}"),
                    format!("before-{secret}s"),
                ] {
                    let whole = crate::tools::redact_known(&text, &secrets);
                    // Cut once at every byte, and at every byte at once.
                    let cuts = (0..=text.len()).map(|cut| vec![cut]);
                    for cuts in cuts.chain([(0..=text.len()).collect()]) {
                        let (command, seen) = watched(&secrets);
                        let mut from = 0;
                        for cut in cuts {
                            command.push(&text.as_bytes()[from..cut]);
                            from = cut;
                            silence(2000).await;
                            let seen = seen.lock();
                            assert!(whole.starts_with(&**seen), "{text:?} at {cut}: {seen:?}");
                        }
                        command.push(&text.as_bytes()[from..]);
                        command.finish();
                        assert_eq!(*seen.lock(), whole);
                    }
                }
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn only_what_could_begin_a_secret_waits_and_the_word_before_it() {
        let (command, seen) = watched(&["fixture-value-123456".into()]);
        command.push(b"Reading the shelf");
        silence(600).await;
        assert_eq!(*seen.lock(), "Reading the ");
        command.push(b" of the greenhouse");
        silence(600).await;
        assert_eq!(*seen.lock(), "Reading the shelf of the greenhouse");
    }

    #[tokio::test(start_paused = true)]
    async fn a_progress_bar_writes_its_line_anew() {
        let (command, seen) = watched(&["fixture-value-123456".into()]);
        command.push(b"Loading\n");
        // Some begin with the `\r`, some end with it.
        for bar in [b"\r 10%".as_slice(), b"\r 20%", b"\r 30%\r", b" 40%\r"] {
            command.push(bar);
            silence(600).await;
            let now = String::from_utf8_lossy(bar).replace('\r', "");
            assert_eq!(*seen.lock(), format!("Loading\n{now}"));
        }
        // A quick one moves too, without a pause.
        for step in 41..=99 {
            command.push(format!(" {step}%\r").as_bytes());
            assert_eq!(*seen.lock(), format!("Loading\n {step}%"));
        }
        command.push(b"100%\r\nDone\n");
        assert_eq!(*seen.lock(), "Loading\n100%\nDone\n");
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_line_does_not_pile_up() {
        // (Its end always could be the beginning of the secret.)
        for (secret, letter) in [("fixture-value-123456", "x"), ("abcdefgh", "a")] {
            let (command, seen) = watched(&[secret.into()]);
            for _ in 0..64 {
                command.push(letter.repeat(16 * 1024).as_bytes());
                assert!(command.0.lock().stream.pending.len() < LONG_LINE);
                assert!(seen.lock().len() >= 16 * 1024 - 1);
            }
        }
    }

    #[test]
    fn structured_text_including_keys_is_redacted_without_changing_scalars() {
        let secret = "fixture-value-123456";
        let mut details = serde_json::json!({secret: [{"diff": format!(" context {secret}\n-old\n+new"), "n": 7, "ok": true, "empty": null}]});
        value(&mut details, &[secret.into()], false);
        assert!(!details.to_string().contains(secret));
        assert_eq!(details["[REDACTED]"][0]["n"], 7);
        assert_eq!(details["[REDACTED]"][0]["ok"], true);
    }
}
