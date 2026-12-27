//! Passwords people type in ordinary sentences: "the router password is …",
//! "WLAN-Passwort: …", "camera login is anna / …", "the code for the gate is
//! …". [`find_typed`] takes a value only where the words around it say what it
//! is and it looks like one. Anything less certain stays as typed: a sentence
//! that merely talks about passwords must never lose a word.
//!
//! The apps go by the same rules for a message the server hasn't taken yet
//! (`apps/tessera/ui/src/lib/typedSecrets.ts`). Both read their word lists
//! from `typed-secrets.json` and are tested with the same sentences
//! (`tests/fixtures/typed-secrets.json`): change them together.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;

/// A password, PIN, code or key typed in a sentence.
#[derive(Debug, Clone, PartialEq)]
pub struct Typed {
    /// What makes room for the variable: the value and the quotes around it.
    pub start: usize,
    pub end: usize,
    pub value: String,
    /// What it is, for people: "Router password".
    pub what: String,
    /// What it is kept as: `ROUTER` (a login) or `GATE_CODE`.
    pub name: String,
    /// A password is kept as a login, with its username when the text has it.
    pub login: bool,
    pub user: Option<String>,
}

struct Rules {
    lists: HashMap<String, HashSet<String>>,
    spelled: HashMap<String, String>,
    shapes: HashMap<String, Shape>,
    /// How many letters a word of a shape has at most. (A pattern that counts
    /// them itself takes megabytes: it holds every letter there is, each time.)
    longest: HashMap<String, usize>,
}

/// A pattern, made when a word first needs it: that takes longer than all else
/// a short message goes through, and few of them need more than one or two.
struct Shape {
    pattern: String,
    made: OnceLock<Regex>,
}

impl Shape {
    fn re(&self) -> &Regex {
        #[cfg(test)]
        ASKED.with(|n| n.set(n.get() + 1));
        self.made
            .get_or_init(|| Regex::new(&self.pattern).expect("a shape"))
    }
}

#[cfg(test)]
thread_local! {
    /// How often a pattern was needed.
    static ASKED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| {
        let file: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../apps/tessera/ui/src/lib/typed-secrets.json"
        ))
        .expect("typed-secrets.json");
        let texts = |v: &serde_json::Value| -> Vec<(String, String)> {
            v.as_object()
                .into_iter()
                .flatten()
                .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                .collect()
        };
        let lists: HashMap<String, HashSet<String>> = texts(&file["words"])
            .into_iter()
            .map(|(k, v)| (k, v.split(' ').map(str::to_string).collect()))
            .collect();
        let units = file["words"]["unit"]
            .as_str()
            .unwrap_or_default()
            .replace(' ', "|");
        Rules {
            shapes: texts(&file["shapes"])
                .into_iter()
                .map(|(k, v)| {
                    // (A digit is one of ten here, as it is in the apps.)
                    let re = v.replace("UNIT", &units).replace(r"\d", "[0-9]");
                    let shape = Shape {
                        pattern: format!("(?i){re}"),
                        made: OnceLock::new(),
                    };
                    (k, shape)
                })
                .collect(),
            spelled: texts(&file["spelled"]).into_iter().collect(),
            longest: serde_json::from_value(file["longest"].clone()).expect("numbers"),
            lists,
        }
    })
}

fn is(list: &str, word: &str) -> bool {
    rules().lists[list].contains(word)
}

fn shaped(shape: &str, word: &str) -> bool {
    let rules = rules();
    let most = rules.longest.get(shape);
    most.is_none_or(|most| word.chars().count() <= *most) && rules.shapes[shape].re().is_match(word)
}

/// Whether a run of characters has one of the signs `lead` ends with.
fn leads(run: &str) -> bool {
    run.contains([':', '=', '→']) || run.contains("->")
}

/// Whether a line has one of the characters every `codeline` has.
fn coded(row: &str) -> bool {
    row.contains([';', '{', '}', '=', '<', '>', '('])
}

/// Whether a text has both signs of a `url` with a login in it.
fn logs_in(text: &str) -> bool {
    text.contains("://") && text.contains('@')
}

/// Quotes, brackets and Markdown marks before a word, and after it.
const OPEN: &str = "\"'“”„«»‘’`*([{<";
const CLOSE: &str = "\"'“”„«»‘’`*)]}>.,;!?…";
/// Signs that stand between a name and its value.
const SIGNS: [&str; 10] = [":", "=", "->", "=>", "→", "-", "–", "—", "/", "|"];

fn dash(sign: &str) -> bool {
    matches!(sign, "-" | "–" | "—")
}

struct Word<'a> {
    /// The run of characters it stands in, punctuation and all.
    start: usize,
    end: usize,
    /// Where the word itself starts.
    at: usize,
    word: &'a str,
    low: String,
    /// One of [`SIGNS`].
    sign: bool,
    /// What ends after it: 1 a clause (a comma, a bracket), 2 a sentence.
    stop: u8,
    line: usize,
    /// In a code block or a line of code: nothing is taken from there.
    code: bool,
}

/// `text` as words and signs. "pw:value" and "PASSWORD=value" are a word, a
/// sign and a value; an address like "https://…" stays whole.
fn words(text: &str) -> Vec<Word<'_>> {
    let lead = &rules().shapes["lead"];
    let mut out = Vec::new();
    let (mut from, mut fenced) = (0, false);
    for (line, row) in text.split('\n').enumerate() {
        let fence = row.trim_start().starts_with("```");
        fenced ^= fence;
        let code = fenced || fence || (coded(row) && shaped("codeline", row));
        let mut run: Option<usize> = None;
        for (i, c) in row.char_indices().chain([(row.len(), ' ')]) {
            if !c.is_whitespace() {
                run.get_or_insert(i);
                continue;
            }
            let Some(s) = run.take() else { continue };
            let (mut start, end) = (from + s, from + i);
            if leads(&text[start..end])
                && let Some(m) = lead.re().captures(&text[start..end])
            {
                let (word, sign) = (m.get(1).expect("a word"), m.get(2).expect("a sign"));
                let low = word.as_str().to_lowercase();
                if start + sign.end() == end || tells(&low) {
                    out.push(Word {
                        start,
                        end: start + sign.start(),
                        at: start + word.start(),
                        word: word.as_str(),
                        low,
                        sign: false,
                        stop: 0,
                        line,
                        code,
                    });
                    let at = start + sign.start();
                    start += sign.end();
                    out.push(plain(text, at, start, line, code));
                }
            }
            if start < end {
                out.push(plain(text, start, end, line, code));
            }
        }
        from += row.len() + 1;
    }
    out
}

