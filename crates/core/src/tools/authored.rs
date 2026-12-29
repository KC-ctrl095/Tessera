//! Assignment guesses for the model's own code. Never use these for tool output.
//! The caller has already removed known values, key blocks, tokens and JWTs.

use regex::{Captures, Regex};
use std::ops::Range;
use std::sync::LazyLock;

use super::exempt;

pub(super) fn assignments(text: &str, assign: &Regex, source: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for caps in assign.captures_iter(text) {
        if let Some(span) = hide(text, &caps, source) {
            // A quoted header can move the replacement past the match, but
            // never off the line. The next match starts on a new line.
            out.push_str(&text[cursor..span.start]);
            out.push_str("[REDACTED]");
            cursor = span.end;
        }
    }
    out.push_str(&text[cursor..]);
    out
}

static KEYWORD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|private[_-]?key|access[_-]?key|client[_-]?secret|auth").unwrap()
});

fn false_friend(name: &str) -> bool {
    let lower = name.to_lowercase();
    let mut rest = lower.as_str();
    let mut reduced = String::new();
    while let Some((before, after)) = rest.split_once("author") {
        reduced.push_str(before);
        if after.starts_with('i') {
            reduced.push_str("author");
        }
        rest = after;
    }
    reduced.push_str(rest);
    !KEYWORD.is_match(&reduced.replace("tokeniz", "").replace("tokenis", ""))
}

fn scheme(s: &str) -> bool {
    ["bearer", "basic", "token"]
        .iter()
        .any(|word| word.eq_ignore_ascii_case(s))
}

fn placeholder(s: &str, quoted: bool) -> bool {
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:(?:<[A-Za-z][A-Za-z0-9_.:-]*>|\{\{[^{}]*\}\})[,;]?|x+|X+|\*+|\.+)$")
            .unwrap()
    });
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\{[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\}[,;]?$").unwrap()
    });
    PLAIN.is_match(s) || (quoted && FIELD.is_match(s))
}

fn nested_name(s: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9_.-]+[:=]$").unwrap());
    NAME.is_match(s) && KEYWORD.is_match(s)
}

fn header_value(after: &str, header: Range<usize>) -> Option<Range<usize>> {
    let mut rest = after.trim_start_matches([' ', '\t']);
    if let Some((word, tail)) = rest.split_once([' ', '\t'])
        && scheme(word)
    {
        rest = tail.trim_start_matches([' ', '\t']);
    }
    let w = rest
        .split(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '`' | '#'))
        .next()
        .unwrap();
    // No following word means this was itself the quoted value.
    if w.is_empty() {
        return Some(header);
    }
    if w.chars().count() < 6 || exempt(w) || placeholder(w, true) || scheme(w) {
        return None;
    }
    let start = header.end + after.len() - rest.len();
    Some(start..start + w.len())
}

const IDENT: &str = r"[A-Za-z_][A-Za-z0-9_]*";
const JOIN: &str = r"(?:\.|::|->|\?\.)";
const TRAILING: &str = r"[,;)\]}]*";

fn path_pattern() -> String {
    format!("{IDENT}(?:{JOIN}{IDENT})*")
}

static CHAIN: LazyLock<Regex> = LazyLock::new(|| {
    let path = path_pattern();
    let int = r"[+-]?[0-9]+";
    let slice = format!("(?:{int})?(?::(?:{int})?){{1,2}}");
    let arg = format!("(?:{path}|{int}|{slice})");
    let link = format!(r"(?:{JOIN}{IDENT}|\((?:{arg})?\)|\[(?:{arg})?\]|\?)");
    Regex::new(&format!(
        r"^[&*!]{{0,2}}({path}){link}*(?:{TRAILING}|[\[(])$"
    ))
    .unwrap()
});

fn same_name(name: &str, v: &str) -> bool {
    static SAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r"^[&*!]{{0,2}}({})\??{TRAILING}$", path_pattern())).unwrap()
    });
    let Some(caps) = SAME.captures(v) else {
        return false;
    };
    let last = caps[1].rsplit(['.', ':', '>']).next().unwrap();
    let normalise = |s: &str| s.to_lowercase().replace(['_', '-'], "");
    normalise(last) == normalise(name.rsplit('.').next().unwrap())
}

fn open_in_run(v: &str) -> bool {
    let mut depth = 0;
    for b in v.bytes() {
        match b {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' if depth == 0 => return false,
            b')' | b']' | b'}' => depth -= 1,
            _ => {}
        }
    }
    depth > 0
}

struct Scan {
    tokens: usize,
    closes_after_space: bool,
}

