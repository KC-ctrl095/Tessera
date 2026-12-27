use std::time::{SystemTime, UNIX_EPOCH};

/// Open a regular file inside `root`, retaining the checked descriptor through
/// use. Resolving a link may select a file inside the root, never outside it.
pub fn open_file_in(
    path: &std::path::Path,
    root: &std::path::Path,
) -> std::io::Result<(std::path::PathBuf, std::fs::File)> {
    let opened = crate::tools::file_object::Opened::open_in(path, root)?;
    Ok((opened.path, opened.file))
}

pub(crate) fn edit_distance(a: &str, b: &str) -> usize {
    let mut row: Vec<usize> = (0..=b.chars().count()).collect();
    for (i, x) in a.chars().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, y) in b.chars().enumerate() {
            let previous = row[j + 1];
            row[j + 1] = (diagonal + usize::from(x != y)).min(1 + previous.min(row[j]));
            diagonal = previous;
        }
    }
    row[b.chars().count()]
}

/// The body of an answer, or `None` when it is longer than `most`: a huge or
/// endless one must not exhaust the server's memory.
pub(crate) async fn read_up_to(
    mut resp: reqwest::Response,
    most: usize,
) -> reqwest::Result<Option<Vec<u8>>> {
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if body.len() + chunk.len() > most {
            return Ok(None);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(body))
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Sortable, URL-safe unique id: 10 chars of time + 12 random, Crockford base32.
pub fn new_id() -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let mut out = String::with_capacity(22);
    let mut t = now_ms();
    let mut time_part = [0u8; 10];
    for slot in time_part.iter_mut().rev() {
        *slot = ALPHABET[(t & 31) as usize];
        t >>= 5;
    }
    out.push_str(std::str::from_utf8(&time_part).unwrap());
    for _ in 0..12 {
        out.push(ALPHABET[rand::random_range(0..32)] as char);
    }
    out
}