fn plain(text: &str, start: usize, end: usize, line: usize, code: bool) -> Word<'_> {
    let raw = &text[start..end];
    let sign = SIGNS.contains(&raw);
    let rest = raw.trim_start_matches(|c| OPEN.contains(c));
    let word = if sign {
        raw
    } else {
        rest.trim_end_matches(|c| CLOSE.contains(c))
    };
    let at = if sign { start } else { end - rest.len() };
    let tail = &text[at + word.len()..end];
    Word {
        start,
        end,
        at,
        word,
        low: word.to_lowercase(),
        sign,
        stop: if tail.contains(['.', '!', '?', '…']) {
            2
        } else {
            tail.contains([',', ';', ')', ']']) as u8
        },
        line,
        code,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Password,
    Pin,
    Code,
    Key,
}

/// What `low` says stands next to it, alone or as the end of a longer word.
fn kind_of(low: &str) -> Option<(Kind, &'static str)> {
    Some(match low {
        _ if is("password", low) => (Kind::Password, "password"),
        "puk" => (Kind::Pin, "PUK"),
        _ if is("pin", low) => (Kind::Pin, "PIN"),
        "passcode" => (Kind::Code, "passcode"),
        _ if is("code", low) => (Kind::Code, "code"),
        "key" | "schlüssel" => (Kind::Key, "key"),
        "token" => (Kind::Key, "token"),
        "secret" => (Kind::Key, "secret"),
        _ => return None,
    })
}

/// A word like "password", "WLAN-Passwort", "DB_PASSWORD" or "Routerpasswort":
/// what it says, and the words it carries in front.
fn keyword(word: &str) -> Option<(Kind, &'static str, Vec<String>)> {
    if let Some((k, what)) = kind_of(&word.to_lowercase()) {
        return Some((k, what, Vec::new()));
    }
    let parts: Vec<&str> = word.split(['-', '_']).filter(|p| !p.is_empty()).collect();
    if let Some((last, head)) = parts.split_last()
        && !head.is_empty()
        && !word.starts_with("--")
        && let Some((k, what)) = kind_of(&last.to_lowercase())
    {
        return Some((k, what, head.iter().map(|p| p.to_string()).collect()));
    }
    let low = word.to_lowercase();
    for end in ["passwort", "kennwort", "code"] {
        if low.len() == word.len()
            && let Some(head) = low.strip_suffix(end)
            && !head.is_empty()
            && (end != "code" || is("place", head))
        {
            let (k, what) = kind_of(end)?;
            return Some((k, what, vec![word[..head.len()].to_string()]));
        }
    }
    None
}

/// Whether a word in front of ":" or "=" may have its value right behind it.
fn tells(low: &str) -> bool {
    low == "pass" || is("user", low) || is("login", low) || keyword(low).is_some()
}

/// A word a thing can be called by: "garden", "NAS", "FritzBox".
fn names(w: &Word) -> bool {
    let word = w.low.trim_end_matches("'s").trim_end_matches("’s");
    !w.sign
        && !w.code
        && shaped("name", word)
        && !["stop", "own", "be", "link", "still"]
            .iter()
            .any(|l| is(l, word))
        && keyword(w.word).is_none()
        // A password next to a password must not become its name.
        && !(word.chars().count() >= 8 && mixed(w.word))
}

/// "account" and "login" in "the camera login password": no name, but part of one.
fn account(w: &Word) -> bool {
    !w.sign && !is("mail", &w.low) && (is("login", &w.low) || is("user", &w.low))
}

/// Letters with digits among them.
fn mixed(word: &str) -> bool {
    word.chars().any(char::is_alphabetic) && word.chars().any(|c| c.is_ascii_digit())
}

/// The words right before `i` that name a thing ("guest network" of "the guest
/// network password"), and where they start.
fn named(ws: &[Word], i: usize) -> (Vec<String>, usize) {
    let before = |j: usize| {
        j.checked_sub(1)
            .map(|j| &ws[j])
            .filter(|w| w.stop == 0 && w.line == ws[i].line)
    };
    let mut to = i;
    while i - to < 4 && before(to).is_some_and(account) {
        to -= 1;
    }
    let mut from = to;
    while before(from).is_some_and(names) {
        from -= 1;
        // Too long for a name: the word next to it alone.
        if to - from > 3 {
            from = to - 1;
            break;
        }
    }
    // "user anna password …": anna is no name for the password.
    let mut j = from;
    while before(j).is_some_and(|w| w.sign || is("be", &w.low)) {
        j -= 1;
    }
    if from < to && before(j).is_some_and(|w| is("user", &w.low)) {
        return (Vec::new(), from);
    }
    (called(&ws[from..to]), from)
}

fn called(ws: &[Word]) -> Vec<String> {
    let mut out: Vec<String> = ws.iter().map(|w| w.word.to_string()).collect();
    if let Some(last) = out.last_mut() {
        for end in ["'s", "’s"] {
            if let Some(cut) = last.strip_suffix(end) {
                *last = cut.to_string();
            }
        }
    }
    out
}

/// "for the garden pump" at `i`: what it names, whose account, and where the
/// sentence goes on.
struct Phrase {
    names: Vec<String>,
    user: Option<String>,
    next: usize,
}

fn phrase(ws: &[Word], i: usize) -> Option<Phrase> {
    let link = ws.get(i)?;
    if link.sign || link.stop > 0 || !is("link", &link.low) {
        return None;
    }
    let here = |j: usize| ws.get(j).filter(|w| w.line == link.line && !w.code);
    let mut next = i + 1;
    while here(next).is_some_and(|w| is("own", &w.low) && w.stop == 0) {
        next += 1;
    }
    let first = next;
    let (mut out, mut user) = (Vec::new(), None);
    while next - first < 4
        && let Some(w) = here(next)
    {
        if let Some(host) = host(&w.low) {
            out.extend(host);
        } else if names(w) {
            out.extend(called(&ws[next..=next]));
        } else if w.low.contains('@') && !w.sign {
            user = Some(w.word.to_string());
        } else {
            break;
        }
        next += 1;
        if w.stop > 0 {
            break;
        }
    }
    // "for the admin account"
    while ws[next - 1].stop == 0 && here(next).is_some_and(account) {
        next += 1;
    }
    (next > first).then_some(Phrase {
        names: out,
        user,
        next,
    })
}

/// What an address is called: `nas` of `https://nas.local/login`; nothing for
/// `192.168.1.1`, `None` for what isn't an address.
fn host(low: &str) -> Option<Option<String>> {
    let bare = low.split("://").last()?.split(['/', ':']).next()?;
    if !shaped("host", bare) {
        return None;
    }
    let parts: Vec<&str> = bare.split('.').collect();
    let main = parts[parts.len().saturating_sub(2)];
    Some((!main.chars().all(|c| c.is_ascii_digit())).then(|| main.to_string()))
}