/// Check nesting and count words and string literals. This is deliberately
/// not a parser. An unfamiliar character outside a string fails the check.
fn scan(rest: &str) -> Option<Scan> {
    if rest.len() > 4096 {
        return None;
    }
    let mut result = Scan {
        tokens: 0,
        closes_after_space: false,
    };
    let space = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let mut stack = Vec::new();
    let mut trailing = false;
    let mut bytes = rest.bytes().enumerate().peekable();
    while let Some((i, b)) = bytes.next() {
        match b {
            b' ' | b'\t' | b',' | b';' => {}
            b'#' if i > 0 && rest.as_bytes()[i - 1].is_ascii_whitespace() => break,
            b'/' if bytes.peek().is_some_and(|(_, c)| *c == b'/') => break,
            b')' | b']' | b'}' => match stack.pop() {
                None => trailing = true,
                Some((close, at)) if close == b => {
                    result.closes_after_space |= at < space && space < i
                }
                _ => return None,
            },
            _ if trailing => return None,
            b'(' => stack.push((b')', i)),
            b'[' => stack.push((b']', i)),
            b'{' => stack.push((b'}', i)),
            b'\'' | b'"' | b'`' => {
                loop {
                    let (_, c) = bytes.next()?;
                    if c == b {
                        break;
                    }
                    if c == b'\\' {
                        bytes.next()?;
                    }
                }
                result.tokens += 1;
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' => {
                while bytes
                    .next_if(|(_, c)| c.is_ascii_alphanumeric() || *c == b'_')
                    .is_some()
                {}
                result.tokens += 1;
            }
            _ if b".:=+-*/%!&|?<>".contains(&b) => {}
            _ => return None,
        }
    }
    Some(result)
}

fn continuation(before_name: &str, after: &str, next: &str) -> bool {
    let comment = after.trim_start_matches([' ', '\t']);
    if !after.is_empty()
        && (after == comment || !(comment.starts_with('#') || comment.starts_with("//")))
    {
        return false;
    }
    let indent = |line: &str| line.len() - line.trim_start_matches([' ', '\t']).len();
    let line = before_name.rsplit('\n').next().unwrap();
    !next.trim().is_empty() && indent(next) > indent(line)
}

/// Return the exact byte range to hide. The order matters, in particular
/// quoted data comes before source files, and config names before calls.
fn hide(text: &str, caps: &Captures<'_>, source: bool) -> Option<Range<usize>> {
    static DATA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r"^(?:[+-]?[0-9][0-9_]*(?:\.[0-9]+)?|(?i-u:true|false|null|none|nil|undefined)){TRAILING}$")).unwrap()
    });
    static CAPS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z_][A-Z0-9_]*$").unwrap());
    static START: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:[&*!]{0,2}[A-Za-z_]|[(\[{])").unwrap());
    static LOWER: LazyLock<Regex> = LazyLock::new(|| {
        let word = r"[a-z_][a-z0-9_]*";
        let path = format!(r"{word}(?:\.{word})*");
        Regex::new(&format!(
            r"^{word}(?:\({path}\)|\[(?:{path}|[0-9]+)\]){TRAILING}$"
        ))
        .unwrap()
    });

    let run = caps.get(3).unwrap();
    let v = run.as_str();
    if exempt(v) {
        return None;
    }
    let prefix = &caps[1];
    let through_sep = prefix.trim_end();
    let before = &through_sep[..through_sep.len() - 1];
    let spaced = through_sep.ends_with('=')
        && before.ends_with([' ', '\t'])
        && prefix[through_sep.len()..].starts_with([' ', '\t']);
    let mut name = before.trim();
    if let Some((word, tail)) = name.split_once(char::is_whitespace)
        && word.eq_ignore_ascii_case("export")
    {
        name = tail.trim_start();
    }
    let before_name = &before[..before.trim_end().len() - name.len()];
    let name = name.trim_matches(['\'', '"']);
    let group = &caps[2];
    let quoted = !group.is_empty() || v.starts_with('`');
    let bare = v.strip_prefix('`').unwrap_or(v);
    if false_friend(name) || scheme(bare) || placeholder(bare, quoted) {
        return None;
    }

    let mut lines = text[run.start()..].lines();
    let rest = lines.next().unwrap();
    let after = &rest[v.len()..];
    if (group.contains(['\'', '"']) || v.starts_with('`')) && nested_name(bare) {
        return header_value(after, run.range());
    }
    if quoted {
        return Some(run.range());
    }
    // A number or a constant, or code in a source file.
    if DATA.is_match(v) || source {
        return None;
    }
    // A variable of a shell or an env file.
    if !spaced && CAPS.is_match(name) {
        return Some(run.range());
    }

    if let Some(chain) = CHAIN.captures(v) {
        if v.ends_with(['(', '[']) {
            // A call or an index that starts with a string.
            if after.starts_with(['\'', '"', '`']) && scan(rest).is_some() {
                return None;
            }
        } else if v.contains("()") || (v.contains(['(', '[']) && chain[1].contains(['.', ':', '>']))
        {
            // A call without arguments, or a call or an index on a path.
            return None;
        }
    }
    if START.is_match(v)
        && open_in_run(v)
        && let Some(scan) = scan(rest)
    {
        // An expression with spaces inside its brackets.
        if scan.closes_after_space && scan.tokens >= 2 {
            return None;
        }
        // An expression that goes on in the next line.
        if v.ends_with(['(', '[', '{', ','])
            && continuation(before_name, after, lines.next().unwrap_or_default())
        {
            return None;
        }
    }
    // A plain call or index beside a spaced sign, or a value called like its name.
    if (spaced && LOWER.is_match(v)) || same_name(name, v) {
        return None;
    }
    Some(run.range())
}

#[cfg(test)]
mod tests;