pub fn random_token(bytes: usize) -> String {
    use base64::Engine;
    let buf: Vec<u8> = (0..bytes).map(|_| rand::random::<u8>()).collect();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(data);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// A value's digest, to recognise it again without keeping it. Equal values
/// have the same one, whatever order their keys came in.
pub fn json_digest(value: &serde_json::Value) -> String {
    struct Hash(sha2::Sha256);
    impl std::io::Write for Hash {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            sha2::Digest::update(&mut self.0, bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut hash = Hash(sha2::Digest::new());
    serde_json::to_writer(&mut hash, value).expect("a value is written");
    crate::guard::hex(&sha2::Digest::finalize(hash.0))
}

/// How long a value is as JSON, without writing it anywhere.
pub fn json_len(value: &impl serde::Serialize) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    let _ = serde_json::to_writer(&mut count, value);
    count.0
}

/// Rough token estimate. Calibrated per session against provider-reported
/// usage (see `context::Calibration`); only needs to be monotone and cheap.
pub fn estimate_tokens(text: &str) -> u64 {
    tokens_in(text.len())
}

/// [`estimate_tokens`] of a value as JSON.
pub fn json_tokens(value: &serde_json::Value) -> u64 {
    tokens_in(json_len(value))
}

fn tokens_in(bytes: usize) -> u64 {
    // ~4 chars/token for prose, denser for code/JSON; bytes/3.6 is a
    // conservative middle that rarely underestimates.
    (bytes as f64 / 3.6).ceil() as u64
}

/// About how many bytes a text of so many estimated tokens has.
pub fn estimated_bytes(tokens: u64) -> u64 {
    (tokens as f64 * 3.6) as u64
}

/// Largest char boundary <= idx.
pub fn floor_char(s: &str, idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    let mut i = idx;
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Smallest char boundary >= idx.
pub fn ceil_char(s: &str, idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    let mut i = idx;
    while !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Adds a piece of what a command prints to what is shown of it, which is the
/// end of it: 48 to 64 KB. One that begins with `\r` writes the line that
/// stands there anew (a progress bar).
pub fn append_output(shown: &mut String, piece: &str) {
    if piece.starts_with('\r') {
        shown.truncate(shown.rfind('\n').map_or(0, |at| at + 1));
    }
    shown.push_str(piece.trim_start_matches('\r'));
    if shown.len() > 64 * 1024 {
        shown.drain(..ceil_char(shown, shown.len() - 48 * 1024));
    }
}

/// How many lines `text.lines()` has, without going to each of them.
pub fn line_count(text: &str) -> usize {
    // (255 bytes at a time: that many fit a counter of one byte, and those
    // the processor adds up sixteen at once.)
    let breaks: usize = (text.as_bytes().chunks(255))
        .map(|some| some.iter().map(|b| u8::from(*b == b'\n')).sum::<u8>() as usize)
        .sum();
    breaks + usize::from(!text.is_empty() && !text.ends_with('\n'))
}

/// Truncate to at most `max` bytes on a char boundary, appending an ellipsis.
pub fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    format!("{}…", &s[..floor_char(s, max)])
}

/// Keep the head and tail of `s` so the result is at most ~`max` bytes.
/// Returns (text, was_truncated).
pub fn head_tail(s: &str, max: usize, head_share: f32) -> (String, bool) {
    if s.len() <= max {
        return (s.to_string(), false);
    }
    let head = floor_char(s, (max as f32 * head_share) as usize);
    let tail_start = ceil_char(s, s.len() - (max - head).min(s.len()));
    let omitted = &s[head..tail_start];
    let lines = line_count(omitted);
    (
        format!(
            "{}\n\n[… {} bytes / {} lines omitted …]\n\n{}",
            &s[..head],
            omitted.len(),
            lines,
            &s[tail_start..]
        ),
        true,
    )
}

/// First line, trimmed and shortened; used for previews and titles.
pub fn one_line(s: &str, max: usize) -> String {
    let line = s
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    truncate(line, max)
}

/// Markdown as plain words on one line, for every preview (lists, bell,
/// phone): no marks, a list's items and a table's first cells one after the
/// other, of code its first line. Nothing repeats `title`, which stands above.
/// It has to happen here: once the lines are gone, nobody can tell a table.
pub fn plain_preview(md: &str, title: &str, max: usize) -> String {
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
    #[derive(Clone, Copy, PartialEq)]
    enum Kind {
        Heading,
        Text,
        Item,
        Code,
    }
    let mut out = String::new();
    let mut before = Kind::Text;
    let mut add = |out: &mut String, words: &mut String, kind: Kind| {
        let line = words.split_whitespace().collect::<Vec<_>>().join(" ");
        words.clear();
        // A line of code that only opens a bracket or a tag says nothing.
        if line.is_empty()
            || line == title
            || kind == Kind::Code && line.starts_with(['{', '[', '<'])
        {
            return;
        }
        if !out.is_empty() {
            out.push_str(match (before, kind) {
                _ if out.ends_with(['.', ',', ':', ';', '!', '?', '…']) => " ",
                (Kind::Item, Kind::Item) => ", ",
                (Kind::Text, Kind::Item | Kind::Code) => ": ",
                _ => ". ",
            });
        }
        out.push_str(&line);
        before = kind;
    };
    let (mut words, mut items, mut code) = (String::new(), 0usize, false);
    // A table's headings stand in only while it has no rows. Of a row, its first cell.
    let (mut head, mut in_head, mut named) = (String::new(), false, false);
    // A preview never needs more of a long note than its start.
    let parser = Parser::new_ext(
        &md[..floor_char(md, 4096)],
        Options::ENABLE_TABLES
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_WIKILINKS,
    );
    for event in parser {
        let text = |items: usize| if items > 0 { Kind::Item } else { Kind::Text };
        match event {
            Event::Text(t) if code => {
                if words.is_empty() {
                    words = t
                        .lines()
                        .find(|l| !l.trim().is_empty())
                        .unwrap_or("")
                        .into();
                }
            }
            Event::Text(t) | Event::Code(t) | Event::InlineHtml(t) => words.push_str(&t),
            Event::SoftBreak | Event::HardBreak => words.push(' '),
            Event::Start(Tag::CodeBlock(_)) => code = true,
            Event::Start(Tag::Item) => items += 1,
            // An item's own words, before the list inside it.
            Event::Start(Tag::List(_)) => add(&mut out, &mut words, text(items)),
            Event::Start(Tag::TableHead) => in_head = true,
            Event::Start(Tag::TableRow) => named = false,
            Event::End(TagEnd::Heading(_)) => add(&mut out, &mut words, Kind::Heading),
            Event::End(TagEnd::Paragraph) => add(&mut out, &mut words, text(items)),
            Event::End(TagEnd::CodeBlock) => {
                code = false;
                add(&mut out, &mut words, Kind::Code);
            }
            Event::End(TagEnd::Item) => {
                add(&mut out, &mut words, Kind::Item);
                items -= 1;
            }
            Event::End(TagEnd::TableHead) => {
                in_head = false;
                head = std::mem::take(&mut words);
                head.truncate(head.trim_end_matches([',', ' ']).len());
            }
            Event::End(TagEnd::TableCell) => {
                if in_head {
                    words.push_str(", ");
                } else if named {
                    words.clear();
                } else if !words.trim().is_empty() {
                    named = true;
                    head.clear();
                    add(&mut out, &mut words, Kind::Item);
                }
            }
            Event::End(TagEnd::Table) => add(&mut out, &mut head, Kind::Item),
            _ => (),
        }
        if out.len() > max {
            break;
        }
    }
    truncate(&out, max)
}

/// The first letter as a capital, for a line that starts with it.
pub fn capital(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// Control characters spelled out (`\r`, `\u{1b}`) instead of acted on, for
/// text a person must see exactly as it is: what an approval would run.
/// Invisible characters that reorder, join or hide text (right-to-left
/// overrides and marks, zero-width spaces) are spelled out too.
pub fn visible_controls(s: &str) -> String {
    spell_out(s, |c| c.is_control() || tessera_proto::hidden::unseen(c))
}

/// The same, keeping line breaks and tabs: a whole command, line by line.
pub fn visible_controls_lines(s: &str) -> String {
    spell_out(s, |c| {
        (c.is_control() || tessera_proto::hidden::unseen(c)) && !matches!(c, '\n' | '\t')
    })
}

/// Ordinary text for a terminal: nothing in it is obeyed, and emoji and
/// scripts keep the joiners and marks they need.
pub fn terminal_text(s: &str) -> String {
    spell_out(s, |c| {
        (c.is_control() || crate::scan::always_hidden(c)) && !matches!(c, '\n' | '\t')
    })
}

fn spell_out(s: &str, spell: impl Fn(char) -> bool) -> String {
    s.chars()
        .map(|c| {
            if spell(c) {
                c.escape_default().to_string()
            } else {
                c.to_string()
            }
        })
        .collect()
}

pub fn expand_home(path: &str) -> std::path::PathBuf {
    // Windows: Git Bash's `/c/Users/…` (what the agent's commands there
    // write) is `C:\Users\…`.
    if cfg!(windows)
        && let Some(p) = crate::platform::git_bash_path(path)
    {
        return std::path::PathBuf::from(p);
    }
    let rest = path
        .strip_prefix("~/")
        .or_else(|| path.strip_prefix("~\\").filter(|_| cfg!(windows)));
    if let Some(rest) = rest {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if path == "~"
        && let Some(home) = dirs::home_dir()
    {
        return home;
    }
    std::path::PathBuf::from(path)
}

/// Addresses other devices on the LAN can use for a server bound to `bind`
/// (none when it only listens on loopback).
pub fn lan_urls(bind: &str) -> Vec<String> {
    let Ok(addr) = bind.parse::<std::net::SocketAddr>() else {
        return Vec::new();
    };
    let ip = if addr.ip().is_unspecified() {
        lan_ip()
    } else {
        Some(addr.ip()).filter(|ip| !ip.is_loopback())
    };
    ip.map(|ip| match ip {
        std::net::IpAddr::V6(v6) => format!("http://[{v6}]:{}", addr.port()),
        v4 => format!("http://{v4}:{}", addr.port()),
    })
    .into_iter()
    .collect()
}

/// Primary LAN address (no packets are sent).
pub fn lan_ip() -> Option<std::net::IpAddr> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    s.local_addr()
        .ok()
        .map(|a| a.ip())
        .filter(|ip| !ip.is_loopback())
}

/// `1.2 MB`-style size.
pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut v = n as f64;
    let mut u = 0;
    while v >= 1024.0 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", UNITS[u])
    }
}

/// Lift this process's open-files limit to the most it may have. Agents,
/// their commands, browsers and every connected device each hold several
/// descriptors, and the usual soft limit (1024) is easy to reach on a busy
/// server; new connections would then be refused. Best effort.
pub fn raise_open_files_limit() {
    #[cfg(unix)]
    // SAFETY: getrlimit/setrlimit on a valid struct for this process.
    unsafe {
        let mut lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) == 0 && lim.rlim_cur < lim.rlim_max {
            lim.rlim_cur = lim.rlim_max;
            libc::setrlimit(libc::RLIMIT_NOFILE, &lim);
        }
    }
}

/// Paths walked one name at a time from an open folder, never through a
/// symbolic link: for files that someone else (an agent's command) can
/// change while Tessera works on them outside that command's sandbox, where
/// a folder swapped for a link would otherwise lead it anywhere.
#[cfg(unix)]
pub mod beneath {
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io::{Error, ErrorKind, Result};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::path::{Component, Path};

    fn cname(name: &OsStr) -> Result<CString> {
        CString::new(name.as_bytes())
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "NUL in name"))
    }

    /// Open `name` in `dir` with `flags` (plus `O_NOFOLLOW | O_CLOEXEC`).
    pub fn open_at(dir: &File, name: &OsStr, flags: i32, mode: u32) -> Result<File> {
        let c = cname(name)?;
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                c.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                mode as libc::c_uint,
            )
        };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    /// An open folder (the path itself is trusted).
    pub fn open_dir(path: &Path) -> Result<File> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
            .open(path)
    }

    /// The folder `rel` (plain names only) beneath `root`, made (mode 0755)
    /// where missing when `create` is set.
    pub fn dir(root: &File, rel: &Path, create: bool) -> Result<File> {
        let mut cur = root.try_clone()?;
        for c in rel.components() {
            let name = match c {
                Component::Normal(n) => n,
                Component::CurDir => continue,
                _ => {
                    return Err(Error::new(
                        ErrorKind::InvalidInput,
                        "not a plain relative path",
                    ));
                }
            };
            if create {
                let c = cname(name)?;
                if unsafe { libc::mkdirat(cur.as_raw_fd(), c.as_ptr(), 0o755) } != 0 {
                    let e = Error::last_os_error();
                    if e.kind() != ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
            }
            cur = open_at(&cur, name, libc::O_DIRECTORY | libc::O_RDONLY, 0)?;
        }
        Ok(cur)
    }

    /// `name` in `dir` without following it: its metadata.
    pub fn lstat_at(dir: &File, name: &OsStr) -> Result<libc::stat> {
        let c = cname(name)?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                c.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(Error::last_os_error());
        }
        Ok(st)
    }

    /// Where the link `name` in `dir` points.
    pub fn read_link_at(dir: &File, name: &OsStr) -> Result<std::ffi::OsString> {
        let c = cname(name)?;
        let mut buf = vec![0u8; 4096];
        let n = unsafe {
            libc::readlinkat(
                dir.as_raw_fd(),
                c.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
            )
        };
        if n < 0 {
            return Err(Error::last_os_error());
        }
        buf.truncate(n as usize);
        Ok(std::ffi::OsString::from_vec(buf))
    }

    /// Make the link `name` in `dir`, pointing to `target`.
    pub fn symlink_at(target: &OsStr, dir: &File, name: &OsStr) -> Result<()> {
        let (t, c) = (cname(target)?, cname(name)?);
        if unsafe { libc::symlinkat(t.as_ptr(), dir.as_raw_fd(), c.as_ptr()) } != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }
}