/// How a value is tied to the word that says what it is.
#[derive(Clone, Copy, PartialEq)]
enum How {
    /// "is", ":", "=": nothing else can be meant.
    Is,
    /// A dash, "to", "as", or nothing between them: only what looks strong.
    Loose,
}

/// What stands between a keyword and its value from `i` on ("is now", ":"),
/// and where the value starts. `change`: "change the password … to".
fn tie(ws: &[Word], i: usize, change: bool) -> (usize, How) {
    let (mut at, mut how, mut to) = (i, How::Loose, false);
    while at < ws.len() && at < i + 6 {
        let w = &ws[at];
        if (w.sign && !dash(&w.low) && !matches!(w.low.as_str(), "/" | "|"))
            || (!w.sign && is("be", &w.low))
        {
            how = How::Is;
        } else if how == How::Loose
            && !to
            && is("to", &w.low)
            && (change || (at > i && is("still", &ws[at - 1].low)))
        {
            to = true;
        } else if !(w.sign && dash(&w.low) && at == i)
            && !(is("still", &w.low)
                && (how == How::Is
                    || (at == i && !is("to", &w.low))
                    || ws
                        .get(at + 1)
                        .is_some_and(|n| is("be", &n.low) || is("to", &n.low))))
        {
            break;
        }
        at += 1;
        if w.stop > 0 {
            break;
        }
    }
    (at, how)
}

struct Value {
    start: usize,
    end: usize,
    value: String,
    quoted: bool,
    /// The word after it.
    next: usize,
}

fn closing(open: char) -> &'static str {
    match open {
        '"' => "\"",
        '\'' => "'",
        '`' => "`",
        '“' | '”' => "”“",
        '„' => "“”\"",
        '«' => "»",
        '»' => "«",
        '‘' | '’' => "’‘",
        _ => "",
    }
}

/// The value that starts at word `i`: what stands in quotes, or the run of
/// characters without the punctuation that belongs to the sentence.
fn value_at(text: &str, ws: &[Word], i: usize) -> Option<Value> {
    let w = ws.get(i).filter(|w| !w.sign && !w.code)?;
    let after = |end: usize| {
        i + ws[i..]
            .iter()
            .position(|w| w.start >= end)
            .unwrap_or(ws.len() - i)
    };
    // (A quoted value has at most 64 characters: what follows further on
    // doesn't matter.)
    let near = &text[w.start..];
    let near = &near[..near.char_indices().nth(80).map_or(near.len(), |(j, _)| j)];
    let row = near.split('\n').next().unwrap_or_default();
    let bold = if row.starts_with("**") { "**" } else { "" };
    let inside = &row[bold.len()..];
    if let Some(open) = inside.chars().next() {
        let marks = closing(open);
        let from = if marks.is_empty() { 0 } else { open.len_utf8() };
        let end = if marks.is_empty() {
            (!bold.is_empty()).then(|| inside.find(bold)).flatten()
        } else {
            inside[from..]
                .char_indices()
                .find(|(j, c)| {
                    let next = inside[from + j + c.len_utf8()..].chars().next();
                    marks.contains(*c) && !next.is_some_and(char::is_alphanumeric)
                })
                .map(|(j, _)| from + j)
        };
        if let Some(end) = end {
            let value = inside[from..end].trim();
            let shut = inside[end..].chars().next().map_or(0, char::len_utf8);
            let mut stop = w.start + bold.len() + end + if marks.is_empty() { 0 } else { shut };
            if !bold.is_empty() && text[stop..].starts_with(bold) {
                stop += bold.len();
            }
            if !value.is_empty() && value.chars().count() <= 64 {
                return Some(Value {
                    start: w.start,
                    end: stop,
                    value: value.to_string(),
                    quoted: true,
                    next: after(stop),
                });
            }
        }
    }
    // A Wi-Fi key as routers print it: groups of four digits.
    let four = |w: &&Word| w.word.len() == 4 && w.word.chars().all(|c| c.is_ascii_digit());
    let groups = ws[i..]
        .iter()
        .take(8)
        .take_while(|g| four(g) && g.line == w.line)
        .count();
    if groups >= 4 {
        let last = &ws[i + groups - 1];
        return Some(Value {
            start: w.at,
            end: last.at + last.word.len(),
            value: ws[i..i + groups].iter().map(|g| g.word).collect(),
            quoted: false,
            next: i + groups,
        });
    }
    let (start, end) = trimmed(text, w.start, w.end)?;
    Some(Value {
        start,
        end,
        value: text[start..end].to_string(),
        quoted: false,
        next: i + 1,
    })
}

/// A run of characters without the sentence's own punctuation. One exclamation
/// mark stays when the rest already looks like a password: many end with one.
fn trimmed(text: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let raw = &text[start..end];
    if raw.chars().count() > 4096 {
        return None;
    }
    let mut v = raw.trim_start_matches(['"', '\'', '“', '„', '«', '‘', '`', '*', '(']);
    let start = end - v.len();
    while let Some(c) = v.chars().last() {
        let rest = &v[..v.len() - c.len_utf8()];
        let opens = |o: char| rest.contains(o);
        let off = match c {
            '!' => raw.ends_with("!!") || rest.ends_with('!') || !opaque(rest),
            ')' => !opens('('),
            ']' => !opens('['),
            '}' => !opens('{'),
            '>' => !opens('<'),
            _ => ".,;:?…\"'“”«»‘’`*".contains(c),
        };
        if !off {
            break;
        }
        v = rest;
    }
    (!v.is_empty()).then_some((start, start + v.len()))
}

/// The value that ends right before word `i`.
fn value_before(text: &str, ws: &[Word], i: usize) -> Option<Value> {
    let last = i.checked_sub(1)?;
    if ws[last].line != ws[i].line || ws[last].stop > 0 {
        return None;
    }
    (last.saturating_sub(7)..=last)
        .filter(|&j| ws[j].line == ws[i].line && (j == last || ws[j].at > ws[j].start))
        .find_map(|j| value_at(text, ws, j).filter(|v| v.next == i))
}

/// Signs that make a password of plain letters: not what words, options and
/// alternatives are joined with ("yes|no", "and/or").
fn sign(c: char) -> bool {
    "!@#$%^*?+~§€£".contains(c)
}

/// Letters with digits or signs among them.
fn opaque(v: &str) -> bool {
    let digits = v.chars().filter(char::is_ascii_digit).count();
    let signs = v.chars().any(sign);
    if v.chars().any(char::is_alphabetic) {
        digits > 0 || signs
    } else {
        digits >= 3 && signs
    }
}

/// Opaque enough to be a password although nothing says "is" or ":".
fn strong(v: &str) -> bool {
    let digits = v.chars().filter(char::is_ascii_digit).count();
    v.chars().count() >= 8
        && v.chars().any(char::is_alphabetic)
        && digits > 0
        && (v.chars().any(sign)
            || digits > 2
            || v.chars().any(char::is_uppercase) && v.chars().any(char::is_lowercase))
        && !ticket(v)
}

/// "ABC-1234"
fn ticket(v: &str) -> bool {
    v.split_once('-').is_some_and(|(a, b)| {
        a.chars().all(|c| c.is_ascii_uppercase()) && b.chars().all(|c| c.is_ascii_digit())
    })
}

/// Numbers that stand everywhere: a year, a port, 1234, 0000, 5000. Hiding one
/// of them would take it out of everything commands print.
pub(crate) fn everyday(digits: &str) -> bool {
    let d = digits.as_bytes();
    let steps = |by: i16| d.windows(2).all(|w| w[1] as i16 - w[0] as i16 == by);
    steps(0)
        || steps(1)
        || steps(-1)
        || digits.ends_with("000")
        || is("port", digits)
        || (matches!(d.len(), 4 | 8) && (digits.starts_with("19") || digits.starts_with("20")))
}

/// Whether a field says where or when something is and not how to get in: a
/// host, an address without a login in it, a version, a date, "us-east-1".
pub(crate) fn setting(field: &str, v: &str) -> bool {
    let (low, n) = (v.to_lowercase(), v.chars().count());
    // (A long key may hold slashes like a path.)
    let opens = (n >= 32 && v != low) || logs_in(v) || field == "pass" || keyword(field).is_some();
    let place = |s: &&str| shaped(s, &low);
    let places = ["address", "host", "version", "date"];
    !opens && (places.iter().any(place) || (n < 16 && !strong(v)))
}

/// Whether `v` can be what the words say it is.
fn fits(kind: Kind, how: How, v: &Value, ws: &[Word]) -> bool {
    let (text, low) = (v.value.as_str(), v.value.to_lowercase());
    let n = text.chars().count();
    let digits = text.chars().all(|c| c.is_ascii_digit());
    // A long key may hold slashes like a path.
    let path = !(kind == Kind::Key && n >= 32 && text != low);
    if is("common", &low)
        || ["code", "blank", "version", "date", "tech", "amount"]
            .iter()
            .any(|s| shaped(s, &low))
        || (path && shaped("address", &low))
        // The name of a setting: "db_password_2".
        || low.split(['-', '_', '.', '=']).any(|p| p == "pass" || kind_of(p).is_some())
    {
        return false;
    }
    // "123456 characters", "4471 mm"
    let counted = digits
        && ws[v.next - 1].stop == 0
        && ws
            .get(v.next)
            .is_some_and(|w| w.line == ws[v.next - 1].line && is("unit", &w.low));
    if counted {
        return false;
    }
    match kind {
        Kind::Pin => digits && (4..=10).contains(&n) && !everyday(text),
        Kind::Code => {
            let number: String = text.chars().filter(char::is_ascii_digit).collect();
            shaped("keypad", &low) && number.len() >= 4 && !everyday(&number)
        }
        Kind::Key => {
            let class: Vec<bool> = text
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .map(|c| c.is_ascii_digit())
                .collect();
            let changes = class.windows(2).filter(|w| w[0] != w[1]).count();
            how == How::Is
                && shaped("opaque", text)
                && changes >= 3
                && class.iter().filter(|d| **d).count() >= 3
        }
        Kind::Password if n > 64 || n < if v.quoted { 4 } else { 6 } => false,
        Kind::Password if how == How::Loose => strong(text) || (v.quoted && opaque(text)),
        // "at least 8 characters" in quotes says something, too.
        Kind::Password if v.quoted && (!opaque(text) || text.contains(' ')) => {
            !digits && !says(&low)
        }
        Kind::Password => {
            opaque(text)
                || (digits && !everyday(text))
                // correct-horse-battery-staple
                || (text.split('-').count() > 3
                    && text
                        .split('-')
                        .all(|p| p.chars().count() > 3 && p.chars().all(char::is_alphabetic)))
        }
    }
}

/// Quoted words that say something about a password instead of being one:
/// "required", "too short".
fn says(low: &str) -> bool {
    let mut words = low.split_whitespace();
    let first = words.next().unwrap_or_default();
    ["state", "stop", "own", "link"]
        .iter()
        .any(|l| is(l, first))
        || words.any(|w| is("state", w) || is("unit", w))
}

struct Key {
    kind: Kind,
    what: &'static str,
    names: Vec<String>,
    /// The first word of its name, or the keyword itself.
    from: usize,
    /// The keyword's last word.
    to: usize,
    /// "PIN code", which is also what India calls a postal code.
    postal: bool,
    /// "the password's …": the "is" is in the word.
    tied: bool,
}

fn key_at(ws: &[Word], i: usize) -> Option<Key> {
    let w = &ws[i];
    if w.sign || w.code {
        return None;
    }
    let word = w.word.trim_end_matches("'s").trim_end_matches("’s");
    let tied = word.len() < w.word.len();
    let next = |n: usize| ws.get(i + n).map_or("", |w| w.low.as_str());
    let (mut k, mut what, head, to) = if w.low == "mot" && next(1) == "de" && next(2) == "passe" {
        (Kind::Password, "password", Vec::new(), i + 2)
    } else if w.low == "pass" && matches!(next(1), ":" | "=") {
        (Kind::Password, "password", Vec::new(), i)
    } else {
        let (k, what, head) = keyword(word)?;
        (k, what, head, i)
    };
    // "the PIN code"
    let pin = k == Kind::Code && i > 0 && ws[i - 1].stop == 0 && is("pin", &ws[i - 1].low);
    if pin {
        (k, what) = (Kind::Pin, "PIN");
    }
    let (mut names, from) = named(ws, i - pin as usize);
    names.extend(head);
    let any = |list: &str| names.iter().any(|n| is(list, &n.to_lowercase()));
    if any("once") || (k == Kind::Key && any("public")) {
        return None;
    }
    let postal = pin || matches!(w.low.as_str(), "pincode" | "pin-code");
    if k == Kind::Key && any("wifi") {
        (k, what) = (Kind::Password, "password");
    }
    // "the label for the password": what follows is about the label.
    let mut j = from;
    while j > 0 && is("own", &ws[j - 1].low) {
        j -= 1;
    }
    if j > 1 && is("link", &ws[j - 1].low) && is("noun", &ws[j - 2].low) {
        return None;
    }
    Some(Key {
        kind: k,
        what,
        names,
        from,
        to,
        postal,
        tied,
    })
}

/// A code is a secret when it opens something: a gate, an alarm, a phone.
/// "Error code", "zip code" and "promo code" are none.
fn opens(key: &Key, names: &[String], value: &str) -> bool {
    let is_in = |l: &str, n: &String| is(l, &n.to_lowercase());
    let place = names.iter().any(|n| is_in("place", n));
    let own = key.names.last();
    match key.kind {
        Kind::Code => place && own.is_none_or(|n| is_in("place", n) || is_in("entry", n)),
        _ => place || !(key.postal && value.len() == 6),
    }
}