/// Where Windows keeps what is known of a file's origin: a stream beside its
/// content, which follows it when it is renamed or copied.
fn web_mark(file: &std::path::Path) -> std::path::PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(":Zone.Identifier");
    name.into()
}

/// Mark a file saved from a chat or a web page as browsers do, so that
/// Windows asks before a program in it starts and Office opens it protected.
/// Never in the way of saving: not every drive keeps such marks.
pub fn mark_from_web(file: &std::path::Path) {
    if cfg!(windows)
        && let Err(e) = std::fs::write(web_mark(file), "[ZoneTransfer]\r\nZoneId=3\r\n")
    {
        tracing::debug!("couldn't mark a saved file: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_sort_by_time_and_are_unique() {
        let a = new_id();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = new_id();
        assert!(a < b);
        assert_eq!(a.len(), 22);
    }

    #[test]
    fn lines_are_counted_as_going_through_them_would() {
        for text in [
            "",
            "\n",
            "a",
            "a\n",
            "a\nb",
            "\n\n",
            "a\r\nb\r\n",
            "\r",
            "ä\nö",
        ] {
            assert_eq!(line_count(text), text.lines().count(), "{text:?}");
        }
        // More line breaks in a row than a byte can count.
        for n in [254, 255, 256, 510, 511, 5_000] {
            let text = "\n".repeat(n);
            assert_eq!(line_count(&text), n);
            assert_eq!(line_count(&format!("{text}end")), n + 1);
        }
    }

    #[test]
    fn previews_are_plain_words() {
        for (md, want) in [
            (
                "## Why the lower bed stays wet",
                "Why the lower bed stays wet",
            ),
            (
                "## SQLite session store: done\nSessions now live in `sessions.db`.",
                "SQLite session store: done. Sessions now live in sessions.db.",
            ),
            (
                "- [ ] Passport\n- [x] Charger for the camera\n- [ ] Hat",
                "Passport, Charger for the camera, Hat",
            ),
            (
                "| What | When | How much |\n|---|:-:|--:|\n| Lamp 1 | 7 PM | 12 W |\n| Oven | noon | 2 kW |",
                "Lamp 1, Oven",
            ),
            ("| What | When |\n|---|---|", "What, When"),
            (
                "# Code snippets\n\n## Restart the photos\n\n```sh\ncd ~/gallery\ndocker compose restart\n```\n\nThen look.",
                "Restart the photos. cd ~/gallery. Then look.",
            ),
            (
                "Three things, in this order:\n\n1. Free *some* space\n2. Read [the list](https://example.com)\n   - twice\n\nDone.",
                "Three things, in this order: Free some space, Read the list, twice. Done.",
            ),
            (
                "Take along\n- a hat\n- the ~~old~~ [[Map|map]]\n\n![Our garden](assets/a.png)",
                "Take along: a hat, the old map. Our garden",
            ),
            (
                "```json\n{\n  \"a\": 1\n}\n```\nThe numbers.",
                "The numbers.",
            ),
            (
                "a | b, 5 * 3, snake_case and vector<Widget>",
                "a | b, 5 * 3, snake_case and vector<Widget>",
            ),
            (
                "One line\nand the next\\\nand one",
                "One line and the next and one",
            ),
            ("", ""),
        ] {
            assert_eq!(plain_preview(md, "Code snippets", 140), want, "{md}");
        }
        let long = format!("# T\n\n{}", "word ".repeat(5000));
        let cut = plain_preview(&long, "T", 140);
        assert!(cut.starts_with("word word") && cut.ends_with('…') && cut.len() < 150);
        assert!(plain_preview(&"é".repeat(4000), "", 9).starts_with("éééé"));
    }

    #[test]
    fn head_tail_keeps_ends() {
        let s: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        let (t, cut) = head_tail(&s, 200, 0.3);
        assert!(cut);
        assert!(t.starts_with("line 0"));
        assert!(t.trim_end().ends_with("line 999"));
        assert!(t.contains("omitted"));
    }

    #[test]
    fn controls_are_shown_not_obeyed() {
        assert_eq!(
            visible_controls("rm -rf ~/x\r\x1b[2K ls"),
            "rm -rf ~/x\\r\\u{1b}[2K ls"
        );
        // Text that reorders or hides itself is spelled out too.
        assert_eq!(
            visible_controls("ls \u{202e}txt.exe\u{200b}"),
            "ls \\u{202e}txt.exe\\u{200b}"
        );
        assert_eq!(
            visible_controls_lines("rm a\u{200d}b \u{200f}!\u{61c}\u{ad}\u{2028}x"),
            "rm a\\u{200d}b \\u{200f}!\\u{61c}\\u{ad}\\u{2028}x"
        );
        // Letters without a shape, and signs that only choose one.
        assert_eq!(
            visible_controls("a\u{34f}\u{17b4}\u{2800}\u{fe01} ❤\u{fe0f}"),
            "a\\u{34f}\\u{17b4}\\u{2800}\\u{fe01} ❤\u{fe0f}"
        );
        // Ordinary text keeps what emoji and scripts need.
        let text = "👩\u{200d}💻 می\u{200c}خواهم \u{200f}(א)\n";
        assert_eq!(terminal_text(text), text);
        assert_eq!(terminal_text("a\u{202e}\r"), "a\\u{202e}\\r");
        // A whole command keeps its lines.
        assert_eq!(
            visible_controls_lines("cd x\n\tmake\r\n"),
            "cd x\n\tmake\\r\n"
        );
    }

    #[tokio::test]
    async fn an_answer_is_read_up_to_its_limit() {
        let answer = |n: usize| {
            let parts = std::iter::repeat_n("12345", n).map(Ok::<_, std::io::Error>);
            let body = reqwest::Body::wrap_stream(futures::stream::iter(parts));
            reqwest::Response::from(axum::http::Response::new(body))
        };
        let read = read_up_to(answer(4), 20).await.unwrap();
        assert_eq!(read.unwrap(), b"12345".repeat(4));
        // One without an end stops there, too.
        assert!(read_up_to(answer(usize::MAX), 19).await.unwrap().is_none());
    }

    #[test]
    fn a_file_from_outside_is_marked_as_browsers_do() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("setup.exe");
        std::fs::write(&file, "MZ").unwrap();
        mark_from_web(&file);
        // Elsewhere a stream is only a name with a colon in it: nothing is made there.
        let mark = std::fs::read_to_string(web_mark(&file)).ok();
        let expected = "[ZoneTransfer]\r\nZoneId=3\r\n";
        assert_eq!(mark.as_deref(), cfg!(windows).then_some(expected));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "MZ");
        assert!(
            web_mark(&file)
                .to_string_lossy()
                .ends_with("setup.exe:Zone.Identifier")
        );
        // A drive that keeps no marks, or a file that is gone: nothing happens.
        mark_from_web(&dir.path().join("none").join("a.exe"));
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate("héllo", 2), "h…");
    }
}