struct Hit {
    value: Value,
    kind: Kind,
    what: &'static str,
    names: Vec<String>,
    user: Option<String>,
    /// The words it was found by start here.
    from: usize,
}

/// Whether the sentence can end before word `i`.
fn ends(ws: &[Word], i: usize) -> bool {
    ws.get(i).is_none_or(|w| {
        w.line != ws[i - 1].line
            || ws[i - 1].stop > 0
            || w.sign
            || is("join", &w.low)
            || is("link", &w.low)
    })
}

/// The first word of a value on a line of its own.
fn alone(ws: &[Word], v: &Value) -> bool {
    ws.get(v.next).is_none_or(|w| w.line != ws[v.next - 1].line)
}

/// "change", "set", "reset" before word `i` in the same sentence.
fn changes(ws: &[Word], i: usize) -> bool {
    ws[..i]
        .iter()
        .rev()
        .take(8)
        .take_while(|w| w.stop < 2 && w.line == ws[i].line)
        .any(|w| is("change", &w.low))
}

/// "router password is VALUE", "password for the router: VALUE", "change the
/// router password to VALUE", "router password VALUE".
fn forward(text: &str, ws: &[Word], key: &Key) -> Option<Hit> {
    let last = &ws[key.to];
    let mut at = key.to + 1;
    let next = ws.get(at)?;
    // "Password manager", "password rules", or the sentence is over.
    if !next.sign && next.line == last.line && (last.stop == 2 || is("noun", &next.low)) {
        return None;
    }
    let change = changes(ws, key.from);
    let (mut names, mut user) = (Vec::new(), None);
    for _ in 0..2 {
        let stay = ws.get(at).is_none_or(|w| {
            w.line != last.line
                || ws[at - 1].stop > 0
                || !is("link", &w.low)
                || (change && is("to", &w.low))
        });
        if stay {
            break;
        }
        let Some(p) = phrase(ws, at) else { break };
        if names.is_empty() {
            names = p.names;
        }
        user = user.or(p.user);
        at = p.next;
    }
    names.extend(key.names.iter().cloned());
    let (v, how) = tie(ws, at, change);
    let how = if key.tied && at == key.to + 1 {
        How::Is
    } else {
        how
    };
    let gap = ws.get(v)?.line - ws[v - 1].line;
    let value = value_at(text, ws, v)?;
    let to = value.quoted && is("to", &ws[v - 1].low);
    let how = if to { How::Is } else { how };
    // On the next line only after ":" or "is", and nothing else there.
    let open = ws[v - 1].stop == 0 && (ws[v - 1].sign || is("be", &ws[v - 1].low));
    if gap > 0 && !(open && how == How::Is && gap < 3 && alone(ws, &value)) {
        return None;
    }
    if names.is_empty() {
        names = after(ws, value.next);
    }
    if !opens(key, &names, &value.value) {
        return None;
    }
    // Nothing between them: a PIN has to say what it opens, or be written like one.
    let bare = how == How::Loose && !is("to", &ws[v - 1].low);
    if bare
        && (!ends(ws, value.next)
            || matches!(key.kind, Kind::Pin | Kind::Code)
                && !names.iter().any(|n| is("place", &n.to_lowercase()))
                && ws[key.to].word != "PIN")
    {
        return None;
    }
    fits(key.kind, how, &value, ws).then_some(Hit {
        value,
        kind: key.kind,
        what: key.what,
        names,
        user,
        from: key.from,
    })
}

/// "VALUE is the router password", "use VALUE as the password", "is VALUE the
/// password?"
fn backward(text: &str, ws: &[Word], key: &Key) -> Option<Hit> {
    if !ends(ws, key.to + 1) {
        return None;
    }
    let line = ws[key.to].line;
    let mut from = key.from;
    while from > 0 && ws[from - 1].line == line && is("own", &ws[from - 1].low) {
        from -= 1;
    }
    // "A kill switch is a password that …" explains a word.
    if ws[from..key.from].iter().any(|w| is("any", &w.low)) {
        return None;
    }
    let tie = from.checked_sub(1)?;
    let (value, how) = if ws[tie].line == line && is("as", &ws[tie].low) {
        let sure = is("be", &ws[tie].low);
        (
            value_before(text, ws, tie)?,
            if sure { How::Is } else { How::Loose },
        )
    } else {
        let v = value_before(text, ws, from)?;
        let near = from.saturating_sub(8);
        let first = near + ws[near..].iter().position(|w| w.start >= v.start)?;
        if from == key.from || first == 0 || !is("be", &ws[first - 1].low) {
            return None;
        }
        (v, How::Loose)
    };
    let mut names = key.names.clone();
    let mut user = None;
    if let Some(p) = phrase(ws, key.to + 1).filter(|_| ws[key.to].stop == 0) {
        names = p.names.into_iter().chain(names).collect();
        user = p.user;
    }
    (opens(key, &names, &value.value) && fits(key.kind, how, &value, ws)).then_some(Hit {
        value,
        kind: key.kind,
        what: key.what,
        names,
        user,
        from: key.to,
    })
}

/// A name behind the value: "… for the router".
fn after(ws: &[Word], i: usize) -> Vec<String> {
    let link = ws
        .get(i)
        .filter(|w| w.line == ws[i - 1].line && ws[i - 1].stop == 0 && is("for", &w.low));
    link.and_then(|_| phrase(ws, i))
        .filter(|p| ends(ws, p.next))
        .map(|p| p.names)
        .unwrap_or_default()
}

fn user_ok(word: &str) -> bool {
    let low = word.to_lowercase();
    shaped("user", &low)
        && (low.contains('@') || !shaped("address", &low))
        && ![
            "state", "stop", "own", "be", "still", "link", "noun", "user", "login",
        ]
        .iter()
        .any(|l| is(l, &low))
        && keyword(word).is_none()
}

/// "anna / VALUE" or "anna:VALUE" at word `i`.
fn pair(text: &str, ws: &[Word], i: usize) -> Option<(String, Value)> {
    let w = ws.get(i).filter(|w| !w.sign && !w.code)?;
    let (user, value) = if ws
        .get(i + 1)
        .is_some_and(|s| matches!(s.low.as_str(), "/" | "|") && s.line == w.line)
    {
        let v = value_at(text, ws, i + 2).filter(|v| ws[v.next - 1].line == w.line)?;
        (w.word, v)
    } else {
        let cut = w.word.find(['/', ':', '|'])?;
        let (start, end) = trimmed(text, w.at + cut + 1, w.end)?;
        let value = Value {
            start,
            end,
            value: text[start..end].to_string(),
            quoted: false,
            next: i + 1,
        };
        (&w.word[..cut], value)
    };
    let digits = value.value.chars().filter(char::is_ascii_digit).count();
    (user_ok(user)
        && (digits > 1 || value.value.chars().any(sign))
        && fits(Kind::Password, How::Is, &value, ws))
    .then(|| (user.to_string(), value))
}

/// "camera login is anna / VALUE", "log in to the camera with anna / VALUE".
fn login(text: &str, ws: &[Word], i: usize) -> Option<Hit> {
    let w = &ws[i];
    // "Router-Login: …"
    let (head, word) = match w.low.rsplit_once('-') {
        Some((head, word)) if is("login", word) => (w.word.get(..head.len()), word),
        _ => (None, w.low.as_str()),
    };
    let (noun, verb) = (is("login", word), is("enter", word));
    if w.sign || w.code || !(noun || verb) || w.stop > 0 {
        return None;
    }
    let (mut names, from) = named(ws, i);
    names.extend(head.map(str::to_string));
    let mut at = i + 1;
    if verb
        && ws
            .get(at)
            .is_some_and(|w| matches!(w.low.as_str(), "in" | "on"))
    {
        at += 1;
    }
    let mut user = None;
    if let Some(p) = phrase(ws, at) {
        names = p.names.into_iter().chain(names).collect();
        user = p.user;
        at = p.next;
    }
    let (v, how) = tie(ws, at, false);
    let v = if how == How::Is && noun {
        v
    } else if ws.get(at).is_some_and(|w| is("with", &w.low)) {
        at + 1
    } else {
        return None;
    };
    let (name, value) = pair(text, ws, v)?;
    Some(Hit {
        value,
        kind: Kind::Password,
        what: "password",
        names,
        user: user.or(Some(name)),
        from,
    })
}

/// "It's VALUE now" after a sentence about the password, and "the new one is
/// VALUE" after a password that was found.
fn later(text: &str, ws: &[Word], i: usize, out: &[Hit]) -> Option<Hit> {
    let w = &ws[i];
    if w.sign || w.code {
        return None;
    }
    let next_is = ws
        .get(i + 1)
        .is_some_and(|n| n.line == w.line && (n.sign || is("be", &n.low)));
    if is("one", &w.low) && next_is {
        let before = out.last().filter(|h| h.from < i)?;
        let (v, how) = tie(ws, i + 1, false);
        let value = value_at(text, ws, v)?;
        return (how == How::Is && fits(before.kind, how, &value, ws)).then(|| Hit {
            value,
            kind: before.kind,
            what: before.what,
            names: before.names.clone(),
            user: before.user.clone(),
            from: i,
        });
    }
    let at = if is("its", &w.low) {
        i
    } else if is("it", &w.low) && next_is {
        i + 1
    } else {
        return None;
    };
    let near = || {
        (i.saturating_sub(12)..i)
            .rev()
            .take_while(|&j| w.line - ws[j].line < 2)
    };
    // "Can you log into my router? It's anna / VALUE"
    let door = |j: &usize| is("enter", &ws[*j].low) || is("login", &ws[*j].low);
    if let Some(j) = near().find(door)
        && let Some((user, value)) = pair(text, ws, tie(ws, at + 1, false).0)
    {
        let to = (j + 1..(j + 3).min(i)).find_map(|k| phrase(ws, k));
        return Some(Hit {
            value,
            kind: Kind::Password,
            what: "password",
            names: to.map_or_else(|| named(ws, j).0, |p| p.names),
            user: Some(user),
            from: j,
        });
    }
    let key = near().find_map(|j| key_at(ws, j))?;
    let about = ws.get(key.to + 1).is_some_and(|n| is("noun", &n.low));
    if about
        || out
            .iter()
            .any(|h| h.value.next > key.to && h.value.next <= i)
    {
        return None;
    }
    let mut names = key.names.clone();
    if let Some(p) = phrase(ws, key.to + 1).filter(|_| ws[key.to].stop == 0) {
        names = p.names.into_iter().chain(names).collect();
    }
    let (v, _) = tie(ws, at + 1, false);
    let value = value_at(text, ws, v)?;
    let sure = value.quoted || strong(&value.value) || key.kind != Kind::Password;
    (sure
        && ws[v].line == w.line
        && opens(&key, &names, &value.value)
        && fits(key.kind, How::Is, &value, ws))
    .then_some(Hit {
        value,
        kind: key.kind,
        what: key.what,
        names,
        user: None,
        from: key.from,
    })
}

/// "Passwords:" with a line for each: "Router: VALUE", "NAS - anna / VALUE".
fn listed(text: &str, ws: &[Word], i: usize) -> Vec<Hit> {
    let mut out = Vec::new();
    let head = &ws[i];
    let heads =
        |w: &Word| keyword(w.word).is_some_and(|k| k.0 == Kind::Password) || is("login", &w.low);
    let colon = ws
        .get(i + 1)
        .is_some_and(|s| s.low == ":" && s.line == head.line)
        && ws.get(i + 2).is_some_and(|w| w.line > head.line);
    if head.code || !heads(head) || !colon {
        return out;
    }
    let (mut at, mut line) = (i + 2, head.line);
    while let Some(first) = ws.get(at)
        && first.line <= line + if out.is_empty() { 2 } else { 1 }
    {
        line = first.line;
        let end = at + ws[at..].iter().take_while(|w| w.line == line).count();
        let from = at + (first.sign as usize);
        let Some(sign) = (from..end).find(|&j| ws[j].sign) else {
            break;
        };
        at = end;
        // (Another heading: what is below it is its own.)
        if sign == end - 1 && sign > from && heads(&ws[sign - 1]) {
            break;
        }
        if sign == from
            || sign - from > 4
            || !ws[from..sign].iter().all(|w| names(w) && w.at == w.start)
        {
            continue;
        }
        let found = match pair(text, ws, sign + 1) {
            Some((user, value)) => Some((Some(user), value)),
            None => value_at(text, ws, sign + 1)
                .filter(|v| opaque(&v.value) && fits(Kind::Password, How::Is, v, ws))
                .map(|v| (None, v)),
        };
        if let Some((user, value)) = found.filter(|(_, v)| ends(ws, v.next)) {
            out.push(Hit {
                value,
                kind: Kind::Password,
                what: "password",
                names: called(&ws[from..sign]),
                user,
                from,
            });
        }
    }
    out
}

/// How a sentence goes on after a password: "… and for the NAS VALUE", and
/// "VALUE and VALUE" where it began with `many` passwords.
fn more(text: &str, ws: &[Word], first: &Hit, many: bool) -> Vec<Hit> {
    let mut out: Vec<Hit> = Vec::new();
    let mut at = first.value.next;
    while let Some(w) = ws.get(at)
        && w.line == ws[at - 1].line
        && ws[at - 1].stop < 2
    {
        let and = is("and", &w.low) || matches!(w.low.as_str(), "/" | "|");
        if !and && ws[at - 1].stop == 0 {
            break;
        }
        at += and as usize;
        let mut names = first.names.clone();
        if ws.get(at).is_some_and(|w| is("for", &w.low))
            && let Some(other) = phrase(ws, at)
        {
            names = other.names;
            at = other.next;
            at += ws.get(at).is_some_and(|w| is("its", &w.low)) as usize;
            at = tie(ws, at, false).0;
        } else if !many {
            break;
        }
        let Some(value) = value_at(text, ws, at).filter(|v| {
            fits(first.kind, How::Is, v, ws)
                && (v.quoted || first.kind != Kind::Password || strong(&v.value))
        }) else {
            break;
        };
        at = value.next;
        out.push(Hit {
            value,
            kind: first.kind,
            what: first.what,
            names,
            user: None,
            from: first.from,
        });
    }
    out
}

/// "postgres://anna:VALUE@db.example/app"
fn addressed(text: &str, ws: &[Word]) -> Vec<Hit> {
    let mut out = Vec::new();
    let mut at = 0;
    let url = logs_in(text).then(|| rules().shapes["url"].re());
    for m in url.iter().flat_map(|re| re.captures_iter(text)) {
        let part = |i: usize| m.get(i).expect("a part of the address");
        let (scheme, user, value, host) = (part(1), part(2), part(3), part(4));
        while ws.get(at + 1).is_some_and(|w| w.start <= value.start()) {
            at += 1;
        }
        let value = Value {
            start: value.start(),
            end: value.end(),
            value: value.as_str().to_string(),
            quoted: false,
            next: at + 1,
        };
        if ws[at].code || !fits(Kind::Password, How::Is, &value, ws) {
            continue;
        }
        let low = host.as_str().to_lowercase();
        let scheme = scheme.as_str().to_lowercase();
        let named = match self::host(&low) {
            Some(name) => name,
            None => Some(low).filter(|h| h != "localhost" && shaped("name", h)),
        };
        let named = named.or((!is("web", &scheme)).then_some(scheme));
        out.push(Hit {
            value,
            kind: Kind::Password,
            what: "password",
            names: named.into_iter().collect(),
            user: Some(user.as_str().to_string()),
            from: at,
        });
    }
    out
}

/// The username that goes with a password: "user: anna" up to three lines
/// before it or right after it, but not another password's.
fn username(ws: &[Word], all: &[Hit], i: usize) -> Option<(String, Vec<String>)> {
    let hit = &all[i];
    let line = ws[hit.from].line;
    // Where the password before this one ends.
    let before = (0..all.len())
        .filter(|&j| j != i && all[j].value.next <= hit.from)
        .map(|j| all[j].value.next)
        .max()
        .unwrap_or(0);
    let at = |j: usize| {
        let w = &ws[j];
        let user = w
            .low
            .rsplit(['-', '_'])
            .next()
            .is_some_and(|p| is("user", p))
            || is("user", &w.low);
        if w.sign || w.code || !user || w.stop > 0 {
            return None;
        }
        let (v, how) = tie(ws, j + 1, false);
        let name = ws.get(v).filter(|n| n.line == w.line && user_ok(n.word))?;
        // "login anna, pw …": without "is" or ":" the name has to end there.
        let shut = |i: usize| ends(ws, i) || keyword(ws[i].word).is_some();
        (how == How::Is || shut(v + 1)).then(|| (name.word.to_string(), named(ws, j).0))
    };
    (hit.from.saturating_sub(16)..hit.from)
        .rev()
        .take_while(|&j| line - ws[j].line <= 3 && j >= before)
        .find_map(at)
        .or_else(|| {
            (hit.value.next..(hit.value.next + 8).min(ws.len()))
                .take_while(|&j| ws[j].line - line < 3 && key_at(ws, j).is_none())
                .find_map(at)
        })
}

/// What a password is for when its own sentence doesn't say: "Router: pw …",
/// a heading above it, "log in to the printer".
fn around(ws: &[Word], from: usize) -> Vec<String> {
    let line = ws[from].line;
    // "Router: password …", "NAS login - pw …"
    let titled = |sign: usize| {
        let mut end = sign;
        if end > 0 && ws[end - 1].line == ws[sign].line && keyword(ws[end - 1].word).is_some() {
            end -= 1;
        }
        named(ws, end).0
    };
    if from > 0 && ws[from - 1].line == line && ws[from - 1].sign {
        let names = titled(from - 1);
        if !names.is_empty() {
            return names;
        }
    }
    // The heading above: "Login for the pump:"
    let head = (from.saturating_sub(200)..from)
        .rev()
        .take_while(|&j| line - ws[j].line < 5)
        .find(|&j| ws[j].low == ":" && ws[j].line < line && ws[j + 1].line > ws[j].line);
    if let Some(sign) = head {
        let near = sign.saturating_sub(40);
        let start = ws[near..sign]
            .iter()
            .rposition(|w| w.line < ws[sign].line)
            .map_or(near, |j| near + j + 1);
        let names = (start..sign)
            .find_map(|j| phrase(ws, j).map(|p| p.names))
            .unwrap_or_else(|| titled(sign));
        if !names.is_empty() {
            return names;
        }
    }
    // "The wifi is Home-Net, password …"
    let near = (from.saturating_sub(10)..from)
        .rev()
        .find(|&j| line - ws[j].line < 2 && !ws[j].code && is("wifi", &ws[j].low));
    if let Some(j) = near {
        return called(&ws[j..=j]);
    }
    // "Log in to the printer, the password is …"
    (from.saturating_sub(24)..from)
        .rev()
        .filter(|&j| is("enter", &ws[j].low) && !ws[j].sign)
        .find_map(|j| (j + 1..(j + 3).min(from)).find_map(|k| phrase(ws, k)))
        .map(|p| p.names)
        .unwrap_or_default()
}

/// "guest network" + "password" → "Guest network password".
fn title(names: &[String], what: &str) -> String {
    let words: Vec<String> = names
        .iter()
        .map(|n| {
            let known = rules().spelled.get(&n.to_lowercase());
            known.cloned().unwrap_or_else(|| n.clone())
        })
        .chain([what.to_string()])
        .collect();
    let out = words.join(" ");
    // "iCloud" keeps its own way of writing.
    if words[0].chars().any(char::is_uppercase) {
        return out;
    }
    let first = out.chars().next().map_or(0, char::len_utf8);
    out[..first].to_uppercase() + &out[first..]
}

/// "Guest network" → `GUEST_NETWORK`.
fn variable(words: &[String]) -> String {
    let mut out = String::new();
    let upper = words.join("_").to_uppercase().replace("WI-FI", "WIFI");
    for c in upper.chars() {
        match c {
            'Ä' => out.push_str("AE"),
            'Ö' => out.push_str("OE"),
            'Ü' => out.push_str("UE"),
            '\'' | '’' => {}
            c if c.is_ascii_alphanumeric() => out.push(c),
            _ if !out.ends_with('_') => out.push('_'),
            _ => {}
        }
    }
    let out = out.trim_start_matches(|c: char| !c.is_ascii_alphabetic());
    let out: String = out.chars().take(40).collect();
    out.trim_end_matches('_').to_string()
}

/// The passwords, PINs, codes and keys typed in `text`, in order, not
/// overlapping.
pub fn find_typed(text: &str) -> Vec<Typed> {
    let ws = words(text);
    let mut out = addressed(text, &ws);
    let add = |out: &mut Vec<Hit>, hit: Hit| {
        let clear = !out
            .iter()
            .any(|h| hit.value.start < h.value.end && h.value.start < hit.value.end);
        if clear {
            out.push(hit);
        }
    };
    for i in 0..ws.len() {
        for hit in listed(text, &ws, i) {
            add(&mut out, hit);
        }
        let hit = key_at(&ws, i)
            .and_then(|key| forward(text, &ws, &key).or_else(|| backward(text, &ws, &key)))
            .or_else(|| login(text, &ws, i))
            .or_else(|| later(text, &ws, i, &out));
        let Some(hit) = hit else { continue };
        let rest = more(text, &ws, &hit, is("many", &ws[i].low));
        for hit in std::iter::once(hit).chain(rest) {
            add(&mut out, hit);
        }
    }
    let mut found: Vec<Typed> = (0..out.len())
        .map(|i| {
            let hit = &out[i];
            let mut names = hit.names.clone();
            let mut user = hit.user.clone();
            if hit.kind == Kind::Password
                && user.is_none()
                && let Some((name, whose)) = username(&ws, &out, i)
            {
                user = Some(name);
                if names.is_empty() {
                    names = whose;
                }
            }
            if names.is_empty() {
                names = around(&ws, hit.from);
            }
            names.truncate(4);
            let login = hit.kind == Kind::Password;
            let mut parts = names.clone();
            if !login {
                parts.push(hit.what.to_string());
            }
            let name = Some(variable(&parts)).filter(|n| !n.is_empty());
            Typed {
                start: hit.value.start,
                end: hit.value.end,
                value: hit.value.value.clone(),
                what: title(&names, hit.what),
                name: name.unwrap_or_else(|| if login { "LOGIN" } else { "SECRET" }.into()),
                login,
                user,
            }
        })
        .collect();
    found.sort_by_key(|f| f.start);
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::samples::matching;

    /// Looking for signs first changes no answer: they are in everything the
    /// pattern itself would take.
    #[test]
    fn no_pattern_takes_what_has_none_of_its_signs() {
        let all = |shape: &str, signs: fn(&str) -> bool| {
            for text in matching(&rules().shapes[shape].pattern, 4000) {
                assert!(signs(&text), "{shape}: {text:?}");
            }
        };
        all("lead", leads);
        all("codeline", coded);
        all("url", logs_in);
    }

    /// Making a pattern costs more than the rest of a short message's way.
    #[test]
    fn a_plain_message_needs_no_pattern() {
        for shape in rules().shapes.values() {
            shape.re();
        }
        for text in [
            "hi",
            "Look at the last three pictures, please. Which one is the sharpest?",
            "Die Seite lädt langsam: woran liegt das\nund was hilft?",
        ] {
            ASKED.set(0);
            assert_eq!(find_typed(text), []);
            assert!(ASKED.get() <= text.matches(':').count(), "{text}");
        }
    }

    /// The sentences both the server and the apps are tested with.
    fn sentences() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../../apps/tessera/ui/tests/fixtures/typed-secrets.json"
        ))
        .unwrap()
    }

    /// What was found, without printing a value: what it is, its variable, its
    /// username, and whether the value is the expected one.
    fn seen(text: &str, wanted: &[&str]) -> Vec<(String, String, Option<String>, bool)> {
        find_typed(text)
            .into_iter()
            .enumerate()
            .map(|(i, f)| {
                let var = if f.login {
                    format!("{}_PASSWORD", f.name)
                } else {
                    f.name.clone()
                };
                (
                    f.what,
                    var,
                    f.user,
                    wanted.get(i) == Some(&f.value.as_str()),
                )
            })
            .collect()
    }

    #[test]
    fn passwords_in_ordinary_sentences_are_found_and_named() {
        let all = sentences();
        let taken = all["taken"].as_array().unwrap();
        assert!(taken.len() >= 40);
        let mut wrong = Vec::new();
        for case in taken {
            let text = case[0].as_str().unwrap();
            let list = case[1].as_array().unwrap();
            let s = |v: &serde_json::Value| v.as_str().unwrap().to_string();
            let values: Vec<&str> = list.iter().map(|w| w[0].as_str().unwrap()).collect();
            let want: Vec<_> = list
                .iter()
                .map(|w| (s(&w[1]), s(&w[2]), w[3].as_str().map(str::to_string), true))
                .collect();
            let got = seen(text, &values);
            if got != want {
                wrong.push(format!("{text}\n    want {want:?}\n    got  {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The server must not stand still for one message, however long it is
    /// and whatever is in it.
    #[test]
    fn a_long_message_is_read_in_a_moment() {
        let long = |s: &str, size: usize| s.repeat(size / s.len());
        let mut texts: Vec<String> = [
            "Please look at the lamp, the password of the router is in my notes. ",
            "password \"",
            "password: ",
            "password is ",
            "password:\n",
            "login ",
            "{\"password\": \"none\", \"a\": [1, 2]}; ",
        ]
        .iter()
        .map(|s| long(s, 300_000))
        .collect();
        texts.push(format!("password is a{}", long("!", 300_000)));
        texts.push(long("router password: Kq7#mm1Zx ", 60_000));
        texts.push(long("password: \"Kq7#mm1Zx\" ", 60_000));
        let (all, (tell, told)) = (texts.len(), std::sync::mpsc::channel());
        std::thread::spawn(move || {
            for text in texts {
                find_typed(&text);
                tell.send(()).ok();
            }
        });
        for i in 0..all {
            let done = told.recv_timeout(std::time::Duration::from_secs(30));
            assert!(done.is_ok(), "text {i} is still being read after 30 s");
        }
    }

    #[test]
    fn sentences_about_passwords_stay_as_typed() {
        let all = sentences();
        let left = all["left"].as_array().unwrap();
        assert!(left.len() >= 40);
        let wrong: Vec<String> = left
            .iter()
            .map(|t| t.as_str().unwrap())
            .filter(|t| !find_typed(t).is_empty())
            .map(|t| format!("{t}\n    got {:?}", seen(t, &[])))
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}
