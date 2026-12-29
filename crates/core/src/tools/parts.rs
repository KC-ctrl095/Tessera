//! A command line taken apart, to say what each part of it does.
//!
//! *What it deletes*: whole folders, or many files at once. The default mode
//! asks before those ([`super::policy`]) and says which and how much, except
//! for what a build makes again (`node_modules`, `target`, …) inside the
//! project and for temporary folders. *Whose code it runs*, and *which parts
//! read files*: so that a word given for one part of a command counts for
//! that part in the next one, and only what is new in it asks again.
//!
//! It reads the command as a shell would, as far as that goes without running
//! it. What stays unknown (a variable, a list from another program) is asked
//! about. Where only running it tells which program it starts, it asks if a
//! word that deletes stands in what it couldn't account for (`$CC -c x.c`
//! asks nothing, `$(echo rm) -rf photos` does).
//!
//! The same words, each program by its own name and without what only wraps
//! it, are what [`super::policy`]'s rules look at: `"git" --no-pager push` is
//! `git push`.

use std::borrow::Cow;
use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use tessera_proto::hidden::unseen;

/// This many files named in one command, or found by its wildcards, are many.
const MANY: usize = 5;
/// Counting what a folder holds never holds up the question: it stops here.
const COUNT: usize = 1000;
pub(crate) const COUNT_FOR: Duration = Duration::from_millis(if cfg!(test) { 10_000 } else { 60 });
/// Commands inside commands (`$(…$(…))`) are followed this far, and texts
/// handed to another shell this far.
const DEEP: usize = 16;
const NESTED: usize = 8;
/// Quotes, braces and parentheses inside each other; programs that only
/// start the next one.
const LEVELS: usize = 32;
const WRAPPERS: usize = 16;
/// The longest path, and the longest text a variable is replaced by.
const LONG: usize = 4096;
/// What stands for several names in a shell.
const WILD: [char; 3] = ['*', '?', '['];

/// Where a command of this computer runs, to look at what it names.
#[derive(Clone, Copy)]
pub(crate) struct Here<'a> {
    pub cwd: &'a Path,
    /// The chat's folder.
    pub project: &'a Path,
}

/// What a command deletes that needs the person's word.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Deletes {
    /// `rm-folders` (in the project), `rm-all` (everything in it) and
    /// `rm-outside`: what "Allow in this chat" covers.
    pub ids: Vec<&'static str>,
    /// "deletes 2 folders: photos and drafts (14 files, 2.1 MB)"; empty when
    /// nothing in it needs asking.
    pub words: String,
}

/// Whose code a command starts.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Code {
    /// The project's own: `node --test`, `./run.sh`.
    Project,
    /// Written into the command: `python3 -c "…"`.
    Inline,
    /// A script from another folder.
    Elsewhere,
}

#[derive(Debug, Default)]
pub(crate) struct Parts {
    /// `None`: it deletes nothing this knows of.
    pub deletes: Option<Deletes>,
    pub code: Vec<Code>,
    /// It only asks a program for its version or help.
    pub only_asks: bool,
    /// The parts that read files (`cat`, `grep`, …), not those that only
    /// shorten another part's output (`| tail -25`).
    pub reads: Vec<Read>,
    /// Where these and `find`, `du`, `rg` and `tree` look.
    pub looks: Vec<Look>,
    /// The first word whose `*` or `{a,b}` finds a password or key file.
    pub finds: Option<String>,
    /// It has a part that does something else.
    pub does_more: bool,
    /// Read to its end: there is nothing in it that `reads` could lack.
    pub whole: bool,
    /// Each command in it as the rules look at it (see [`line`]).
    pub lines: Vec<String>,
    /// It deletes the whole computer, the home folder or a drive.
    pub wipes: bool,
    /// What `curl` or `wget` brings goes straight to a shell.
    pub fetched: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Read {
    /// This very reading: what the person's word for it counts for.
    pub key: String,
    /// The files it names. `None` where only running the command tells, or
    /// where another part of it may put something else in their place.
    pub files: Option<Vec<PathBuf>>,
    /// Where it looks, by the words alone.
    pub looks: Vec<Look>,
}

/// Where a part of a command looks.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Look {
    /// Everything in a folder, and in the folders in it.
    Through(PathBuf),
    /// What a folder holds, by name.
    Lists(PathBuf),
    File(PathBuf),
    /// Some of a folder's files (`cat *.log`).
    Some(PathBuf),
    /// Only running it tells.
    Unclear,
}

pub(crate) fn read(cmd: &str, windows: bool, here: Option<Here>) -> Parts {
    let mut read = Reader {
        windows,
        here,
        until: Instant::now() + COUNT_FOR,
        scans: Steps::new(cmd.len(), 8),
        looks: Steps::new(cmd.len(), 24),
        own: !names_the_own(cmd),
        dirs: vec![Dir::start()],
        said: Vec::new(),
        found: Vec::new(),
        lists: Vec::new(),
        seen: false,
        still: !windows && !cmd.contains(super::policy::SHELL_SIGNS),
        physical: false,
        unclear: false,
        loose: Vec::new(),
        parts: Parts::default(),
    };
    read.commands(cmd, 0);
    if read.unclear && read.loose.iter().any(|text| says_delete(text, windows)) {
        read.list(
            Class::Outside,
            "something that only running it tells".into(),
        );
    }
    let mut parts = std::mem::take(&mut read.parts);
    if !read.still {
        parts.reads.iter_mut().for_each(|r| r.files = None);
    }
    parts.only_asks &= parts.code.is_empty();
    parts.whole = !read.unclear && !read.scans.out() && !read.looks.out();
    parts.deletes = read.seen.then(|| read.sum_up());
    parts
}

// ---- reading a command line ---------------------------------------------------

/// How much looking a text is worth. The server reads every command an agent
/// writes, so none may keep it busy, however long and odd it is: what is
/// left when the steps are used up counts as text nobody could read.
struct Steps {
    left: Cell<usize>,
    levels: Cell<usize>,
}

impl Steps {
    /// `each`: for every character of the text.
    fn new(text: usize, each: usize) -> Self {
        Self {
            left: Cell::new(200_000 + each * text),
            levels: Cell::new(0),
        }
    }

    /// `None` once they are used up.
    fn take(&self, steps: usize) -> Option<()> {
        let left = self.left.get().saturating_sub(steps);
        self.left.set(left);
        (left > 0).then_some(())
    }

    fn out(&self) -> bool {
        self.left.get() == 0
    }

    /// One level further in. Too many use up the stack, and all steps here.
    fn deeper<T>(&self, look: impl FnOnce() -> Option<T>) -> Option<T> {
        let level = self.levels.get();
        if level >= LEVELS {
            self.left.set(0);
            return None;
        }
        self.levels.set(level + 1);
        let found = look();
        self.levels.set(level);
        found
    }
}

#[derive(Debug, Default, Clone)]
struct Cmd {
    words: Vec<String>,
    /// Those the shell looks files up for: a `*` or `{a,b}` outside quotes.
    wild: Vec<String>,
    /// The files it writes to (`> x`).
    outs: Vec<String>,
    /// What it is given to read (`<<< text`).
    fed: Option<String>,
    /// It reads another command's output.
    piped: bool,
    after: After,
    /// What stands before it runs beside it, in a shell of its own (`&`).
    beside: bool,
    /// How many subshells it is in: `cd` ends with its own.
    depth: usize,
    /// The fewest since the command before it: `(cd a); (ls)` are two.
    low: usize,
}

/// When a command runs, seen from the one before it.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
enum After {
    #[default]
    Always,
    /// Only if that one worked (`&&`).
    Worked,
    /// Only if it didn't (`||`).
    Failed,
}

/// The commands of `text`, in order, also those inside `$(…)`. Quotes are
/// taken off, comments left out. Then what of it could not be read.
fn split(text: &str, windows: bool, steps: &Steps) -> (Vec<Cmd>, Vec<String>) {
    let mut line = Line::new(steps);
    line.read(&text.chars().collect::<Vec<_>>(), windows);
    (line.out, line.lost)
}

/// The word after a redirection sign.
#[derive(Default, Clone, Copy, PartialEq)]
enum Redirect {
    #[default]
    No,
    /// A file it reads, or a descriptor.
    From,
    /// A file it writes.
    To,
    /// The text itself (`<<<`).
    Text,
}

struct Line<'a> {
    steps: &'a Steps,
    out: Vec<Cmd>,
    cmd: Cmd,
    word: String,
    /// It holds a `*` or the like, not in quotes.
    wild: bool,
    started: bool,
    /// The word after `>` or `<` is a file's name, not an argument.
    redirect: Redirect,
    depth: usize,
    /// Text it gave up on.
    lost: Vec<String>,
}

impl<'a> Line<'a> {
    fn new(steps: &'a Steps) -> Self {
        Self {
            steps,
            out: Vec::new(),
            cmd: Cmd::default(),
            word: String::new(),
            wild: false,
            started: false,
            redirect: Redirect::No,
            depth: 0,
            lost: Vec::new(),
        }
    }

    fn end_word(&mut self) {
        let word = std::mem::take(&mut self.word);
        if std::mem::take(&mut self.wild) && self.redirect != Redirect::To {
            self.cmd.wild.push(word.clone());
        }
        if std::mem::take(&mut self.started) {
            match std::mem::take(&mut self.redirect) {
                Redirect::No => self.cmd.words.push(word),
                Redirect::From => {}
                Redirect::To => self.cmd.outs.push(word),
                Redirect::Text => self.cmd.fed = Some(word),
            }
        }
    }

    fn end_cmd(&mut self, piped: bool, after: After) {
        self.end_word();
        self.redirect = Redirect::No;
        let empty = self.cmd.words.is_empty() && self.cmd.outs.is_empty();
        let next = Cmd {
            piped,
            after,
            beside: self.cmd.beside && empty,
            depth: self.depth + usize::from(piped),
            low: if empty { self.cmd.low } else { self.depth }.min(self.depth),
            words: Vec::new(),
            wild: Vec::new(),
            outs: Vec::new(),
            fed: None,
        };
        let mut done = std::mem::replace(&mut self.cmd, next);
        // Each side of a pipe is a shell of its own.
        if piped {
            done.depth = self.depth + 1;
        }
        if !empty {
            self.out.push(done);
        }
    }

    /// A parenthesis or a brace: `goes_on`, what stands before it counts for
    /// the first command inside.
    fn end_block(&mut self, goes_on: bool) {
        let (piped, after) = (self.cmd.piped, self.cmd.after);
        if goes_on {
            self.end_cmd(piped, after);
        } else {
            self.end_cmd(false, After::Always);
        }
    }

    fn push(&mut self, text: &[char]) {
        self.started = true;
        self.word.extend(text);
    }

    /// Commands inside a word (`$(…)`), or handed to a shell as text.
    fn inside(&mut self, text: &[char], windows: bool) {
        if self.depth >= DEEP {
            self.lost.push(text.iter().collect());
            return;
        }
        let mut line = Line {
            depth: self.depth + 1,
            ..Line::new(self.steps)
        };
        line.cmd.depth = line.depth;
        line.cmd.low = self.cmd.low;
        line.cmd.after = self.cmd.after;
        line.cmd.beside = self.cmd.beside;
        line.read(text, windows);
        self.out.append(&mut line.out);
        // Where the steps ran out, the text around it is lost as a whole.
        // So is the end of a text whose end is lost already.
        if !self.steps.out() {
            line.lost
                .retain(|l| !self.lost.last().is_some_and(|all| all.ends_with(l)));
            self.lost.append(&mut line.lost);
        }
    }

    /// The commands in a text that is itself no command (`${x:-$(…)}`, what
    /// a file is given by `<<EOF`).
    fn within(&mut self, c: &[char], windows: bool) {
        let mut i = 0;
        while i < c.len() {
            match c[i] {
                '\\' if !windows => i += 1,
                '$' if c.get(i + 1) == Some(&'(') && !arithmetic(c, i + 1, self.steps) => {
                    let end = self.closed(c, i + 1);
                    self.inside(&c[(i + 2).min(end)..end], windows);
                    i = end;
                }
                '`' if !windows => {
                    let end = quoted(c, i, self.steps).unwrap_or(c.len());
                    self.inside(&c[i + 1..end], windows);
                    i = end;
                }
                _ => {}
            }
            i += 1;
        }
    }

    /// [`closing`]; where nothing closes it, the rest is lost.
    fn closed(&mut self, c: &[char], open: usize) -> usize {
        closing(c, open, self.steps).unwrap_or_else(|| {
            self.lost.push(c[open..].iter().collect());
            c.len()
        })
    }

    fn read(&mut self, c: &[char], windows: bool) {
        let len = c.len();
        let mut heredocs: Vec<Heredoc> = Vec::new();
        let mut line_from = 0;
        let mut i = 0;
        while i < len {
            let at = i;
            let ch = c[i];
            let next = c.get(i + 1).copied();
            let ends = |n: Option<char>| n.is_none_or(|n| n.is_whitespace() || n == ';');
            match ch {
                '\'' => {
                    let end = quoted(c, i, self.steps).unwrap_or_else(|| {
                        self.lost.push(c[i..].iter().collect());
                        len
                    });
                    self.push(&c[i + 1..end]);
                    i = end;
                }
                // `$'a\tb'` spells characters out; `$"…"` is a plain `"…"`.
                '$' if !windows && next == Some('\'') => {
                    let (text, end) = spelled(c, i + 2);
                    self.push(&text);
                    i = end;
                }
                '$' if !windows && next == Some('"') => {}
                '"' => {
                    self.started = true;
                    i += 1;
                    while i < len && c[i] != '"' {
                        let end = match (c[i], c.get(i + 1)) {
                            ('$', Some('(')) => self.closed(c, i + 1),
                            ('$', Some('{')) => brace(c, i + 1, self.steps).unwrap_or(i),
                            ('`', _) if !windows => quoted(c, i, self.steps).unwrap_or(len),
                            _ => i,
                        };
                        if end > i {
                            self.within(&c[i..(end + 1).min(len)], windows);
                            self.push(shown(c, i, end));
                            i = end + 1;
                            continue;
                        }
                        let escaped = matches!(c.get(i + 1), Some('"' | '\\' | '$' | '`'));
                        i += usize::from(c[i] == '\\' && !windows && escaped);
                        if let Some(ch) = c.get(i) {
                            self.word.push(*ch);
                        }
                        i += 1;
                    }
                    if i >= len {
                        self.lost.push(self.word.clone());
                    }
                }
                // The next character is only itself, or the line goes on.
                '\\' | '`' if (ch == '`') == windows => {
                    i += 1;
                    if let Some(n) = c.get(i).filter(|n| !matches!(n, '\n' | '\r')) {
                        self.push(&[*n]);
                    }
                }
                '`' if !windows => {
                    let end = quoted(c, i, self.steps).unwrap_or(len);
                    self.inside(&c[i + 1..end], windows);
                    self.push(&c[i..(end + 1).min(len)]);
                    i = end;
                }
                '$' if next == Some('(') => {
                    let end = self.closed(c, i + 1);
                    self.within(&c[i..(end + 1).min(len)], windows);
                    self.push(shown(c, i, end));
                    i = end;
                }
                '$' if next == Some('{') => {
                    let end = brace(c, i + 1, self.steps).unwrap_or_else(|| {
                        self.lost.push(c[i..].iter().collect());
                        len - 1
                    });
                    self.within(&c[i + 1..=end], windows);
                    self.push(&c[i..=end]);
                    i = end;
                }
                // `((x = 1 << 2))` works something out and starts nothing.
                '(' if !windows
                    && !self.started
                    && next == Some('(')
                    && arithmetic(c, i, self.steps) =>
                {
                    let end = closing(c, i, self.steps).unwrap_or(len - 1);
                    self.within(&c[i..=end], windows);
                    self.cmd.words.push("((".into());
                    i = end;
                }
                '#' if !self.started => {
                    i = (i..len).find(|n| c[*n] == '\n').unwrap_or(len);
                    continue;
                }
                '<' if next == Some('<') && c.get(i + 2) != Some(&'<') => {
                    self.end_word();
                    let (heredoc, after) = heredoc(c, i);
                    heredocs.push(heredoc);
                    i = after;
                    continue;
                }
                '>' | '<' => {
                    // `2>`: the number belongs to the redirection.
                    if self.word.chars().all(|d| d.is_ascii_digit()) {
                        self.word.clear();
                        self.started = false;
                    }
                    self.end_word();
                    let from = i;
                    while matches!(c.get(i + 1), Some('>' | '<' | '&' | '|')) {
                        i += 1;
                    }
                    let to_file = ch == '>'
                        && !(c[i] == '&'
                            && c.get(i + 1)
                                .is_some_and(|n| n.is_ascii_digit() || *n == '-'));
                    self.redirect = match (to_file, i - from) {
                        (true, _) => Redirect::To,
                        (_, 2) if ch == '<' => Redirect::Text,
                        _ => Redirect::From,
                    };
                }
                '&' if next == Some('>') => self.end_word(),
                '&' | '|' if next == Some(ch) => {
                    let after = if ch == '&' {
                        After::Worked
                    } else {
                        After::Failed
                    };
                    self.end_cmd(false, after);
                    i += 1;
                }
                '|' => {
                    self.end_cmd(true, After::Always);
                    i += usize::from(next == Some('&'));
                }
                '&' | ';' => {
                    // PowerShell's `& "tool.exe"` only starts it.
                    let starts = windows && !self.started && self.cmd.words.is_empty();
                    self.end_cmd(false, After::Always);
                    self.cmd.beside |= ch == '&' && !starts;
                }
                '(' | ')' => {
                    let goes_on = ch == '(' && self.cmd.words.is_empty() && !self.started;
                    self.depth = if ch == '(' {
                        self.depth + 1
                    } else {
                        self.depth.saturating_sub(1)
                    };
                    self.end_block(goes_on);
                    // `(server &)` leaves the shell around it where it is.
                    self.cmd.beside &= ch == '(';
                }
                // A block, not `{}` or `{a,b}`.
                '{' | '}' if !self.started && ends(next) => {
                    self.end_block(ch == '{' && self.cmd.words.is_empty());
                }
                '\n' => {
                    self.end_cmd(false, After::Always);
                    // Text for a file stays text; a shell runs what it is given.
                    let run = !heredocs.is_empty()
                        && self.out[line_from..].iter().any(|c| {
                            c.words
                                .iter()
                                .any(|w| is_shell(&base(w)) || base(w) == "ssh")
                        });
                    for heredoc in heredocs.drain(..) {
                        let (body, stop) = heredoc.body(c, i + 1);
                        i = stop;
                        if run {
                            self.inside(&c[body], windows);
                        } else if !heredoc.plain {
                            self.within(&c[body], windows);
                        }
                    }
                    line_from = self.out.len();
                }
                w if w.is_whitespace() => self.end_word(),
                other => {
                    self.wild |= WILD.contains(&other) || other == '{';
                    self.push(&[other]);
                }
            }
            // What this character started may have been taken for something
            // else: all from here on is lost.
            if self.steps.out() {
                self.lost.push(c[at..].iter().collect());
                break;
            }
            i += 1;
        }
        self.end_cmd(false, After::Always);
    }
}

/// What stays in a word of the `$(…)` from `open` to `end`: of one that
/// nothing closes only its start, the rest is lost.
fn shown(c: &[char], open: usize, end: usize) -> &[char] {
    let to = if end < c.len() { end + 1 } else { open + 2 };
    &c[open..to.min(c.len())]
}

/// `<<EOF`: the lines up to that word.
struct Heredoc {
    end: String,
    tabs: bool,
    /// Its word is quoted: the shell runs nothing in it.
    plain: bool,
}

impl Heredoc {
    /// Its lines, from the line start `from` on, and where its last line ends.
    fn body(&self, c: &[char], from: usize) -> (std::ops::Range<usize>, usize) {
        let len = c.len();
        let mut at = from;
        while at < len {
            let stop = (at..len).find(|n| c[*n] == '\n').unwrap_or(len);
            let line: String = c[at..stop].iter().collect();
            let line = line.trim_end_matches('\r');
            if line == self.end || (self.tabs && line.trim_start_matches('\t') == self.end) {
                return (from..at, stop);
            }
            at = stop + 1;
        }
        (from.min(len)..len, len)
    }
}

/// The one that `<<` at `i` starts, and where the text goes on.
fn heredoc(c: &[char], mut i: usize) -> (Heredoc, usize) {
    let tabs = c.get(i + 2) == Some(&'-');
    i += 2 + usize::from(tabs);
    while matches!(c.get(i), Some(' ' | '\t')) {
        i += 1;
    }
    let (mut end, mut plain) = (String::new(), false);
    while let Some(d) = c
        .get(i)
        .filter(|d| !d.is_whitespace() && !";|&><)".contains(**d))
    {
        if matches!(d, '\'' | '"' | '\\') {
            plain = true;
        } else {
            end.push(*d);
        }
        i += 1;
    }
    (Heredoc { end, tabs, plain }, i)
}

/// Where the quote opened at `open` (`'`, `"` or a backquote) closes.
fn quoted(c: &[char], open: usize, steps: &Steps) -> Option<usize> {
    let quote = c[open];
    let mut i = open + 1;
    while i < c.len() {
        steps.take(1)?;
        let next = c.get(i + 1);
        match c[i] {
            ch if ch == quote => return Some(i),
            '\\' if quote != '\'' => i += 1,
            '$' if quote == '"' && next == Some(&'(') => {
                i = steps.deeper(|| closing(c, i + 1, steps))?
            }
            '$' if quote == '"' && next == Some(&'{') => {
                i = steps.deeper(|| brace(c, i + 1, steps))?
            }
            '`' if quote == '"' => i = steps.deeper(|| quoted(c, i, steps))?,
            _ => {}
        }
        i += 1;
    }
    None
}

/// Where the brace opened at `open` (of `${…}`) closes.
fn brace(c: &[char], open: usize, steps: &Steps) -> Option<usize> {
    let mut i = open + 1;
    while i < c.len() {
        steps.take(1)?;
        let next = c.get(i + 1);
        match c[i] {
            '}' => return Some(i),
            '\\' => i += 1,
            '"' | '`' => i = steps.deeper(|| quoted(c, i, steps))?,
            '$' if next == Some(&'(') => i = steps.deeper(|| closing(c, i + 1, steps))?,
            '$' if next == Some(&'{') => i = steps.deeper(|| brace(c, i + 1, steps))?,
            _ => {}
        }
        i += 1;
    }
    None
}

/// Where the parenthesis opened at `open` closes, past quotes, comments,
/// `<<EOF` texts and the patterns of a `case`.
fn closing(c: &[char], open: usize, steps: &Steps) -> Option<usize> {
    const BEFORE: [&[char]; 3] = [
        &['d', 'o', ' '],
        &['t', 'h', 'e', 'n', ' '],
        &['e', 'l', 's', 'e', ' '],
    ];
    let (mut level, mut cases) = (0, 0);
    let mut heredocs: Vec<Heredoc> = Vec::new();
    // Whether a command may start here.
    let mut start = true;
    let mut i = open;
    while i < c.len() {
        steps.take(1)?;
        let from = i;
        let before = i.checked_sub(1).map(|n| c[n]);
        let word = |w: [char; 4]| {
            c[i..].starts_with(&w)
                && c.get(i + w.len())
                    .is_none_or(|n| n.is_whitespace() || matches!(n, ';' | ')'))
        };
        match c[i] {
            '(' => level += 1,
            ')' if level == 1 && cases > 0 => {}
            ')' => {
                level -= 1;
                if level == 0 {
                    return Some(i);
                }
            }
            '\\' => i += 1,
            '\'' if before == Some('$') => {
                i = spelled(c, i + 1).1;
                steps.take(i - from)?;
            }
            '\'' | '"' | '`' => i = steps.deeper(|| quoted(c, i, steps))?,
            '{' if before == Some('$') => i = steps.deeper(|| brace(c, i, steps))?,
            '#' if before.is_some_and(|b| b.is_whitespace() || matches!(b, ';' | '(')) => {
                i = (i..c.len()).find(|n| c[*n] == '\n')?;
                steps.take(i - from)?;
                continue;
            }
            '<' if c.get(i + 1) == Some(&'<') => {
                if c.get(i + 2) == Some(&'<') {
                    i += 3;
                } else {
                    let (one, after) = heredoc(c, i);
                    heredocs.push(one);
                    i = after;
                    steps.take(i - from)?;
                }
                start = false;
                continue;
            }
            '\n' => {
                for one in heredocs.drain(..) {
                    i = one.body(c, i + 1).1;
                }
                steps.take(i - from)?;
            }
            'c' if start && word(['c', 'a', 's', 'e']) => cases += 1,
            'e' if start && word(['e', 's', 'a', 'c']) => cases -= 1,
            _ => {}
        }
        start = match c.get(i) {
            Some('(' | ')' | ';' | '&' | '|' | '\n') => true,
            Some(' ' | '\t') => start || BEFORE.iter().any(|k| c[..=i].ends_with(k)),
            _ => false,
        };
        i += 1;
    }
    None
}

/// `((…))`: both parentheses at `open` close together.
fn arithmetic(c: &[char], open: usize, steps: &Steps) -> bool {
    c.get(open + 1) == Some(&'(')
        && closing(c, open, steps)
            .is_some_and(|end| c[end - 1] == ')' && closing(c, open + 1, steps) == Some(end - 1))
}

/// The characters of `$'…'` from `i` on, and where it closes.
fn spelled(c: &[char], mut i: usize) -> (Vec<char>, usize) {
    let mut out = Vec::new();
    while i < c.len() && c[i] != '\'' {
        if c[i] != '\\' {
            out.push(c[i]);
            i += 1;
            continue;
        }
        i += 1;
        let Some(ch) = c.get(i) else { break };
        let (radix, most, from) = match ch {
            'x' => (16, 2, i + 1),
            'u' => (16, 4, i + 1),
            'U' => (16, 8, i + 1),
            '0'..='7' => (8, 3, i),
            _ => {
                out.push(match ch {
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    other => *other,
                });
                i += 1;
                continue;
            }
        };
        let digits: String = c[from..]
            .iter()
            .take(most)
            .take_while(|d| d.is_digit(radix))
            .collect();
        let code = u32::from_str_radix(&digits, radix).unwrap_or_default();
        out.extend(char::from_u32(code));
        i = from + digits.len();
    }
    (out, i)
}

/// A program's own name: `/usr/bin/rm`, `RM.EXE` → `rm`.
fn base(word: &str) -> String {
    let name = word.rsplit(['/', '\\']).next().unwrap_or(word);
    let name = name.to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_string()
}

fn is_shell(name: &str) -> bool {
    matches!(
        name,
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "ash" | "fish" | "pwsh" | "powershell" | "cmd"
    )
}

/// Languages that run what they are given to read.
fn runs_text(name: &str) -> bool {
    matches!(
        name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.'),
        "python" | "perl" | "ruby" | "node" | "php"
    )
}

/// `NAME=value` in front of a command, or alone.
fn assignment(word: &str) -> Option<(&str, &str)> {
    let (name, value) = word.split_once('=')?;
    let ok = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    ok.then_some((name, value))
}

/// The program a command really starts.
#[derive(Default)]
struct Unwrapped {
    words: Vec<String>,
    /// What only wrapped it, each by its own name and without its options.
    around: Vec<String>,
    /// The wrapper hands this text to a shell instead (`script -c '…'`).
    text: Option<String>,
}

/// Without what only wraps it: `nice -n 5 timeout 9 rm x` is `rm x`.
fn unwrapped(words: &[String]) -> Unwrapped {
    let mut un = Unwrapped::default();
    let mut words: VecDeque<String> = words.iter().cloned().collect();
    while let Some(first) = words.front().filter(|_| un.around.len() < WRAPPERS) {
        if assignment(first).is_some() {
            words.pop_front();
            continue;
        }
        let name = base(first);
        // Options of the wrapper that take a value of their own, and the
        // words it takes before the program.
        let (valued, own): (&[&str], usize) = match name.as_str() {
            "then" | "do" | "else" | "elif" | "if" | "while" | "until" | "!" | "nohup"
            | "command" | "builtin" | "setsid" | "chronic" | "export" | "local" | "readonly"
            | "declare" | "busybox" | "toybox" | "coproc" => (&[], 0),
            "exec" => (&["-a"], 0),
            "time" => (&["-f", "-o", "--format", "--output"], 0),
            "sudo" | "doas" | "pkexec" => (
                &[
                    "-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group",
                    "--host", "--prompt", "--chdir", "--chroot",
                ],
                0,
            ),
            "env" => (&["-u", "-C", "--unset", "--chdir"], 0),
            "nice" => (&["-n", "--adjustment"], 0),
            "ionice" => (&["-c", "-n", "-p", "--class", "--classdata"], 0),
            "timeout" => (&["-k", "-s", "--kill-after", "--signal"], 1),
            "stdbuf" => (&["-i", "-o", "-e", "--input", "--output", "--error"], 0),
            "flock" => (
                &["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"],
                1,
            ),
            "taskset" | "chrt" => (&[], 1),
            "script" => (
                &[
                    "-I",
                    "-O",
                    "-B",
                    "-T",
                    "-E",
                    "-m",
                    "-o",
                    "--log-in",
                    "--log-out",
                ],
                0,
            ),
            _ => break,
        };
        // `flock -c '…'`, `script -qc '…'`, `env -S '…'`.
        let texts: &[&str] = match name.as_str() {
            "flock" | "script" => &["c", "command"],
            "env" => &["S", "split-string"],
            _ => &[],
        };
        un.around.push(name.clone());
        words.pop_front();
        let mut own = own;
        let mut text = None;
        while let Some(option) = words.front().cloned() {
            if !(option.starts_with('-') && option.len() > 1) {
                // The lock file, the time: what comes next is the program.
                if own == 0 || (name == "timeout" && !starts_with_digit(&option)) {
                    break;
                }
                own -= 1;
                words.pop_front();
                continue;
            }
            words.pop_front();
            if option == "--" && own == 0 {
                break;
            }
            let named = option
                .strip_prefix("--")
                .map(|l| l.split_once('=').map_or((l, None), |(l, v)| (l, Some(v))));
            text = match (texts, named) {
                ([], _) => None,
                (_, Some((long, value))) if texts.contains(&long) => Some(value.map(String::from)),
                ([short, ..], None) => option.split_once(short).map(|(before, rest)| {
                    let _ = before;
                    (!rest.is_empty()).then(|| rest.to_string())
                }),
                _ => None,
            };
            if let Some(attached) = text.take() {
                let given = attached.or_else(|| words.pop_front());
                text = Some(given);
                break;
            }
            if valued.contains(&option.as_str()) && !words.is_empty() {
                words.pop_front();
            }
        }
        match text.flatten() {
            // `env -S` only takes it apart; what follows still belongs to it.
            Some(text) if name == "env" => {
                let (commands, lost) = split(&text, false, &Steps::new(text.len(), 8));
                if !lost.is_empty() {
                    un.text = Some(text);
                    words.clear();
                    break;
                }
                let first = commands.into_iter().next();
                let mut inner: VecDeque<String> = first.map(|c| c.words.into()).unwrap_or_default();
                inner.append(&mut words);
                words = inner;
            }
            Some(text) => {
                un.text = Some(text);
                words.clear();
                break;
            }
            // What is left is where it writes down what it showed.
            None if name == "script" => words.clear(),
            None => {}
        }
    }
    un.words = words.into();
    un
}

fn starts_with_digit(word: &str) -> bool {
    word.starts_with(|c: char| c.is_ascii_digit() || c == '.')
}

/// Programs that delete.
const DELETERS: [&str; 4] = ["rm", "rmdir", "unlink", "shred"];

/// Whether a word that deletes stands in `text`.
fn says_delete(text: &str, windows: bool) -> bool {
    const WINDOWS: [&str; 5] = ["del", "erase", "rd", "ri", "remove-item"];
    let is = |word: &str| {
        let name = word.rsplit(['/', '\\']).next().unwrap_or(word);
        let name = match name.len().checked_sub(4).map(|n| name.split_at_checked(n)) {
            Some(Some((name, end))) if end.eq_ignore_ascii_case(".exe") => name,
            _ => name,
        };
        matches!(word, "-delete" | "--delete" | "clean")
            || DELETERS.iter().any(|d| name.eq_ignore_ascii_case(d))
            || (windows && WINDOWS.iter().any(|d| name.eq_ignore_ascii_case(d)))
    };
    // `${X:-rm}`: that `-` is the sign's, not the word's.
    let sign = text.contains(":-");
    text.split(|c: char| !(c.is_alphanumeric() || "-_./\\".contains(c)))
        .any(|w| is(w) || (sign && w.strip_prefix('-').is_some_and(is)))
}

/// Programs whose arguments are their own business: a word like `rm` among
/// them is a command of theirs (`npm rm x`), a text or a name, not a program
/// they start. Of all others it may be one (`systemd-run rm -rf x`).
fn keeps_its_words(name: &str) -> bool {
    matches!(
        name,
        "((" | "["
            | "[["
            | "test"
            | "for"
            | "case"
            | "select"
            | "function"
            | "in"
            | "done"
            | "fi"
            | "esac"
            | "alias"
            | "unalias"
            | "set"
            | "unset"
            | "return"
            | "read"
            | "shift"
            | "echo"
            | "printf"
            | "cd"
            | "pwd"
            | "true"
            | "false"
            | "sleep"
            | "wait"
            | "kill"
            | "cat"
            | "bat"
            | "head"
            | "tail"
            | "less"
            | "more"
            | "ls"
            | "tree"
            | "wc"
            | "sort"
            | "uniq"
            | "cut"
            | "tr"
            | "tee"
            | "sed"
            | "awk"
            | "gawk"
            | "grep"
            | "egrep"
            | "fgrep"
            | "rg"
            | "ag"
            | "ack"
            | "diff"
            | "cmp"
            | "file"
            | "stat"
            | "du"
            | "df"
            | "jq"
            | "yq"
            | "man"
            | "info"
            | "tldr"
            | "help"
            | "which"
            | "type"
            | "whereis"
            | "whatis"
            | "hash"
            | "touch"
            | "mkdir"
            | "cp"
            | "mv"
            | "ln"
            | "install"
            | "chmod"
            | "chown"
            | "basename"
            | "dirname"
            | "realpath"
            | "readlink"
            | "tar"
            | "zip"
            | "unzip"
            | "gzip"
            | "curl"
            | "wget"
            | "rsync"
            | "scp"
            | "sftp"
            | "rclone"
            | "restic"
            | "borg"
            | "git"
            | "hg"
            | "svn"
            | "jj"
            | "gh"
            | "glab"
            | "npm"
            | "npx"
            | "pnpm"
            | "yarn"
            | "bun"
            | "deno"
            | "node"
            | "python"
            | "python3"
            | "perl"
            | "ruby"
            | "php"
            | "java"
            | "go"
            | "cargo"
            | "rustup"
            | "rustc"
            | "pip"
            | "pip3"
            | "pipx"
            | "uv"
            | "poetry"
            | "conda"
            | "gem"
            | "bundle"
            | "make"
            | "cmake"
            | "ninja"
            | "just"
            | "task"
            | "mvn"
            | "gradle"
            | "gradlew"
            | "dotnet"
            | "swift"
            | "zig"
            | "bazel"
            | "apt"
            | "apt-get"
            | "dpkg"
            | "dnf"
            | "yum"
            | "rpm"
            | "pacman"
            | "yay"
            | "paru"
            | "brew"
            | "zypper"
            | "apk"
            | "snap"
            | "flatpak"
            | "winget"
            | "choco"
            | "scoop"
            | "aws"
            | "gcloud"
            | "gsutil"
            | "az"
            | "terraform"
            | "helm"
            | "pulumi"
            | "psql"
            | "sqlite3"
            | "mysql"
            | "redis-cli"
            | "systemctl"
            | "journalctl"
            | "ollama"
            | "code"
            | "vim"
            | "nvim"
            | "nano"
            | "tessera"
            | "claude"
            | "codex"
    )
}

/// The first word of git, systemctl, docker and their like that is not an
/// option stands next to their name: `git -C x --no-pager push` → `git push`.
fn straightened(name: &str, args: &[String]) -> Vec<String> {
    let valued: &[&str] = match name {
        "git" => &[
            "-c",
            "-C",
            "--git-dir",
            "--work-tree",
            "--namespace",
            "--config-env",
        ],
        "systemctl" => &[
            "-H",
            "-M",
            "-t",
            "-p",
            "-s",
            "-n",
            "-o",
            "--host",
            "--machine",
            "--type",
            "--property",
            "--signal",
            "--lines",
            "--output",
            "--job-mode",
            "--root",
        ],
        "docker" => &[
            "-c",
            "-H",
            "-l",
            "--context",
            "--host",
            "--config",
            "--log-level",
        ],
        "docker-compose" | "compose" => &[
            "-f",
            "-p",
            "--file",
            "--project-name",
            "--profile",
            "--env-file",
            "--project-directory",
            "--parallel",
            "--ansi",
            "--progress",
        ],
        "kubectl" | "helm" => &[
            "-n",
            "-s",
            "--namespace",
            "--context",
            "--cluster",
            "--kubeconfig",
            "--user",
            "--server",
            "--kube-context",
        ],
        "gh" => &["-R", "--repo", "--hostname"],
        "npm" | "pnpm" | "yarn" | "bun" => &[
            "-C",
            "-w",
            "-F",
            "--prefix",
            "--workspace",
            "--dir",
            "--filter",
            "--cwd",
            "--registry",
        ],
        "cargo" => &["-C", "-Z", "--config", "--color"],
        "uv" | "poetry" | "gem" | "twine" | "terraform" | "pulumi" => {
            &["-C", "--directory", "--project", "--cwd"]
        }
        _ => return args.to_vec(),
    };
    let mut at = 0;
    while let Some(a) = args.get(at).filter(|a| a.starts_with(['-', '+'])) {
        at += 1 + usize::from(valued.contains(&a.as_str()));
    }
    let rest = &args[at.min(args.len())..];
    match rest.first() {
        Some(sub) if name == "docker" && sub == "compose" => {
            [vec![sub.clone()], straightened("compose", &rest[1..])].concat()
        }
        _ => rest.to_vec(),
    }
}

/// A command as the rules look at it: its words with one space between them,
/// and what a word holds (`-m 'git push'`) in one piece.
fn line(words: &[String]) -> String {
    let whole = |w: &String| w.replace(|c: char| c.is_whitespace() || ";&|".contains(c), "\u{1}");
    words.iter().map(whole).collect::<Vec<_>>().join(" ")
}

/// Whether a command leaves every name standing for the file it stood for
/// before: it reads, shows, waits, goes into a folder or takes files away.
fn still(words: &[String]) -> bool {
    let program = words.first().map_or("", String::as_str);
    let name = ["/usr/bin/", "/bin/"]
        .iter()
        .find_map(|dir| program.strip_prefix(dir))
        .unwrap_or(program);
    match name {
        "cd" => words.len() == 2 && !words[1].starts_with('-') && !words[1].contains(".."),
        "echo" | "printf" | "sleep" | "true" | "pwd" | "date" => true,
        "mkdir" | "rm" | "rmdir" | "unlink" => true,
        _ => super::policy::is_read_program(name),
    }
}

// ---- where it looks ---------------------------------------------------------------

/// What a program that only shows something is given to look at.
#[derive(Debug, PartialEq)]
enum Operands {
    /// Nothing, or what another part said.
    None,
    These {
        named: Vec<String>,
        /// And everything in the folders among them.
        through: bool,
    },
    /// An option this doesn't know may change what the next word is.
    Unclear,
    /// It isn't one of them.
    Other,
}

fn operands(name: &str, args: &[String], piped: bool) -> Operands {
    // Options with a value of their own; those that go into folders; and
    // whether it always does.
    let (valued, deep, always) = match name {
        "echo" | "printf" | "sleep" | "true" | "pwd" | "cd" | "date" | "test" | "[" => {
            return Operands::None;
        }
        "sort" | "uniq" | "cut" | "tr" | "tac" | "nl" | "column" if piped => {
            return Operands::None;
        }
        "find" => {
            let args = args
                .iter()
                .filter(|a| !matches!(a.as_str(), "-H" | "-L" | "-P"));
            let named = args.take_while(|a| !a.starts_with(['-', '(', '!']));
            let mut named: Vec<String> = named.cloned().collect();
            if named.is_empty() {
                named.push(".".into());
            }
            return Operands::These {
                named,
                through: true,
            };
        }
        "cat" | "wc" | "sha256sum" => ("", "", false),
        "head" | "tail" => ("nc", "", false),
        "ls" => ("wTI", "R", false),
        "grep" => ("ABCmefdD", "r", false),
        "du" => ("dBtX", "", true),
        "tree" => ("LPIo", "", true),
        "rg" => ("ABCEefgjMmrtTd", "", true),
        _ => return Operands::Other,
    };
    const LONG_ONES: &[&str] = &[
        "all",
        "almost-all",
        "count",
        "extended-regexp",
        "files-with-matches",
        "fixed-strings",
        "hidden",
        "human-readable",
        "ignore-case",
        "invert-match",
        "line-number",
        "no-filename",
        "no-ignore",
        "no-messages",
        "only-matching",
        "quiet",
        "recursive",
        "summarize",
        "with-filename",
        "word-regexp",
    ];
    const WITH_VALUES: &[&str] = &[
        "after-context",
        "before-context",
        "block-size",
        "bytes",
        "color",
        "context",
        "exclude",
        "exclude-dir",
        "format",
        "glob",
        "hide",
        "ignore",
        "include",
        "lines",
        "max-count",
        "max-depth",
        "sort",
        "time",
        "time-style",
        "type",
    ];
    let mut through = always;
    let mut pattern = !matches!(name, "grep" | "rg");
    let mut named = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            named.extend(args.by_ref().cloned());
        } else if let Some(long) = arg.strip_prefix("--") {
            // Also a shortened name: it could mean a list of files in a file.
            let known = match long.split_once('=') {
                Some((name, _)) => WITH_VALUES.contains(&name),
                None => LONG_ONES.contains(&long),
            };
            if !known {
                return Operands::Unclear;
            }
            through |= long == "recursive";
        } else if let Some(short) = arg.strip_prefix('-').filter(|s| !s.is_empty()) {
            // They follow links to wherever they lead, take the names of
            // files from a file, or go into folders by another word.
            let elsewhere: &[char] = match name {
                "grep" => &['R', 'f', 'd'],
                "ls" => &['L', 'H'],
                "sha256sum" => &['c'],
                "rg" => &['f', 'L'],
                _ => &[],
            };
            if short.contains(elsewhere) {
                return Operands::Unclear;
            }
            for (at, c) in short.char_indices() {
                if valued.contains(c) {
                    pattern |= c == 'e' && matches!(name, "grep" | "rg");
                    if at + c.len_utf8() == short.len() {
                        args.next();
                    }
                    break;
                }
                through |= deep.contains(c);
            }
        } else if arg != "-" {
            named.push(arg.clone());
        }
    }
    if !pattern && !named.is_empty() {
        named.remove(0);
    }
    if named.is_empty() {
        if piped || !(name == "ls" || through) {
            return Operands::None;
        }
        named.push(".".into());
    }
    Operands::These { named, through }
}

/// Everything a command looks at, as a person would say it: "looks through
/// everything in your home folder and reads notes.md".
pub(crate) fn says_where(looks: &[Look], project: &Path) -> String {
    let home = dirs::home_dir().map(|h| tidy(&h));
    let project = tidy(project);
    let named = |path: &Path| {
        let own = path.strip_prefix(&project).ok();
        let near = own.filter(|p| !p.as_os_str().is_empty());
        let name = match (
            near,
            home.as_deref().and_then(|h| path.strip_prefix(h).ok()),
        ) {
            (Some(near), _) => near.to_string_lossy().into_owned(),
            (None, Some(rest)) => Path::new("~").join(rest).to_string_lossy().into_owned(),
            _ => path.to_string_lossy().into_owned(),
        };
        crate_line(&name)
    };
    let inside = |path: &Path| {
        if home.as_deref() == Some(path) {
            "in your home folder".to_string()
        } else if path.parent().is_none() {
            "on this computer".into()
        } else if path == project {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            format!("in the folder {}", crate_line(&name))
        } else {
            format!("in the folder {}", named(path))
        }
    };
    let deep: Vec<&PathBuf> = looks
        .iter()
        .filter_map(|l| match l {
            Look::Through(path) => Some(path),
            _ => None,
        })
        .collect();
    let covered = |path: &Path| deep.iter().any(|d| path.starts_with(d));
    let (mut through, mut lists, mut some, mut files) = (vec![], vec![], vec![], vec![]);
    let add = |list: &mut Vec<String>, name: String| {
        if !list.contains(&name) {
            list.push(name);
        }
    };
    for look in looks {
        match look {
            Look::Through(path) if !deep.iter().any(|d| *d != path && path.starts_with(d)) => {
                add(&mut through, inside(path))
            }
            Look::Lists(path) if !covered(path) => add(&mut lists, inside(path)),
            Look::Some(path) if !covered(path) => add(&mut some, inside(path)),
            Look::File(path) if !covered(path) => add(&mut files, named(path)),
            _ => {}
        }
    }
    let mut says = Vec::new();
    for (what, list) in [
        ("looks through everything", through),
        ("shows what is", lists),
        ("reads files", some),
        ("reads", files),
    ] {
        if !list.is_empty() {
            says.push(format!("{what} {}", names(&list)));
        }
    }
    if says.is_empty() || looks.contains(&Look::Unclear) {
        says.push("reads files it only finds while it runs".into());
    }
    match says.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => says.concat(),
    }
}

/// Whether everything a part looks at is in the chat's own folder, and
/// nothing there looks like a password or key. Not where that folder holds
/// the home folder, and not where looking takes too long.
pub(crate) fn stays_inside(looks: &[Look], project: &Path, until: Instant) -> bool {
    let canonical = super::canonical;
    let project = canonical(project);
    if dirs::home_dir().is_some_and(|h| canonical(&h).starts_with(&project)) {
        return false;
    }
    looks.iter().all(|look| match look {
        Look::Unclear => false,
        Look::Lists(path) => canonical(path).starts_with(&project),
        Look::File(path) => {
            let path = canonical(path);
            path.starts_with(&project)
                && !crate::claude_code::looks_private(&path.to_string_lossy())
        }
        Look::Through(path) => {
            canonical(path).starts_with(&project) && nothing_private(path, true, &project, until)
        }
        Look::Some(path) => {
            canonical(path).starts_with(&project) && nothing_private(path, false, &project, until)
        }
    })
}

/// The first word of a command whose `*` or `{a,b}` finds a file that holds
/// passwords or keys.
pub(crate) fn finds(cmd: &str, cwd: &Path) -> Option<String> {
    let here = Here { cwd, project: cwd };
    let some = cmd.contains(WILD) || cmd.contains('{');
    some.then(|| read(cmd, cfg!(windows), Some(here)).finds)?
}

/// `deep`: the folders in it as well. Links count where the shell would
/// follow them, unless one leads to an ordinary file of the project.
fn nothing_private(folder: &Path, deep: bool, project: &Path, until: Instant) -> bool {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) => return e.kind() == std::io::ErrorKind::NotFound,
    };
    entries.into_iter().all(|entry| {
        let Ok((entry, kind)) = entry.and_then(|e| e.file_type().map(|kind| (e, kind))) else {
            return false;
        };
        let path = entry.path();
        Instant::now() < until
            && !crate::claude_code::looks_private(&path.to_string_lossy())
            && if kind.is_dir() {
                !deep || nothing_private(&path, true, project, until)
            } else {
                deep || !kind.is_symlink() || {
                    let to = super::canonical(&path);
                    to.starts_with(project)
                        && to.is_file()
                        && !crate::claude_code::looks_private(&to.to_string_lossy())
                }
            }
    })
}

// ---- what it deletes ------------------------------------------------------------

/// The folder a command works in: from the start folder, or absolute.
#[derive(Clone)]
struct Dir {
    /// What its shell's own variables hold.
    vars: HashMap<String, String>,
    /// `None`: it can't be told before the command runs.
    path: Option<PathBuf>,
    /// The `cd` that led here surely runs and works. If not, only what is
    /// joined to it with `&&` is known to run here.
    sure: bool,
}

impl Dir {
    fn start() -> Self {
        Self {
            vars: HashMap::new(),
            path: Some(PathBuf::new()),
            sure: true,
        }
    }

    /// Known to be another folder than the one it started in.
    fn moved(&self) -> bool {
        self.path
            .as_ref()
            .is_some_and(|p| !p.as_os_str().is_empty())
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Class {
    /// A build makes it again, or it is in a temporary folder.
    Spare,
    Inside,
    /// Everything in the project.
    All,
    Outside,
}

struct Target {
    name: String,
    class: Class,
    /// It lies outside the project, in a place that is known.
    outside: bool,
    folder: bool,
    files: usize,
    bytes: u64,
    /// More than were counted.
    more: bool,
    counted: bool,
}

struct Reader<'a> {
    windows: bool,
    here: Option<Here<'a>>,
    /// Looking at what is there ends then, for the whole command.
    until: Instant,
    /// For taking the text apart, and for looking at its commands.
    scans: Steps,
    looks: Steps,
    /// `HOME` and `USER` are the person's own: the command doesn't set them.
    own: bool,
    /// One per subshell.
    dirs: Vec<Dir>,
    /// Words of the commands read so far: what one of them may have made.
    said: Vec<String>,
    found: Vec<Target>,
    /// Deletions whose list only the command itself works out.
    lists: Vec<(Class, String)>,
    seen: bool,
    /// Every name in it stands for the same file from start to end.
    still: bool,
    /// `set -P`: from then on each `cd` is a `cd -P`.
    physical: bool,
    /// Only running it tells what one of its programs is.
    unclear: bool,
    /// The text that may come from: what no command here accounts for.
    loose: Vec<String>,
    parts: Parts,
}

impl Reader<'_> {
    fn commands(&mut self, text: &str, nesting: usize) {
        // The same words again on every level: that adds up.
        if nesting > NESTED || self.looks.take(8 * text.len() * nesting).is_none() {
            self.unclear = true;
            self.loose.push(text.to_string());
            return;
        }
        // What an earlier part of this pipe brings from elsewhere.
        let mut fetches = false;
        let level = self.dirs.len();
        let (commands, lost) = split(text, self.windows, &self.scans);
        self.unclear |= !lost.is_empty();
        self.loose.extend(lost);
        for (at, cmd) in commands.iter().enumerate() {
            while self.dirs.len() > level + cmd.low {
                self.dirs.pop();
            }
            // `cd build; rm -rf *` works where it was if there is no `build`,
            // and `cd build & rm -rf *` always does.
            if let Some(dir) = self.dirs.last_mut()
                && ((cmd.after != After::Worked && !dir.sure) || (cmd.beside && dir.moved()))
            {
                dir.path = None;
            }
            while self.dirs.len() < level + cmd.depth && !self.looks.out() {
                self.dirs.push(self.dir());
            }
            if self.looks.take(100 + cmd.words.len()).is_none() {
                self.unclear = true;
                let rest = commands[at..].iter().map(|c| c.words.join(" "));
                self.loose.extend(rest);
                break;
            }
            fetches &= cmd.piped;
            let program = unwrapped(&cmd.words).words;
            if let Some(name) = program.first().map(|w| base(w)) {
                let given = program[1..].iter().all(|a| a.starts_with('-'));
                self.parts.fetched |= fetches && given && (is_shell(&name) || runs_text(&name));
                fetches |= matches!(name.as_str(), "curl" | "wget");
            }
            self.command(cmd, commands[..at].last(), nesting);
            if self.parts.finds.is_none() {
                self.parts.finds = self.finds(cmd, commands.get(at + 1));
            }
            let looks = self.looks_at(cmd);
            self.reads(cmd, &looks);
            self.parts.looks.extend(looks);
            self.still &= still(&cmd.words);
            self.said.extend(cmd.words.iter().cloned());
        }
        self.dirs.truncate(level.max(1));
    }

    /// The first of its words that stands for a password or key file. `next`:
    /// what comes after it.
    fn finds(&self, cmd: &Cmd, next: Option<&Cmd>) -> Option<String> {
        let first = |cmd: &Cmd| {
            let words = unwrapped(&cmd.words).words;
            words.first().map(|w| base(w)).unwrap_or_default()
        };
        if cmd.wild.is_empty()
            || only_names(&first(cmd), &cmd.words)
                && !next.is_some_and(|n| n.piped && first(n) == "xargs")
        {
            return None;
        }
        let dir = home(self.dirs.last()?.path.as_ref()?);
        let dir = self.here?.cwd.join(dir);
        let private = |path: &Path| {
            let to = super::canonical(path);
            [path, &to]
                .iter()
                .any(|p| crate::claude_code::looks_private(&p.to_string_lossy()))
        };
        // (`*)` in a `case` stands where a program's name does.)
        let words = cmd.wild.iter().filter(|w| cmd.words.first() != Some(w));
        for word in words.filter(|w| w.len() <= LONG) {
            if Instant::now() > self.until {
                return None;
            }
            for one in braces(&self.expand(word)) {
                let path = dir.join(home(Path::new(&one)));
                let name = last_name(&one);
                let found = match name.contains(WILD) {
                    true => self.listed(path.parent()?, name),
                    false => vec![path],
                };
                if found.iter().any(|p| private(p)) {
                    return Some(word.clone());
                }
            }
        }
        None
    }

    /// What a wildcard stands for in a folder.
    fn listed(&self, folder: &Path, name: &str) -> Vec<PathBuf> {
        let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
        entries
            .take_while(|_| Instant::now() < self.until)
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                // A shell's `*` leaves out what starts with a dot.
                (name.starts_with('.') || !n.starts_with('.')) && matches(name, &n)
            })
            .map(|e| e.path())
            .collect()
    }

    /// Where the commands work now, for another shell that starts there.
    fn dir(&self) -> Dir {
        let dir = self.dirs.last().cloned().unwrap_or_else(Dir::start);
        self.looks.take(10 + 40 * dir.vars.len());
        dir
    }

    /// Whether a word read so far is like this. `true` when there is no
    /// looking through all of them any more.
    fn any_said(&self, like: impl Fn(&String) -> bool) -> bool {
        self.looks.take(2 * self.said.len()).is_none() || self.said.iter().any(like)
    }

    /// Text for another shell: where that one goes, this one doesn't, and it
    /// doesn't know this one's variables.
    fn apart(&mut self, text: &str, nesting: usize) {
        let mut dir = self.dir();
        dir.vars.clear();
        self.dirs.push(dir);
        self.commands(text, nesting);
        self.dirs.pop();
    }

    fn command(&mut self, cmd: &Cmd, before: Option<&Cmd>, nesting: usize) {
        if self.looks.take(40 * cmd.words.len()).is_none() {
            self.unclear = true;
            self.loose.push(cmd.words.join(" "));
            return;
        }
        let mut un = unwrapped(&cmd.words);
        // `a=rm; $a -rf photos`: a name this command itself gave.
        for _ in 0..4 {
            let Some(first) = un.words.first().filter(|w| w.contains('$')) else {
                break;
            };
            let named = self.expand(first);
            if named == *first || unknown(&named) {
                break;
            }
            let mut words: Vec<String> = named.split_whitespace().map(String::from).collect();
            words.extend_from_slice(&un.words[1..]);
            let next = unwrapped(&words);
            un.around.extend(next.around);
            (un.words, un.text) = (next.words, next.text);
        }
        self.loose.extend(cmd.fed.clone());
        self.lines(cmd, &un);
        if let Some(text) = un.text {
            self.apart(&text, nesting + 1);
            return;
        }
        let words = un.words.as_slice();
        let Some(first) = words.first() else {
            // Nothing but assignments: known to what follows.
            for (name, value) in cmd.words.iter().filter_map(|w| assignment(w)) {
                let mut value = self.expand(value);
                self.loose.push(value.clone());
                let Some(dir) = self.dirs.last_mut() else {
                    return;
                };
                // Which of two values it has depends on how the command goes.
                if dir.vars.get(name).is_some_and(|old| *old != value) {
                    value = format!("${name}");
                }
                dir.vars.insert(name.to_string(), value);
            }
            return;
        };
        let args = &words[1..];
        let name = base(first);
        let from = before.filter(|_| cmd.piped);
        if !plain_name(first) {
            self.unclear = true;
            self.loose.push(words.join(" "));
            self.loose.extend(from.map(|b| b.words.join(" ")));
            // `/bin/r?`
            if DELETERS
                .iter()
                .any(|d| name.contains(WILD) && matches(&name, d))
            {
                self.rm(args);
            }
            return;
        }
        if matches!(name.as_str(), "for" | "set" | "read") {
            self.loose.push(args.join(" "));
            self.loose.extend(from.map(|b| b.words.join(" ")));
        }
        self.code(first, args, cmd.piped);
        match name.as_str() {
            "set" => {
                let says = |a: &String| a == "physical" || a.starts_with('-') && a.contains('P');
                self.physical |= !self.windows && args.iter().any(says);
            }
            "cd" if args.is_empty() && !self.windows => self.cd(&["~".into()], false),
            "cd" | "pushd" | "chdir" | "set-location" | "sl" => {
                let decided = |w: &String| {
                    matches!(
                        w.as_str(),
                        "if" | "then" | "else" | "do" | "while" | "until" | "for" | "case"
                    )
                };
                let runs = cmd.after == After::Always
                    && words.len() == cmd.words.len()
                    && !self.any_said(decided);
                self.cd(args, runs)
            }
            "popd" => self.cd(&[], false),
            "rm" | "unlink" | "shred" if !self.windows => self.rm(args),
            "rm" | "ri" | "remove-item" | "del" | "erase" | "rd" | "rmdir" if self.windows => {
                self.windows_delete(&name, args, cmd.piped, before)
            }
            "find" => self.find_delete(args),
            "fd" | "fdfind" => {
                if let Some(run) = args
                    .iter()
                    .position(|a| matches!(a.as_str(), "-x" | "-X" | "--exec" | "--exec-batch"))
                    && deletes_program(&args[run + 1..])
                {
                    self.list(Class::Inside, "the files it finds".into());
                }
            }
            "xargs" | "parallel" => {
                if deletes_program(xargs_program(args)) {
                    // The same spare things, found by name before.
                    let spare = before.is_some_and(|b| {
                        let b = unwrapped(&b.words).words;
                        b.first().is_some_and(|f| base(f) == "find") && find_spares(&b[1..])
                    });
                    self.seen = true;
                    if !spare {
                        self.list(Class::Inside, "the files another command lists".into());
                    }
                }
            }
            "eval" => {
                let text = self.expand(&args.join(" "));
                self.commands(&text, nesting + 1);
            }
            "trap" => {
                if let Some(text) = args.first().filter(|a| !a.starts_with('-')) {
                    self.commands(&text.clone(), nesting + 1);
                }
            }
            shell if is_shell(shell) => {
                let run = args.iter().position(|a| {
                    let l = a.to_ascii_lowercase();
                    l == "/c"
                        || l == "-command"
                        || (l.starts_with('-') && !l.starts_with("--") && l.ends_with('c'))
                });
                if let Some(run) = run {
                    let text = if matches!(shell, "cmd" | "pwsh" | "powershell") {
                        args[run + 1..].join(" ")
                    } else {
                        args.get(run + 1).cloned().unwrap_or_default()
                    };
                    self.apart(&text, nesting + 1);
                } else if !args.iter().any(|a| !a.starts_with('-')) {
                    // It runs what it is given to read.
                    if let Some(text) = &cmd.fed {
                        self.apart(&text.clone(), nesting + 1);
                    }
                    if let Some(b) = from {
                        let b = unwrapped(&b.words).words;
                        let says = b.first().map(|w| base(w));
                        if matches!(says.as_deref(), Some("echo" | "printf")) {
                            self.apart(&b[1..].join(" ").replace("\\n", "\n"), nesting + 1);
                        }
                    }
                }
            }
            // Another computer, a container or another user's view: none of
            // the names can be looked up here.
            "ssh" | "docker" | "podman" | "kubectl" | "su" | "chroot" | "nsenter" | "distrobox"
            | "toolbox" => {
                let inner = args
                    .iter()
                    .enumerate()
                    .find(|(_, a)| base(a) == "rm" || a.contains("rm -") || a.contains("-delete"));
                if let Some((at, word)) = inner {
                    let text = if base(word) == "rm" {
                        args[at..].join(" ")
                    } else {
                        word.clone()
                    };
                    let (here, from, lists) =
                        (self.here.take(), self.found.len(), self.lists.len());
                    // `docker rm` removes a container, not files.
                    if !(at == 0 && base(word) == "rm" && name != "ssh") {
                        self.apart(&text, nesting + 1);
                    }
                    self.here = here;
                    for t in &mut self.found[from..] {
                        t.class = Class::Outside;
                    }
                    for l in &mut self.lists[lists..] {
                        l.0 = Class::Outside;
                    }
                }
            }
            _ if keeps_its_words(&name) => {}
            // A program nobody here knows may start another one.
            _ => {
                for (at, word) in args.iter().enumerate() {
                    let starts = |w: &str| {
                        let w = base(w);
                        DELETERS.contains(&w.as_str())
                            || is_shell(&w)
                            || matches!(w.as_str(), "find" | "xargs" | "git" | "sudo" | "env")
                    };
                    if starts(word) {
                        let inner = Cmd {
                            words: args[at..].to_vec(),
                            ..Cmd::default()
                        };
                        if nesting < NESTED {
                            self.command(&inner, None, nesting + 1);
                        }
                        break;
                    }
                    if word.contains(' ') && word.split_whitespace().next().is_some_and(starts) {
                        self.apart(&word.clone(), nesting + 1);
                    }
                }
            }
        }
    }

    /// What the rules look at: this command from each of its programs on, and
    /// the files it writes.
    fn lines(&mut self, cmd: &Cmd, un: &Unwrapped) {
        let mut own: Vec<String> = Vec::new();
        if let Some(first) = un.words.first() {
            let name = base(first);
            let args = straightened(&name, &un.words[1..]);
            // A program's folder counts where a script lies.
            let script = first.starts_with(['.', '/', '~']) && first.contains('.');
            if script {
                own = un.words.clone();
                self.parts.lines.push(line(&own));
            }
            own = [vec![name], args].concat();
        }
        // Of a wrapper only what it wraps matters: `sudo`, whatever it starts.
        for (at, wrapper) in un.around.iter().enumerate() {
            let next = un.around.get(at + 1).or(own.first()).cloned();
            let words: Vec<String> = [wrapper.clone()].into_iter().chain(next).collect();
            self.parts.lines.push(line(&words));
        }
        if !own.is_empty() {
            self.parts.lines.push(line(&own));
        }
        // Where a `cd` led, names say less than they are.
        let moved = self.dirs.last().is_some_and(Dir::moved);
        let named = |w: &String| {
            let w = self.expand(w);
            match self.place(&w) {
                Some(p) if moved && !w.starts_with('-') && !absolute(&w) => {
                    p.to_string_lossy().into_owned()
                }
                _ => w,
            }
        };
        let mut more: Vec<String> = Vec::new();
        if matches!(
            own.first().map(String::as_str),
            Some("tee" | "cp" | "mv" | "install" | "ln" | "sed")
        ) {
            let args: Vec<String> = own[1..].iter().map(named).collect();
            more.push(line(&[vec![own[0].clone()], args].concat()));
        }
        more.extend(cmd.outs.iter().map(|f| format!("> {}", line(&[named(f)]))));
        self.parts.lines.extend(more);
    }

    /// Whose code `program` starts, if it is one that runs code.
    fn code(&mut self, program: &str, args: &[String], piped: bool) {
        let name = base(program);
        let language = match name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.') {
            "" => "source",
            language => language,
        };
        if !matches!(
            language,
            "python" | "perl" | "ruby" | "node" | "source" | "sh" | "bash" | "zsh" | "fish"
        ) {
            let script = program.starts_with("./")
                || program.starts_with(".\\")
                || [".sh", ".py", ".pl", ".rb", ".js", ".ps1", ".bat", ".cmd"]
                    .iter()
                    .any(|end| name.ends_with(end));
            if script {
                self.runs(self.whose(program));
            }
            return;
        }
        let asks = |a: &String| matches!(a.as_str(), "--version" | "-V" | "-v" | "--help" | "-h");
        if !args.is_empty() && !program.contains('/') && args.iter().all(asks) {
            self.parts.only_asks = true;
            return;
        }
        // Options that hold the code themselves, those that name code to load
        // first, and others with a word of their own.
        let holds = |a: &str| match language {
            _ if a == "-" => true,
            "node" => {
                matches!(a, "-e" | "-p" | "-pe")
                    || a.starts_with("--eval")
                    || a.starts_with("--print")
            }
            _ if a.starts_with("--") => false,
            "perl" | "ruby" => {
                !a.starts_with("-I")
                    && !a.starts_with("-M")
                    && !a.starts_with("-r")
                    && a.starts_with('-')
                    && a.contains(['e', 'E'])
            }
            "python" => a.starts_with("-c") || (a.starts_with('-') && a.ends_with('c')),
            _ => a == "-s" || (a.starts_with('-') && a.ends_with('c')),
        };
        let (loads, valued): (&[&str], &[&str]) = match language {
            "python" => (&[], &["-X", "-W"]),
            "node" => (&["-r", "--require", "--import", "--loader"], &["-C"]),
            "perl" | "ruby" => (&["-I", "-r"], &[]),
            _ => (&["--rcfile", "--init-file"], &["-o", "-O"]),
        };
        let mut words = args.iter();
        let mut code = None;
        while let Some(a) = words.next() {
            if holds(a) {
                code = Some(Code::Inline);
                break;
            }
            if !a.starts_with('-') {
                code = Some(self.whose(a));
                break;
            }
            let (option, value) = match a.split_once('=') {
                Some((option, value)) => (option, Some(value)),
                None => (a.as_str(), None),
            };
            if loads.contains(&option) {
                if let Some(first) = value.or_else(|| words.next().map(String::as_str)) {
                    self.runs(self.whose(first));
                }
            } else if valued.contains(&option) {
                words.next();
            }
        }
        // `node --test` takes the project's, `… | sh` what it is given.
        self.runs(code.unwrap_or(if args.is_empty() || piped {
            Code::Inline
        } else {
            Code::Project
        }));
    }

    fn runs(&mut self, code: Code) {
        if !self.parts.code.contains(&code) {
            self.parts.code.push(code);
        }
    }

    fn whose(&self, script: &str) -> Code {
        match self.class(script) {
            Class::Outside => Code::Elsewhere,
            Class::Spare if in_temp(&self.expand(script)) => Code::Elsewhere,
            _ => Code::Project,
        }
    }

    /// Where a command looks that does nothing else.
    fn looks_at(&mut self, cmd: &Cmd) -> Vec<Look> {
        let words = unwrapped(&cmd.words).words;
        let Some((name, args)) = words.split_first().map(|(w, args)| (base(w), args)) else {
            return Vec::new();
        };
        match operands(&name, args, cmd.piped) {
            Operands::None => Vec::new(),
            Operands::Other => {
                self.parts.does_more = true;
                Vec::new()
            }
            Operands::Unclear => vec![Look::Unclear],
            Operands::These { named, through } => {
                self.looks.take(100 * named.len());
                let mut looks = Vec::new();
                for word in &named {
                    let look = self.look(word, &name, through);
                    // The shell writes out what `*` stands for: a link
                    // among that is followed, also by `grep -r`.
                    if through && let Look::Some(path) = &look {
                        looks.push(Look::Through(path.clone()));
                    }
                    looks.push(look);
                }
                looks
            }
        }
    }

    fn look(&self, word: &str, name: &str, through: bool) -> Look {
        let word = self.expand(word);
        // What `*` stands for is in the folder before it.
        let wild = word.find(|c| WILD.contains(&c) || c == '{');
        let place = match wild.filter(|_| !word.starts_with("${HOME}")) {
            // `*/x` may go through a link.
            Some(at) if word[at..].contains('/') => return Look::Unclear,
            Some(at) => match word[..at].rfind('/') {
                Some(0) => "/",
                Some(end) => &word[..end],
                None => ".",
            },
            None => word.as_str(),
        };
        let path = Some(place)
            .filter(|p| p.len() <= LONG && !unknown(p) && !self.looks.out())
            .and_then(|p| match p.split(['/', '\\']).any(|step| step == "..") {
                // After a link, `..` is where the link leads.
                true => {
                    let dir = self.dirs.last()?.path.as_ref()?;
                    let dir = self.here?.cwd.join(home(dir));
                    Some(super::canonical(&dir.join(home(Path::new(p)))))
                }
                false => self.lexical(p).and_then(|p| self.full(&p)),
            });
        match path {
            None => Look::Unclear,
            Some(path) if wild.is_some() => Look::Some(path),
            Some(path) if through && !path.is_file() => Look::Through(path),
            Some(path) if name == "ls" && !path.is_file() => Look::Lists(path),
            Some(path) => Look::File(path),
        }
    }

    fn reads(&mut self, cmd: &Cmd, looks: &[Look]) {
        let read = |w: &str| super::policy::is_read_program(&base(w));
        // Also inside a text another program may run (`ssh box 'cat x'`).
        let names = |w: &String| {
            w.split(|c: char| c.is_whitespace() || "\"';|&()<>=`".contains(c))
                .any(read)
        };
        let words = unwrapped(&cmd.words).words;
        let program = words.first().map(|w| base(w)).unwrap_or_default();
        let named = match program.as_str() {
            "echo" | "printf" => false,
            // A message for a commit is no command.
            "git" => words[1..]
                .iter()
                .find(|w| !w.starts_with('-'))
                .is_some_and(names),
            _ => cmd.words.iter().any(names),
        };
        if !named {
            return;
        }
        // `… | tail -25` shows what another part said, and opens no file.
        let shortens = cmd.piped
            && read(&program)
            && super::policy::read_operands(&words).is_some_and(|files| files.is_empty());
        if !shortens {
            let dir = self.dirs.last().and_then(|d| d.path.as_ref());
            let at = match dir {
                Some(path) => path.to_string_lossy().into_owned(),
                // Wherever what came before leads to.
                None => {
                    let said = self.said.iter().map(String::len).sum::<usize>();
                    self.looks.take(self.said.len() + said / 8);
                    format!("? {}", self.said.join("\n"))
                }
            };
            let named = super::policy::read_operands(&cmd.words);
            let files = named.zip(dir).zip(self.here).map(|((files, dir), here)| {
                let dir = here.cwd.join(home(dir));
                files.iter().map(|f| dir.join(f)).collect()
            });
            self.parts.reads.push(Read {
                key: format!("{at}\n{}", cmd.words.join("\n")),
                files,
                looks: match looks {
                    // `xargs cat`, `ssh box 'cat x'`
                    [] => vec![Look::Unclear],
                    looks => looks.to_vec(),
                },
            });
            if looks.is_empty() {
                self.parts.looks.push(Look::Unclear);
            }
        }
    }

    fn list(&mut self, class: Class, words: String) {
        self.seen = true;
        let all = self.looks.take(2 * self.lists.len()).is_none();
        if all || !self.lists.iter().any(|l| l.1 == words) {
            self.lists.push((class, words));
        }
    }

    /// `runs`: nothing before it decides whether it does.
    fn cd(&mut self, args: &[String], runs: bool) {
        // (`cd /d D:\x`: cmd's sign for another drive. Alone it is Git Bash's `/d`.)
        let sign = |a: &&String| self.windows && args.len() > 1 && a.eq_ignore_ascii_case("/d");
        // `cd -P data`: to where a link leads, and a `..` goes on from there. (PowerShell's `-Path` is another word.)
        let real = |a: &String| a.starts_with('-') && a.contains('P') && a.len() < 5;
        let physical = self.physical || !self.windows && args.iter().any(real);
        let mut args = args.iter().filter(|a| !sign(a));
        let target = args.find(|a| !a.starts_with('-') || a.len() == 1);
        let path = target.filter(|t| *t != "-" && !physical).and_then(|t| {
            let t = self.expand(t);
            (!unknown(&t)).then(|| self.lexical(&t)).flatten()
        });
        let path = path.filter(|p| p.as_os_str().len() <= LONG && self.looks.take(500).is_some());
        // It is there now, or a `mkdir` before made it.
        let made = |w: &String| {
            let name = target.map_or("", |t| t.trim_end_matches('/'));
            w.strip_prefix(name)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        let there = path
            .as_ref()
            .and_then(|p| self.full(p))
            .is_some_and(|p| p.is_dir())
            // (`cd C:\; …` for another computer: a drive is there.)
            || target.is_some_and(|t| self.everything(t))
            || (!self.looks.out() && self.any_said(|w| w == "mkdir") && self.any_said(made));
        if let Some(dir) = self.dirs.last_mut() {
            dir.path = path;
            dir.sure = runs && there;
        }
    }

    fn rm(&mut self, args: &[String]) {
        let mut options = true;
        let mut recursive = false;
        let mut targets = Vec::new();
        let mut skip = false;
        for a in args {
            if std::mem::take(&mut skip) {
                continue;
            }
            if options && a == "--" {
                options = false;
            } else if options && a.starts_with("--") {
                recursive |= a.len() > 3 && "--recursive".starts_with(a.as_str());
            } else if options && a.starts_with('-') && a.len() > 1 {
                recursive |= a.contains(['r', 'R']);
                // `shred -n 3 file`
                skip = matches!(a.as_str(), "-n" | "-s");
            } else {
                // A list in a list in a list: as it stands, which nobody can look up.
                let many = a.matches('{').count() > 8
                    || (a.contains('{') && self.looks.take(1000 * a.len()).is_none());
                targets.extend(if many { vec![a.clone()] } else { braces(a) });
            }
        }
        self.parts.wipes |= recursive && targets.iter().any(|t| self.everything(t));
        self.targets(&targets, recursive);
    }

    /// The whole computer, a drive, or the home folder (or what that is in).
    fn everything(&self, word: &str) -> bool {
        let Some(path) = self.place(&self.expand(word)) else {
            return false;
        };
        let all =
            |name: &std::ffi::OsStr| name == "*" || name == ".*" || (self.windows && name == "*.*");
        let place = |path: &Path| match path.parent() {
            Some(folder) if path.file_name().is_some_and(all) => folder.to_path_buf(),
            _ => path.to_path_buf(),
        };
        // As it is written, for another computer too.
        let named = place(&path);
        let whole = ["/", "~", "$HOME", "${HOME}"]
            .iter()
            .any(|p| named == Path::new(p))
            || (self.windows && super::policy::windows_root(&named.to_string_lossy()));
        // As this one has it: `/` is `C:\` on Windows.
        whole
            || self.full(&path).is_some_and(|path| {
                let here = place(&path);
                (here.has_root() && here.parent().is_none())
                    || (self.windows && super::policy::windows_root(&here.to_string_lossy()))
                    || dirs::home_dir().is_some_and(|home| holds(&here, &home))
            })
    }

    fn windows_delete(&mut self, name: &str, args: &[String], piped: bool, before: Option<&Cmd>) {
        // cmd's own commands take `/x` switches; for `rm` (Git Bash) and
        // PowerShell a leading `/` starts a path (`/c/Users`).
        let switches = matches!(name, "del" | "erase" | "rd" | "rmdir");
        let mut recursive = false;
        let mut targets = Vec::new();
        let mut skip = false;
        for a in args {
            let l = a.to_ascii_lowercase();
            if std::mem::take(&mut skip) {
                continue;
            }
            if l == "/s" {
                recursive = true;
            } else if l.starts_with('-') && l.len() > 1 {
                // `-Recurse` (or any start of it), or a cluster of short
                // flags with an r, as Git Bash's `rm -rf` (not `-Force`).
                recursive |= l.starts_with("-rec")
                    || (l.len() <= 4
                        && l[1..].chars().all(|c| c.is_ascii_alphabetic())
                        && l.contains('r'));
                skip = matches!(
                    l.as_str(),
                    "-erroraction"
                        | "-ea"
                        | "-errorvariable"
                        | "-ev"
                        | "-exclude"
                        | "-include"
                        | "-filter"
                        | "-stream"
                        | "-warningaction"
                        | "-wa"
                );
            } else if !(switches && a.starts_with('/')) {
                targets.extend(
                    a.split(',')
                        .filter(|t| !t.is_empty())
                        .flat_map(braces)
                        .collect::<Vec<_>>(),
                );
            }
        }
        if targets.is_empty() && piped && !switches {
            // `Get-ChildItem dist | Remove-Item`.
            let mut wipes = false;
            let spare = before.is_some_and(|b| {
                let lists = matches!(
                    base(&b.words[0]).as_str(),
                    "get-childitem" | "gci" | "ls" | "dir" | "get-item" | "gi"
                );
                let mut from = b.words[1..].iter().filter(|w| !w.starts_with('-'));
                // `Get-ChildItem C:\ | Remove-Item -Recurse`, with nothing
                // that picks some of them.
                let picks = b.words[1..].iter().any(|w| {
                    let w = w.to_ascii_lowercase();
                    w.starts_with('-') && !w.starts_with("-r") && !w.starts_with("-fo")
                });
                wipes = lists && recursive && !picks && from.clone().any(|w| self.everything(w));
                lists
                    && from.clone().next().is_some()
                    && from.all(|w| self.class(w) == Class::Spare)
            });
            self.parts.wipes |= wipes;
            self.seen = true;
            if !spare {
                self.list(Class::Inside, "the files another command lists".into());
            }
            return;
        }
        // cmd's `rd` without `/s` only takes empty folders.
        if matches!(name, "rd" | "rmdir") && !recursive {
            self.seen = true;
            return;
        }
        self.parts.wipes |= recursive
            && targets
                .iter()
                .any(|t| super::policy::windows_root(&self.expand(t)) || self.everything(t));
        self.targets(&targets, recursive);
    }

    fn targets(&mut self, targets: &[String], recursive: bool) {
        self.seen = true;
        for raw in targets {
            if self.looks.take(500).is_none() {
                self.list(Class::Outside, "more than can be looked at".into());
                break;
            }
            let named = self.expand(raw);
            let there = self.on_disk(&named);
            // `OLD="a b"; rm -rf $OLD` is two, unless one is called that.
            if raw.contains('$')
                && !unknown(&named)
                && named.trim().contains(char::is_whitespace)
                && there.as_ref().is_none_or(Vec::is_empty)
            {
                let each: Vec<String> = named.split_whitespace().map(String::from).collect();
                self.targets(&each, recursive);
                continue;
            }
            let class = if spare_files(&named) {
                Class::Spare
            } else {
                self.class(raw)
            };
            let mut target = Target {
                name: self.shown(raw, &named),
                class,
                outside: class == Class::Outside && self.beside(&named),
                folder: recursive && !plain_file(&named),
                files: 0,
                bytes: 0,
                more: false,
                counted: false,
            };
            match there {
                // Nothing there, and nothing before it that could have made
                // it: nothing to lose.
                Some(paths) if paths.is_empty() => {
                    if class != Class::All && !self.made(&named) {
                        continue;
                    }
                }
                Some(paths) => {
                    let mut count = Count::new(self.until);
                    let mut folder = false;
                    for p in &paths {
                        let dir = std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir());
                        folder |= dir;
                        // Without `-r` it takes the files only.
                        if recursive || !dir {
                            count.add(p);
                        }
                    }
                    target.folder = folder && recursive;
                    (target.files, target.bytes, target.more) =
                        (count.files, count.bytes, count.more);
                    target.counted = true;
                }
                // How many those are, nobody can say here.
                None if !target.folder && several(&named) => target.files = MANY,
                None => {}
            }
            self.found.push(target);
        }
    }

    /// A target's name for the person: as it was written, unless only its
    /// value says anything, or the command went to another folder first.
    fn shown(&self, raw: &str, named: &str) -> String {
        let moved = self.dirs.last().is_some_and(Dir::moved);
        if unknown(named) {
            raw.to_string()
        } else if let Some(path) = self.past_links(named) {
            path.to_string_lossy().into_owned()
        } else if moved
            && !absolute(named)
            && let Some(path) = self.lexical(named)
        {
            path.to_string_lossy().into_owned()
        } else if raw.starts_with('$') {
            named.to_string()
        } else {
            raw.to_string()
        }
    }

    /// Whether this command itself may have put something there before.
    fn made(&self, path: &str) -> bool {
        let fixed = path.split(WILD).next().unwrap_or("");
        [last_name(fixed), last_name(path).trim_matches(WILD)]
            .into_iter()
            .find(|name| !name.is_empty())
            .is_some_and(|name| self.any_said(|w| w.contains(name)))
    }

    fn find_delete(&mut self, args: &[String]) {
        let from = args
            .iter()
            .position(|a| a.starts_with('-') || a == "(" || a == "!")
            .unwrap_or(args.len());
        let tests = &args[from..];
        let deletes = tests.iter().any(|a| a == "-delete")
            || tests.iter().enumerate().any(|(n, a)| {
                matches!(a.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")
                    && deletes_program(&tests[n + 1..tests.len().min(n + 17)])
            });
        if !deletes {
            return;
        }
        self.seen = true;
        if find_spares(args) {
            return;
        }
        let here = [".".to_string()];
        let roots: &[String] = if from == 0 { &here } else { &args[..from] };
        // Everything there: nothing in it says which files. (`-maxdepth 1`
        // doesn't where whole folders go.)
        let has = |names: &[&str]| tests.iter().any(|a| names.contains(&a.as_str()));
        let whole = has(&["-r", "-rf", "-fr"]) && !has(&["-type"]);
        let picks = |a: &&String| {
            a.starts_with('-')
                && !(whole && a.as_str() == "-maxdepth")
                && !matches!(
                    a.as_str(),
                    "-delete"
                        | "-exec"
                        | "-execdir"
                        | "-type"
                        | "-mindepth"
                        | "-xdev"
                        | "-mount"
                        | "-depth"
                        | "-print"
                        | "-print0"
                        | "--"
                        | "-r"
                        | "-f"
                        | "-rf"
                        | "-fr"
                )
        };
        self.parts.wipes |=
            !tests.iter().any(|a| picks(&a)) && roots.iter().any(|r| self.everything(r));
        let names: Vec<&String> = tests
            .iter()
            .enumerate()
            .filter(|(n, _)| *n > 0 && matches!(tests[n - 1].as_str(), "-name" | "-iname"))
            .map(|(_, a)| a)
            .collect();
        let named = !tests.iter().any(|a| turns(a) || other(a)) && !names.is_empty();
        for root in roots {
            let class = match self.class(root) {
                // Not the folder itself, only what it finds there.
                Class::All => Class::Inside,
                class => class,
            };
            // `/tmp` itself, by name.
            if class == Class::Spare || (named && temp_root(&self.expand(root))) {
                continue;
            }
            let place = match root.as_str() {
                "." | "./" => "this folder".to_string(),
                other => crate_line(other),
            };
            let what = match names.as_slice() {
                [one] if named => format!("everything named {} in {place}", crate_line(one)),
                _ => format!("the files it finds in {place}"),
            };
            self.list(class, what);
        }
    }

    /// `$NAME` and `${NAME}` of this command's own variables filled in.
    fn expand(&self, word: &str) -> String {
        let word = &*match self.own {
            true => own_home(word),
            false => word.into(),
        };
        let vars = self.dirs.last().map(|d| &d.vars);
        let Some(vars) = vars.filter(|v| !v.is_empty() && word.contains('$')) else {
            return word.to_string();
        };
        let (mut out, mut rest) = (String::new(), word);
        while let Some(at) = rest.find('$') {
            out.push_str(&rest[..at]);
            let after = &rest[at + 1..];
            let open = after.starts_with('{');
            let from = &after[usize::from(open)..];
            let end = from
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(from.len());
            let (name, next) = from.split_at(end);
            let next = match open {
                true => ["}", ":?}"].iter().find_map(|e| next.strip_prefix(e)),
                false => Some(next),
            };
            // One made of others that are made of others grows without end.
            let value = vars
                .get(name)
                .filter(|v| out.len() + v.len() <= word.len() + LONG);
            match (value, next) {
                (Some(value), Some(next)) => {
                    out.push_str(value);
                    rest = next;
                }
                _ => {
                    out.push('$');
                    rest = after;
                }
            }
        }
        out + rest
    }

    /// Where `word` is: from the start folder, or absolute.
    fn place(&self, word: &str) -> Option<PathBuf> {
        self.past_links(word).or_else(|| self.lexical(word))
    }

    /// Where a word with a `..` after a link leads: beside what the link leads
    /// to, not beside the link. (`cd` goes by the letters, and so does Windows.)
    fn past_links(&self, word: &str) -> Option<PathBuf> {
        let goes_back = word.split('/').any(|step| step == "..");
        if !goes_back || self.windows || word.len() > LONG || unknown(word) || self.looks.out() {
            return None;
        }
        let dir = self.here?.cwd.join(home(self.dirs.last()?.path.as_ref()?));
        let path = dir.join(home(Path::new(word)));
        super::two_places(&path).then(|| match (path.parent(), path.file_name()) {
            // (Of a link itself the place is meant, not what it leads to.)
            (Some(folder), Some(name)) => super::canonical(folder).join(name),
            _ => super::canonical(&path),
        })
    }

    /// [`Self::place`] without looking, by its letters alone.
    fn lexical(&self, word: &str) -> Option<PathBuf> {
        let slashed = if self.windows {
            word.replace('\\', "/")
        } else {
            word.to_string()
        };
        if absolute(&slashed) {
            return Some(tidy(Path::new(&slashed)));
        }
        let dir = self.dirs.last()?.path.as_ref()?;
        Some(tidy(&dir.join(slashed)))
    }

    fn class(&self, word: &str) -> Class {
        let word = self.expand(word);
        let slashed = word.replace('\\', "/");
        if in_temp(&slashed) && !self.in_project(&slashed) {
            return Class::Spare;
        }
        if unknown(&slashed) {
            return Class::Outside;
        }
        let Some(path) = self.place(&slashed) else {
            // An unknown folder: only its name speaks for it.
            return if rebuilt(Path::new(&slashed)) {
                Class::Spare
            } else {
                Class::Outside
            };
        };
        let outside = |path: &Path| {
            if in_temp(&path.to_string_lossy()) {
                Class::Spare
            } else {
                Class::Outside
            }
        };
        let rel = match self.here {
            Some(here) => {
                let full = tidy(&here.cwd.join(home(&path)));
                match full.strip_prefix(tidy(here.project)) {
                    Ok(rel) => rel.to_path_buf(),
                    Err(_) => return outside(&path),
                }
            }
            None if path.has_root() || absolute(&path.to_string_lossy()) => {
                return outside(&path);
            }
            None => path,
        };
        let mut parts = rel.components();
        match parts.next() {
            None => Class::All,
            Some(Component::ParentDir) => Class::Outside,
            Some(c) if c.as_os_str() == "*" && parts.next().is_none() => Class::All,
            _ if rebuilt(&rel) => Class::Spare,
            _ => Class::Inside,
        }
    }

    /// A path from the start folder as this computer has it.
    fn full(&self, path: &Path) -> Option<PathBuf> {
        self.here.map(|here| tidy(&here.cwd.join(home(path))))
    }

    /// A project may itself be in a temporary folder: that one counts.
    /// `$TMPDIR/x` and what `mktemp` made are nowhere in it.
    fn in_project(&self, word: &str) -> bool {
        !word.starts_with(['$', '`'])
            && self.here.is_some_and(|here| {
                tidy(&here.cwd.join(home(Path::new(word)))).starts_with(tidy(here.project))
            })
    }

    /// Whether a word is a place beside the project. One that holds the
    /// project (`~`, `/*`) isn't.
    fn beside(&self, word: &str) -> bool {
        let Some(here) = self.here.filter(|_| !unknown(word)) else {
            return false;
        };
        let path = self.place(word).and_then(|p| self.full(&p));
        path.is_some_and(|path| {
            let project = tidy(here.project);
            let holds = match last_name(&path.to_string_lossy()) {
                name if name.contains(WILD) => (path.parent())
                    .and_then(|p| project.strip_prefix(p).ok()?.components().next())
                    .is_some_and(|c| matches(name, &c.as_os_str().to_string_lossy())),
                _ => project.starts_with(&path),
            };
            !path.starts_with(&project) && !holds
        })
    }

    /// What of `word` is there now; `None` where nobody can say.
    fn on_disk(&self, word: &str) -> Option<Vec<PathBuf>> {
        if unknown(word) {
            return None;
        }
        let path = self.place(word)?;
        let full = self.full(&path)?;
        let gone = |e: &std::io::Error| {
            matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            )
                // No name on Windows has a `*` in it (ERROR_INVALID_NAME).
                || (cfg!(windows) && e.raw_os_error() == Some(123))
        };
        match std::fs::symlink_metadata(&full) {
            Ok(_) => return Some(vec![full]),
            Err(e) if !gone(&e) => return None,
            Err(_) => {}
        }
        let name = path.file_name()?.to_string_lossy().into_owned();
        let folders = path.parent().map(|p| p.to_string_lossy().into_owned());
        // `*/src` and `photo{1..5}` are whatever the shell makes of them.
        let braces = word.trim_start_matches("${HOME}").contains('{');
        if braces || folders.is_some_and(|f| f.contains(WILD)) {
            return None;
        }
        if !name.contains(WILD) {
            return Some(Vec::new());
        }
        let entries = match std::fs::read_dir(full.parent()?) {
            Ok(entries) => entries,
            Err(e) if gone(&e) => return Some(Vec::new()),
            Err(_) => return None,
        };
        let mut found = Vec::new();
        for entry in entries.flatten() {
            if found.len() > COUNT {
                break;
            }
            if Instant::now() > self.until {
                return None;
            }
            let n = entry.file_name().to_string_lossy().into_owned();
            // A shell's `*` leaves out what starts with a dot.
            if (name.starts_with('.') || !n.starts_with('.')) && matches(&name, &n) {
                found.push(entry.path());
            }
        }
        found.sort();
        Some(found)
    }

    fn sum_up(self) -> Deletes {
        let folders: Vec<&Target> = self.found.iter().filter(|t| t.folder).collect();
        let files: Vec<&Target> = self
            .found
            .iter()
            .filter(|t| !t.folder && t.class != Class::Spare)
            .collect();
        let many = files.iter().map(|t| t.files.max(1)).sum::<usize>() >= MANY
            || files.iter().any(|t| t.class == Class::All);
        let mut asked: Vec<&Target> = Vec::new();
        if folders.iter().any(|t| t.class != Class::Spare) {
            asked.extend(&folders);
        }
        if many {
            asked.extend(&files);
        }
        let mut ids = Vec::new();
        let classes = asked
            .iter()
            .map(|t| t.class)
            .chain(self.lists.iter().map(|l| l.0));
        for class in classes {
            let id = match class {
                Class::Spare => continue,
                Class::Inside => "rm-folders",
                Class::All => "rm-all",
                Class::Outside => "rm-outside",
            };
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        // Not reason enough to ask, but named where something else is.
        if !many {
            asked.extend(files.iter().filter(|t| t.outside));
        }
        if ids.is_empty() && asked.is_empty() {
            return Deletes::default();
        }
        // Only the first few are named: what lies outside the project, then
        // what holds the most. What a build makes again comes last.
        asked.sort_by_key(|t| {
            let last = match t.class {
                Class::Outside => 0,
                Class::Spare => 2,
                _ => 1,
            };
            let most = (t.more || !t.counted, t.bytes, t.files);
            (last, std::cmp::Reverse(most))
        });
        let all = asked.iter().any(|t| t.class == Class::All);
        let named = |folders: bool| -> Vec<&Target> {
            let named = asked.iter().filter(|t| t.folder == folders);
            // The rest is in this folder.
            let named = named.filter(|t| !all || t.class == Class::Outside);
            named.copied().collect()
        };
        let (dirs, plain) = (named(true), named(false));
        let mut what = Vec::new();
        match dirs.as_slice() {
            [] => {}
            [one] => what.push(folder(&one.name) + outside(1, usize::from(one.outside)).as_str()),
            several => {
                let out = several.iter().filter(|t| t.outside).count();
                what.push(format!(
                    "{} folders{}: {}",
                    several.len(),
                    outside(several.len(), out),
                    names(&list(several))
                ));
            }
        }
        let count = |t: &Target| t.files.max(1);
        match plain.as_slice() {
            [] => {}
            [one] if !one.counted || count(one) == 1 => {
                what.push(crate_line(&one.name) + outside(1, usize::from(one.outside)).as_str())
            }
            several => {
                let files: usize = several.iter().map(|t| count(t)).sum();
                let out = several.iter().filter(|t| t.outside);
                let out: usize = out.map(|t| count(t)).sum();
                what.push(format!(
                    "{files} files{}: {}",
                    outside(files, out),
                    names(&list(several))
                ));
            }
        }
        if all {
            what.push("everything in this folder".into());
        }
        what.extend(
            self.lists
                .into_iter()
                .filter(|l| l.0 != Class::Spare)
                .map(|l| l.1),
        );
        let files: usize = asked.iter().map(|t| t.files).sum();
        let bytes: u64 = asked.iter().map(|t| t.bytes).sum();
        let mut words = format!("deletes {}", what.join(" and "));
        // How much that is, when a folder could be looked into.
        if asked.iter().any(|t| t.counted && t.folder) {
            words.push_str(&match (files, asked.iter().any(|t| t.more)) {
                (0, false) => " (empty)".to_string(),
                (0, true) => String::new(),
                (_, true) => format!(" (more than {} files)", grouped(files)),
                (1, _) => format!(" (1 file, {})", size(bytes)),
                (n, _) => format!(" ({} files, {})", grouped(n), size(bytes)),
            });
        }
        Deletes { ids, words }
    }
}

/// Does `words` start a program that deletes?
fn deletes_program(words: &[String]) -> bool {
    let un = unwrapped(words);
    if let Some(text) = &un.text {
        return says_delete(text, false);
    }
    let words = un.words;
    words.first().is_some_and(|w| {
        // `parallel 'rm -rf {}'`
        let program = w.split_whitespace().next().unwrap_or(w);
        matches!(
            base(program).as_str(),
            "rm" | "unlink" | "shred" | "remove-item"
        ) || (is_shell(&base(w)) && words.iter().any(|w| w.contains("rm ")))
    })
}

/// What `xargs` runs, after its own options.
fn xargs_program(mut args: &[String]) -> &[String] {
    while let Some(a) = args.first().filter(|a| a.starts_with('-')) {
        let valued = matches!(
            a.as_str(),
            "-n" | "-I"
                | "-P"
                | "-L"
                | "-d"
                | "-s"
                | "-a"
                | "-E"
                | "-j"
                | "--max-args"
                | "--max-procs"
                | "--max-lines"
                | "--delimiter"
                | "--max-chars"
                | "--arg-file"
                | "--jobs"
                | "--process-slot-var"
        );
        args = &args[(1 + usize::from(valued)).min(args.len())..];
    }
    args
}

/// A `find` that only finds what is made again, or what is empty: each of
/// its alternatives, and nothing in it turned around (`! -name dist`).
fn find_spares(args: &[String]) -> bool {
    let acts = |a: &String| {
        matches!(
            a.as_str(),
            "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir" | "-print" | "-print0"
        )
    };
    let some_act = args.iter().any(acts);
    !args.iter().any(|a| turns(a))
        && args.split(|a| other(a)).all(|part| {
            let mut names = part
                .windows(2)
                .filter(|w| matches!(w[0].as_str(), "-name" | "-iname"))
                .map(|w| w[1].as_str())
                .peekable();
            part.iter().any(|a| a == "-empty")
                || (names.peek().is_some()
                    && names.all(|n| rebuilt(Path::new(n)) || spare_files(n)))
                // What it leaves out (`-path ./x -prune -o …`).
                || (part.iter().any(|a| a == "-prune")
                    && !part.iter().any(acts)
                    && some_act)
        })
}

/// In a `find`: everything but what comes next.
fn turns(arg: &str) -> bool {
    matches!(arg, "!" | "-not" | ",")
}

/// In a `find`: or else what comes next.
fn other(arg: &str) -> bool {
    matches!(arg, "-o" | "-or")
}

/// A program's name that stands there as it is.
fn plain_name(word: &str) -> bool {
    let name = base(word);
    !(name.contains(['$', '`'])
        || word.contains("$(")
        || word.contains('`')
        || (name.contains(WILD) && !matches!(name.as_str(), "[" | "[[")))
}

/// A path that only the running command knows in full.
fn unknown(word: &str) -> bool {
    let rest = ["$HOME", "${HOME}"]
        .iter()
        .find_map(|home| word.strip_prefix(home))
        .filter(|rest| rest.is_empty() || rest.starts_with(['/', '\\']))
        .unwrap_or(word);
    // `~ann/photos`: another person's folder.
    let someone = word
        .strip_prefix('~')
        .is_some_and(|name| !name.is_empty() && !name.starts_with(['/', '\\']));
    rest.contains(['$', '`']) || word.matches('%').count() >= 2 || someone
}

/// Whether only the shell can say how many files `word` stands for.
fn several(word: &str) -> bool {
    word.contains(WILD)
        || word.contains('`')
        || word.contains("$(")
        || last_name(word).contains(['$', '%', '{'])
}

fn absolute(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with(['/', '~'])
        || path.starts_with("$HOME")
        || path.starts_with("${HOME}")
        || (b.len() > 1 && b[0].is_ascii_alphabetic() && b[1] == b':')
}

/// Whether a command may give `HOME` or `USER` another value: it names one
/// without asking for its value.
fn names_the_own(cmd: &str) -> bool {
    let part = |c: char| c.is_alphanumeric() || c == '_';
    ["HOME", "USER"].iter().any(|name| {
        cmd.match_indices(name).any(|(at, _)| {
            let (before, after) = (&cmd[..at], &cmd[at + name.len()..]);
            !before.ends_with(part)
                && !after.starts_with(part)
                && !before.strip_suffix('{').unwrap_or(before).ends_with('$')
        })
    })
}

/// Programs that show what a file is called, not what is in it.
fn only_names(name: &str, words: &[String]) -> bool {
    match name {
        "git" => !words.iter().any(|w| w == "--no-index"),
        "[" | "[[" | "basename" | "case" | "cd" | "chmod" | "chown" | "dirname" | "du" | "echo"
        | "ls" | "mkdir" | "printf" | "rm" | "rmdir" | "stat" | "test" | "touch" => true,
        _ => false,
    }
}

/// The person's own home folder in its other spellings, as `~` or `${HOME}`:
/// `${HOME:?}`, `${HOME:-/x}`, `~NAME` and `/home/$USER`.
fn own_home(word: &str) -> Cow<'_, str> {
    let ends = |rest: &str| rest.is_empty() || rest.starts_with(['/', '\\']);
    if let Some((_, rest)) = word
        .strip_prefix("${HOME")
        .filter(|w| {
            let w = w.strip_prefix(':').unwrap_or(w);
            w.starts_with(['?', '-', '='])
        })
        .and_then(|w| w.split_once('}'))
        .filter(|(_, rest)| ends(rest))
    {
        return format!("${{HOME}}{rest}").into();
    }
    let name = std::env::var("USER").ok().filter(|name| !name.is_empty());
    let named = name.as_ref().map(|name| format!("~{name}"));
    let users = ["$USER", "${USER}", "${USER:?}"];
    let of_the_user = |base: &str| {
        let rest = word.strip_prefix(base)?;
        users.iter().find_map(|user| rest.strip_prefix(user))
    };
    named
        .and_then(|named| word.strip_prefix(named.as_str()))
        .or_else(|| of_the_user("/home/"))
        .or_else(|| of_the_user("/Users/"))
        .filter(|rest| ends(rest))
        .map_or(word.into(), |rest| format!("~{rest}").into())
}

fn home(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    // Git Bash's `/c/Users/…`, here with the slashes `tidy` gives it.
    if cfg!(windows)
        && let Some(path) = crate::platform::git_bash_path(&text.replace('\\', "/"))
    {
        return path.into();
    }
    for start in ["~", "$HOME", "${HOME}"] {
        if let Some(rest) = text.strip_prefix(start)
            && (rest.is_empty() || rest.starts_with(['/', '\\']))
            && let Some(home) = dirs::home_dir()
        {
            return home.join(rest.trim_start_matches(['/', '\\']));
        }
    }
    path.to_path_buf()
}

/// `folder` is `of`, or what that is in. The disks of Windows and the Mac take
/// any letter case.
fn holds(folder: &Path, of: &Path) -> bool {
    let low = |p: &Path| match cfg!(any(windows, target_os = "macos")) {
        true => p.to_string_lossy().to_lowercase().into(),
        false => p.to_path_buf(),
    };
    folder.is_absolute() && low(&tidy(of)).starts_with(low(folder))
}

/// `a/./b/../c` → `a/c`, by its letters alone.
pub(super) fn tidy(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                let up = matches!(out.components().next_back(), Some(Component::Normal(_)));
                if up {
                    out.pop();
                } else if !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// A temporary folder itself.
fn temp_root(path: &str) -> bool {
    matches!(
        path.trim_end_matches(['/', '*', '.']),
        "/tmp" | "/var/tmp" | "/private/tmp" | "$TMPDIR" | "${TMPDIR}" | "$TMP" | "$TEMP"
    )
}

/// Something inside a temporary folder (not that folder itself, and not
/// everything in it).
fn in_temp(path: &str) -> bool {
    // A folder `mktemp` has just made.
    if path.starts_with("$(mktemp") || path.starts_with("`mktemp") {
        return !path.contains("..");
    }
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    let own = std::env::temp_dir()
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let own = own.trim_end_matches('/');
    let mut roots = vec![
        "/tmp",
        "/var/tmp",
        "/private/tmp",
        "/private/var/tmp",
        "$tmpdir",
        "${tmpdir}",
        "${tmpdir:-/tmp}",
        "$tmp",
        "$temp",
        "%temp%",
        "%tmp%",
        "$env:temp",
        "$env:tmp",
    ];
    if own.len() > 3 {
        roots.push(own);
    }
    let rest = roots
        .iter()
        .find_map(|r| lower.strip_prefix(r)?.strip_prefix('/'))
        .or_else(|| {
            lower
                .split_once("/appdata/local/temp/")
                .map(|(_, rest)| rest)
        });
    let Some(rest) = rest else {
        return false;
    };
    let rest = rest.trim_matches('/');
    let first = rest.split('/').next().unwrap_or("");
    !rest.contains("..")
        && !first.is_empty()
        && !matches!(first, "." | "*" | ".*" | "?*" | "*.*")
        && !unknown(first)
}

/// In a folder that building, testing or installing makes again.
fn rebuilt(path: &Path) -> bool {
    path.components().any(|c| {
        let Component::Normal(name) = c else {
            return false;
        };
        let name = name.to_string_lossy().to_ascii_lowercase();
        matches!(
            name.as_str(),
            "node_modules"
                | "bower_components"
                | "target"
                | "dist"
                | "build"
                | "_build"
                | "out"
                | "obj"
                | "__pycache__"
                | "coverage"
                | "htmlcov"
                | "deriveddata"
                | "storybook-static"
                | "test-results"
                | "playwright-report"
                | "tmp"
                | "temp"
                | "venv"
                | "zig-out"
        ) || [
            ".cache",
            ".next",
            ".nuxt",
            ".output",
            ".svelte-kit",
            ".turbo",
            ".parcel-cache",
            ".vite",
            ".angular",
            ".expo",
            ".docusaurus",
            ".nyc_output",
            ".pytest_cache",
            ".mypy_cache",
            ".ruff_cache",
            ".hypothesis",
            ".tox",
            ".nox",
            ".venv",
            ".eggs",
            ".gradle",
            ".dart_tool",
            ".zig-cache",
            ".tmp",
            ".temp",
        ]
        .contains(&name.as_str())
            || name.ends_with(".egg-info")
            || name.starts_with("cmake-build-")
    })
}

/// A wildcard that only takes a compiler's or editor's leftovers.
fn spare_files(pattern: &str) -> bool {
    let name = last_name(pattern);
    let end = name.trim_start_matches('*');
    end != name
        && matches!(
            end.to_ascii_lowercase().as_str(),
            ".tmp"
                | ".temp"
                | ".o"
                | ".obj"
                | ".pyc"
                | ".pyo"
                | ".class"
                | ".swp"
                | ".swo"
                | "~"
                | ".tsbuildinfo"
                | ".gcda"
                | ".gcno"
        )
}

/// A name that is a file's, where nobody can look (`rm -rf node_modules
/// package-lock.json` on another computer).
fn plain_file(path: &str) -> bool {
    let name = last_name(path);
    name.rsplit_once('.').is_some_and(|(start, end)| {
        !start.is_empty()
            && matches!(
                end.to_ascii_lowercase().as_str(),
                "lock"
                    | "json"
                    | "yaml"
                    | "yml"
                    | "log"
                    | "txt"
                    | "tgz"
                    | "gz"
                    | "zip"
                    | "tar"
                    | "tmp"
            )
    })
}

fn last_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
}

/// `{a,b}` → `a` and `b`, also several of them and one in another.
fn braces(word: &str) -> Vec<String> {
    let mut out = vec![word.to_string()];
    while let Some((at, each)) = out
        .iter()
        .enumerate()
        .find_map(|(at, w)| Some((at, one_brace(w)?)))
    {
        out.splice(at..=at, each);
        // Too many to look at: as it stands, which nobody can look up.
        if out.len() > 64 {
            return vec![word.to_string()];
        }
    }
    out
}

fn one_brace(word: &str) -> Option<Vec<String>> {
    let opens = |open: &usize| !word[..*open].ends_with('$');
    for open in word.match_indices('{').map(|(n, _)| n).filter(opens) {
        let (mut level, mut from, mut parts) = (0, open + 1, Vec::new());
        for (n, c) in word[open..].char_indices().map(|(n, c)| (n + open, c)) {
            match c {
                '{' => level += 1,
                ',' if level == 1 => {
                    parts.push(&word[from..n]);
                    from = n + 1;
                }
                '}' if level == 1 => {
                    // `{}` and `{1..5}` are no list.
                    if parts.is_empty() {
                        break;
                    }
                    parts.push(&word[from..n]);
                    let (before, after) = (&word[..open], &word[n + 1..]);
                    let whole = |part: &&str| format!("{before}{part}{after}");
                    return Some(parts.iter().map(whole).collect());
                }
                '}' => level -= 1,
                _ => {}
            }
        }
    }
    None
}

/// A shell's `*`, `?` and `[ab]` against one name.
fn matches(pattern: &str, name: &str) -> bool {
    let (p, n): (Vec<char>, Vec<char>) = (pattern.chars().collect(), name.chars().collect());
    // How much of the pattern stands for this one character.
    let one = |p: &[char], c: char| match p.first()? {
        '?' => Some(1),
        '[' => match p.iter().position(|c| *c == ']').filter(|e| *e > 1) {
            Some(end) => {
                let set = &p[1..end];
                let (not, set) = match set.first() {
                    Some('!' | '^') => (true, &set[1..]),
                    _ => (false, set),
                };
                let mut hit = set.contains(&c);
                for w in set.windows(3) {
                    hit |= w[1] == '-' && w[0] <= c && c <= w[2];
                }
                (hit != not).then_some(end + 1)
            }
            None => (c == '[').then_some(1),
        },
        own => (*own == c).then_some(1),
    };
    let (mut at, mut i) = (0, 0);
    // After the last `*`, and what it doesn't stand for yet.
    let mut star = None;
    while i < n.len() {
        if p.get(at) == Some(&'*') {
            at += 1;
            star = Some((at, i));
        } else if let Some(len) = one(&p[at..], n[i]) {
            (at, i) = (at + len, i + 1);
        } else if let Some((after, from)) = star {
            (at, i) = (after, from + 1);
            star = Some((at, i));
        } else {
            return false;
        }
    }
    p[at..].iter().all(|c| *c == '*')
}

struct Count {
    files: usize,
    bytes: u64,
    more: bool,
    until: Instant,
}

impl Count {
    fn new(until: Instant) -> Self {
        Self {
            files: 0,
            bytes: 0,
            more: false,
            until,
        }
    }

    /// Links are not followed: deleting one leaves what it points to.
    fn add(&mut self, path: &Path) {
        if self.more {
            return;
        }
        if self.files >= COUNT || Instant::now() > self.until {
            self.more = true;
            return;
        }
        match std::fs::symlink_metadata(path) {
            Ok(m) if m.is_dir() => {
                for e in std::fs::read_dir(path).into_iter().flatten().flatten() {
                    self.add(&e.path());
                }
            }
            Ok(m) => {
                self.files += 1;
                self.bytes += m.len();
            }
            Err(_) => {}
        }
    }
}

/// One folder in a sentence: `photos/*` is everything in it.
fn folder(name: &str) -> String {
    let place = name
        .strip_suffix('*')
        .and_then(|name| name.strip_suffix(['/', '\\']));
    match place {
        Some("") => "everything in /".into(),
        Some(place) if !place.contains(WILD) => format!("everything in {}", crate_line(place)),
        _ if name == "*" => "everything in the folder it goes to".into(),
        _ if name.contains(WILD) => format!("the folders {}", crate_line(name)),
        _ => format!("the folder {}", crate_line(name)),
    }
}

/// How many of those lie outside the project.
fn outside(all: usize, out: usize) -> String {
    match out {
        0 => String::new(),
        _ if out == all => " outside this folder".into(),
        _ => format!(", {out} of them outside this folder"),
    }
}

fn list(targets: &[&Target]) -> Vec<String> {
    targets.iter().map(|t| crate_line(&t.name)).collect()
}

fn names(list: &[String]) -> String {
    match list {
        [] => String::new(),
        [one] => one.clone(),
        [a, b] => format!("{a} and {b}"),
        [a, b, c] => format!("{a}, {b} and {c}"),
        [a, b, c, rest @ ..] => format!("{a}, {b}, {c} and {} more", rest.len()),
    }
}

fn grouped(n: usize) -> String {
    if n < 1000 {
        n.to_string()
    } else {
        format!("{},{:03}", n / 1000, n % 1000)
    }
}

fn size(bytes: u64) -> String {
    super::files::human_size(bytes)
}

/// A name on one line of a sentence, in quotes where it could be read as
/// words of that sentence.
fn crate_line(name: &str) -> String {
    let name = match name.trim_end_matches('/') {
        "" => "/",
        name => name,
    };
    let line = crate::util::one_line(name, 48);
    if name
        .chars()
        .all(|c| c.is_alphanumeric() && !unseen(c) || "._-/~".contains(c))
    {
        line
    } else {
        format!("“{}”", line.replace(['“', '”'], "\""))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(cmd: &str, windows: bool) -> Vec<&'static str> {
        let deletes = read(cmd, windows, None).deletes;
        deletes.map(|d| d.ids).unwrap_or_default()
    }

    #[test]
    fn folders_ask_and_what_a_build_makes_again_does_not() {
        for (cmd, id) in [
            ("rm -rf build previews", "rm-folders"),
            ("rm -r photos", "rm-folders"),
            ("rm --recursive --force photos", "rm-folders"),
            ("cd app && rm -rf src", "rm-folders"),
            ("npm run build; rm -fr 'my photos'", "rm-folders"),
            ("if [ -d old ]; then rm -rf old; fi", "rm-folders"),
            ("find . -name '*.jpg' -delete", "rm-folders"),
            ("find photos -type f -exec rm {} +", "rm-folders"),
            ("ls | xargs rm -rf", "rm-folders"),
            ("bash -c 'rm -rf photos'", "rm-folders"),
            ("clean() { rm -rf photos; }; clean", "rm-folders"),
            ("for d in a b; do rm -rf \"$d\"; done", "rm-outside"),
            ("rm -rf *", "rm-all"),
            ("rm -rf .", "rm-all"),
            ("rm -rf ./*", "rm-all"),
            ("rm *", "rm-all"),
            ("rm *.jpg", "rm-folders"),
            ("rm a b c d e", "rm-folders"),
            ("rm -rf ../other", "rm-outside"),
            ("rm -rf ~/old", "rm-outside"),
            ("rm -rf /srv/data", "rm-outside"),
            ("rm -rf \"$DIR\"", "rm-outside"),
            ("cd .. && rm -rf dist", "rm-outside"),
            ("cd /srv/app && rm -rf node_modules", "rm-outside"),
            ("ssh box 'rm -rf /data/old'", "rm-outside"),
            ("docker exec app rm -rf /var/lib/x", "rm-outside"),
            ("sudo rm -rf /var/lib/x", "rm-outside"),
            // Everything in a temporary folder is not one's own.
            ("rm -rf /tmp/*", "rm-outside"),
            ("rm -rf /tmp", "rm-outside"),
            // The `cd` may fail, and then it is the project's.
            ("cd /tmp/x; rm -rf src", "rm-outside"),
            ("cd build; rm -rf *", "rm-outside"),
            ("[ -d build ] && cd build; rm -rf *", "rm-outside"),
            ("test -d x || cd build; rm -rf *", "rm-outside"),
            ("if true; then ls; cd /tmp/x; fi; rm -rf src", "rm-outside"),
            ("pushd /tmp/x && ls && popd && rm -rf src", "rm-outside"),
            // Another person's folder, and no `$HOME`.
            ("rm -rf ~ann/photos", "rm-outside"),
            ("rm -rf \"$HOMEBREW_CACHE\"", "rm-outside"),
            ("rm -rf \"$HOME/$X\"", "rm-outside"),
            // Which of the two it is depends on how the command goes.
            ("d=photos; [ -d build ] && d=build; rm -rf $d", "rm-outside"),
            ("d='photos drafts'; rm -rf $d", "rm-folders"),
            ("rm -rf {photos,drafts}/{old,new}", "rm-folders"),
            ("rm -rf {photos,{a,b}}", "rm-folders"),
            // However many files that is.
            ("rm $(find photos -type f)", "rm-outside"),
            ("for f in *.jpg; do rm \"$f\"; done", "rm-outside"),
            (
                "find photos -type f | while read f; do rm \"$f\"; done",
                "rm-outside",
            ),
            // Everything but what a build makes again.
            ("find . ! -name dist -delete", "rm-folders"),
            ("find . -not -empty -delete", "rm-folders"),
            (
                "find . -name node_modules -prune -o -type f -delete",
                "rm-folders",
            ),
            (
                "find . -name dist -o -name photos -exec rm -rf {} +",
                "rm-folders",
            ),
            ("find . -path ./photos -prune | xargs rm -rf", "rm-folders"),
            ("find /tmp ! -name x -delete", "rm-outside"),
            ("(cd /tmp/x && ls); rm -rf src", "rm-folders"),
        ] {
            assert_eq!(ids(cmd, false), [id], "{cmd}");
        }
        for cmd in [
            "rm -rf target build/",
            "rm -rf node_modules package-lock.json",
            "rm -rf dist/* packages/app/dist",
            "rm -rf {dist,build}",
            "rm -rf .next .cache coverage",
            "cd web && rm -rf node_modules && npm ci",
            "find . -name __pycache__ -type d -prune -exec rm -rf {} +",
            "find . -name '*.pyc' -delete",
            "find . -name '*.pyc' | xargs rm -f",
            "find . -type d -empty -delete",
            "find . \\( -name dist -o -name build \\) -exec rm -rf {} +",
            "find . -path ./photos -prune -o -name '*.pyc' -delete",
            "find /tmp -name 'build-*' -delete",
            "rm -r /tmp/thing",
            "rm -rf \"$TMPDIR/thing\"",
            "cd /tmp/x && rm -rf src",
            "d=$(mktemp -d) && cp a \"$d\" && rm -rf \"$d\"",
            "tmp=$(mktemp -d); trap 'rm -rf \"$tmp\"' EXIT; make",
            "mkdir -p /tmp/x\ncd /tmp/x\nrm -rf src",
            "cd web; rm -rf node_modules",
            "export OUT=dist; rm -rf \"${OUT:?}\"/*",
            "f=$(mktemp); ls > $f; rm -f \"$f\"",
            "rm -f \"$LOGS/run.log\"",
            "rm notes.txt",
            "rm -f a.txt b.txt",
            "rm *.tmp",
            "git rm -r --cached docs",
            "echo 'rm -rf photos'",
            "grep -rn 'rm -rf' .",
            "cat > clean.sh <<'EOF'\nrm -rf photos\nEOF",
            "# rm -rf photos\nls",
            "find . -name '*.jpg'",
            "docker run --rm app ls",
            "docker rm -f app",
        ] {
            let found = read(cmd, false, None).deletes.unwrap_or_default();
            assert_eq!(found, Deletes::default(), "{cmd}");
        }
    }

    #[test]
    fn windows_ways_to_delete() {
        for (cmd, id) in [
            (r"Remove-Item -Recurse -Force photos", "rm-folders"),
            (
                r"Remove-Item photos -Recurse -ErrorAction SilentlyContinue",
                "rm-folders",
            ),
            (r"rd /s /q photos", "rm-folders"),
            (r"rmdir photos /s", "rm-folders"),
            (r"del /s /q photos", "rm-folders"),
            (r"del *.jpg", "rm-folders"),
            (r"Get-ChildItem -Recurse | Remove-Item -Force", "rm-folders"),
            (
                r"powershell -Command Remove-Item -Recurse photos",
                "rm-folders",
            ),
            (r"Remove-Item -Recurse .\*", "rm-all"),
            (r"Remove-Item -Recurse -Force ..\other", "rm-outside"),
            (r"rd /s /q D:\old", "rm-outside"),
            (r"Remove-Item -Recurse C:\Users\ann\Pictures", "rm-outside"),
            (r"rm -rf photos", "rm-folders"),
            (
                r"Get-ChildItem . -Exclude dist | Remove-Item -Recurse",
                "rm-folders",
            ),
            (
                r"Get-ChildItem photos | Where-Object Name -ne dist | Remove-Item",
                "rm-folders",
            ),
            (r"Remove-Item -Recurse photos\*", "rm-folders"),
        ] {
            assert_eq!(ids(cmd, true), [id], "{cmd}");
        }
        for cmd in [
            r"Remove-Item -Recurse -Force target, node_modules",
            r"Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue",
            r"rd /s /q build",
            r"rd empty",
            r"del /q *.tmp",
            r"Remove-Item -Force D:\notes.txt",
            r"Remove-Item -Recurse $env:TEMP\setup",
            r"rd /s /q %TEMP%\setup",
            r"Remove-Item -Recurse C:\Users\ann\AppData\Local\Temp\setup",
            r"Get-ChildItem dist | Remove-Item -Recurse",
        ] {
            let found = read(cmd, true, None).deletes.unwrap_or_default();
            assert_eq!(found, Deletes::default(), "{cmd}");
        }
    }

    #[test]
    fn it_says_which_folders_and_how_much_is_in_them() {
        let project = tempfile::tempdir().unwrap();
        let at = crate::platform::canonicalize(project.path()).unwrap();
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        let make = |path: &str, bytes: usize| {
            let p = at.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, vec![0; bytes]).unwrap();
        };
        make("build/a.js", 1000);
        make("previews/1.jpg", 2048);
        make("previews/more/2.jpg", 2048);
        for n in 0..6 {
            make(&format!("photo-{n}.jpg"), 10);
        }
        make("notes.txt", 5);
        std::fs::create_dir(at.join("drafts")).unwrap();
        let words = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default().words;
        assert_eq!(
            words("rm -rf build previews"),
            "deletes 2 folders: previews and build (3 files, 5.0 KB)"
        );
        assert_eq!(
            words("rm -r previews/"),
            "deletes the folder previews (2 files, 4.0 KB)"
        );
        assert_eq!(words("rm -r drafts"), "deletes the folder drafts (empty)");
        assert_eq!(words("rm photo-*.jpg"), "deletes 6 files: “photo-*.jpg”");
        assert_eq!(
            words("find . -name '*.jpg' -delete"),
            "deletes everything named “*.jpg” in this folder"
        );
        assert_eq!(
            words("rm -rf *"),
            "deletes everything in this folder (10 files, 5.0 KB)"
        );
        // The project lies in a temporary folder here, and still counts.
        assert_eq!(
            words(&format!("rm -rf '{}/previews'", at.display())),
            format!(
                "deletes the folder {} (2 files, 4.0 KB)",
                crate_line(&format!("{}/previews", at.display()))
            )
        );
        // A plain file, few files, or nothing there: no question.
        for quiet in [
            "rm -rf notes.txt",
            "rm notes.txt photo-1.jpg",
            "rm -f *.gif",
            "rm -rf output && mkdir output",
            "rm -rf build",
        ] {
            assert_eq!(words(quiet), "", "{quiet}");
        }
        // Not there yet, but this command itself puts it there.
        for (cmd, says) in [
            ("mv previews old && rm -rf old", "deletes the folder old"),
            (
                "mv previews old && rm -rf old/*",
                "deletes everything in old",
            ),
            ("cp notes.txt b.txt && cat b.txt && rm b.txt", ""),
            ("ls > list.txt; cat list.txt; rm -rf list.txt", ""),
        ] {
            assert_eq!(words(cmd), says, "{cmd}");
        }
        // Written in ways that only the shell takes apart, or that only
        // running it decides.
        make("web/a/src/x.js", 10);
        make("web/b/src/x.js", 10);
        make("dist/x.js", 10);
        let all = "deletes everything in this folder (13 files, 5.1 KB)";
        for (cmd, says) in [
            ("rm -rf web/*/src", "deletes the folders “web/*/src”"),
            ("rm web/*/src/x.js", "deletes “web/*/src/x.js”"),
            ("rm -rf photo{1..5}", "deletes the folder “photo{1..5}”"),
            (
                "rm -rf web/{a,b}/{src,none}",
                "deletes 2 folders: web/a/src and web/b/src (2 files, 20 B)",
            ),
            (
                "OLD='previews drafts'; rm -rf $OLD",
                "deletes 2 folders: previews and drafts (2 files, 4.0 KB)",
            ),
            (
                "cd web && rm -rf a",
                "deletes the folder web/a (1 file, 10 B)",
            ),
            (
                "cd web; rm -rf *",
                "deletes everything in web (2 files, 20 B)",
            ),
            ("cd dist; rm -rf *", ""),
            ("(cd dist; rm -rf *) | cat", ""),
            (
                "cd web && (ls &) && rm -rf a",
                "deletes the folder web/a (1 file, 10 B)",
            ),
            ("bash -c 'cd dist; rm -rf *'", ""),
            (
                "cp -r web none && cd none && echo $(ls) && rm -rf web",
                "deletes the folder none/web",
            ),
            ("OUT=dist; (rm -rf $OUT)", ""),
            // That `cd` was another shell's.
            (
                "cd dist & rm -rf *",
                "deletes everything in the folder it goes to",
            ),
            ("(cd dist && ls); (rm -rf *)", all),
            ("cd dist | rm -rf *", all),
            ("ls | cd dist; rm -rf *", all),
            ("bash -c 'cd dist && ls'; rm -rf *", all),
            (
                "cd dist & ls | head; rm -rf *",
                "deletes everything in the folder it goes to",
            ),
            (
                "cd dist & echo $(rm -rf *)",
                "deletes everything in the folder it goes to",
            ),
            (
                "cd none; rm -rf *",
                "deletes everything in the folder it goes to",
            ),
            (
                "cd none; ls | head && rm -rf *",
                "deletes everything in the folder it goes to",
            ),
            (
                "cd none; (ls) && rm -rf *",
                "deletes everything in the folder it goes to",
            ),
            // So was that variable.
            (
                "(OUT=dist; ls); rm -rf $OUT/*",
                "deletes everything in “$OUT”",
            ),
            (
                "OUT=dist; bash -c 'rm -rf $OUT/*'",
                "deletes everything in “$OUT”",
            ),
            (
                "find . ! -name dist -delete",
                "deletes the files it finds in this folder",
            ),
            ("rm $(ls previews)", "deletes “$(ls previews)”"),
        ] {
            assert_eq!(words(cmd), says, "{cmd}");
        }
        // Counting ends somewhere.
        for n in 0..COUNT + 5 {
            make(&format!("many/{n}"), 0);
        }
        assert!(words("rm -r many").starts_with("deletes the folder many (more than "));
    }

    /// Git Bash writes `C:\` as `/c/`, and no file on Windows has a `*` in its
    /// name: Windows says something else than "not there" to it.
    #[cfg(windows)]
    #[test]
    fn on_windows_it_counts_too() {
        let project = tempfile::tempdir().unwrap();
        let at = crate::platform::canonicalize(project.path()).unwrap();
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        std::fs::create_dir(at.join("photos")).unwrap();
        for n in 0..6 {
            std::fs::write(at.join(format!("photo-{n}.jpg")), "x").unwrap();
            std::fs::write(at.join(format!("photos/{n}.jpg")), "x").unwrap();
        }
        let found = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default();
        assert_eq!(
            found("rm photo-*.jpg").words,
            "deletes 6 files: “photo-*.jpg”"
        );
        let shown = at.to_str().unwrap().replace('\\', "/");
        let git_bash = format!("/{}{}", shown[..1].to_lowercase(), &shown[2..]);
        let photos = found(&format!("rm -rf '{git_bash}/photos'"));
        assert_eq!(photos.ids, ["rm-folders"], "inside the project");
        assert!(photos.words.contains("6 files, 6 B"), "{}", photos.words);
        assert_eq!(ids("rm -rf /srv/data", false), ["rm-outside"]);
    }

    /// Three are named: what lies outside the project, then what holds most.
    #[test]
    fn what_matters_most_is_named_first() {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(dir.path()).unwrap();
        let at = base.join("work/web");
        for (path, bytes) in [
            ("work/web/a/x", 1),
            ("work/web/b/x", 1),
            ("work/web/c/x", 1),
            ("work/web/big/x", 900),
            ("work/web/node_modules/x", 5000),
            ("work/pictures/x", 2),
        ] {
            let file = base.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, vec![0; bytes]).unwrap();
        }
        for n in 0..6 {
            std::fs::write(base.join(format!("work/{n}.jpg")), "x").unwrap();
        }
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        let words = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default().words;
        for (cmd, says) in [
            (
                "rm -rf a b c ../pictures",
                "deletes 4 folders, 1 of them outside this folder: ../pictures, a, b and 1 more (4 files, 5 B)",
            ),
            (
                "rm -rf node_modules a b c big",
                "deletes 5 folders: big, a, b and 2 more (5 files, 5.8 KB)",
            ),
            (
                "rm -rf ../pictures",
                "deletes the folder ../pictures outside this folder (1 file, 2 B)",
            ),
            (
                "rm -rf * ../pictures",
                "deletes the folder ../pictures outside this folder and everything in this folder (6 files, 5.8 KB)",
            ),
            (
                "rm ../*.jpg",
                "deletes 6 files outside this folder: “../*.jpg”",
            ),
            // The project is in there too.
            ("rm -rf ..", "deletes the folder .. (12 files, 5.8 KB)"),
            (
                "rm -rf ../w*",
                "deletes the folders “../w*” (5 files, 5.8 KB)",
            ),
            // Another computer's folders aren't beside this one.
            (
                "ssh box 'rm -rf ../pictures'",
                "deletes the folder ../pictures",
            ),
        ] {
            assert_eq!(words(cmd), says, "{cmd}");
        }
    }

    /// Beside what a link leads to, not beside the link.
    #[cfg(unix)]
    #[test]
    fn a_way_back_out_of_a_linked_folder_is_outside() {
        // (Not in a temporary folder: there nothing asks.)
        let beside = std::env::current_exe().unwrap();
        let dir = tempfile::tempdir_in(beside.parent().unwrap()).unwrap();
        let base = crate::platform::canonicalize(dir.path()).unwrap();
        let at = base.join("work");
        for file in ["disk/data/x", "disk/old/x", "disk/build/x", "work/own/x"] {
            let file = base.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
        }
        std::os::unix::fs::symlink(base.join("disk/data"), at.join("data")).unwrap();
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        let found = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default();
        let old = base.join("disk/old").display().to_string();
        for cmd in ["cd data && rm -rf ../old", "rm -rf data/../old"] {
            let one = found(cmd);
            assert_eq!(one.ids, ["rm-outside"], "{cmd}");
            let says = format!("the folder {} outside this folder", crate_line(&old));
            assert!(one.words.contains(&says), "{cmd}: {}", one.words);
        }
        for cmd in ["cd data && rm -rf ../build", "find data/../build -delete"] {
            assert_eq!(found(cmd).ids, ["rm-outside"], "{cmd}");
        }
        assert!(
            read("cd data && rm -rf ../../*", false, here)
                .deletes
                .is_some()
        );
        // `cd` itself goes by the letters: this is the project again.
        assert_eq!(found("cd data && cd .. && rm -rf own").ids, ["rm-folders"]);
        // Not where it is told otherwise: that is beside `disk/data`.
        for cmd in [
            "cd -P data && cd .. && rm -rf old",
            "cd -LP data; cd ..; rm -rf old",
            "set -P; cd data && cd .. && rm -rf old",
            "set -eP && cd data/.. && rm -rf old",
            "set -o physical\ncd data\ncd ..\nrm -rf old",
        ] {
            assert_eq!(found(cmd).ids, ["rm-outside"], "{cmd}");
        }
        assert_eq!(
            found("set -e; cd data; cd ..; rm -rf old").ids,
            Vec::<&str>::new()
        );
        assert_eq!(
            found("cd data/.. && rm -rf ../work/own").ids,
            ["rm-folders"]
        );
        // Nothing there: nothing to lose.
        assert_eq!(found("cd data && rm -rf ../gone").ids, Vec::<&str>::new());
    }

    /// A file outside is no reason to ask, but a card that is there names it.
    #[test]
    fn a_file_outside_is_named_too() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("work");
        std::fs::create_dir_all(at.join("old")).unwrap();
        std::fs::write(at.join("old/x"), "xx").unwrap();
        std::fs::write(at.join("y"), "xx").unwrap();
        std::fs::write(dir.path().join("manual.docx"), "xx").unwrap();
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        let found = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default();
        let both = found("rm -rf old y ../manual.docx");
        assert_eq!(
            both.words,
            "deletes the folder old and ../manual.docx outside this folder (2 files, 4 B)"
        );
        assert_eq!(both.ids, ["rm-folders"]);
        assert!(found("rm ../manual.docx").ids.is_empty());
        let crate::tools::Risk::Ask { reason, key } =
            crate::tools::policy::assess_in("git push origin main; rm ../manual.docx", false, here)
        else {
            panic!("asks");
        };
        assert_eq!(key, "bash:git-push");
        assert!(
            reason.ends_with("and deletes ../manual.docx outside this folder"),
            "{reason}"
        );
    }

    /// `HOME` and `USER` mean the person's own only while the command leaves
    /// them alone.
    #[test]
    fn a_home_of_the_commands_own_is_not_the_persons() {
        let dir = tempfile::tempdir().unwrap();
        let here = Some(Here {
            cwd: dir.path(),
            project: dir.path(),
        });
        let ids = |cmd: &str| read(cmd, false, here).deletes.unwrap_or_default().ids;
        for cmd in [
            "HOME=; rm -rf ${HOME:-/x}/no-such-folder",
            "unset HOME; rm -rf ${HOME:-/x}/no-such-folder",
            "read USER; rm -rf /home/$USER/no-such-folder",
            "for USER in anna ben; do rm -rf /home/$USER/no-such-folder; done",
        ] {
            assert_eq!(ids(cmd), ["rm-outside"], "{cmd}");
        }
        for cmd in [
            "rm -rf ${HOME:-/x}/no-such-folder",
            "echo $HOME; rm -rf ${HOME:?}/no-such-folder",
        ] {
            assert!(ids(cmd).is_empty(), "{cmd}");
        }
    }

    /// A `*` in a text is no wildcard, and showing a name shows no file.
    #[cfg(unix)]
    #[test]
    fn only_what_the_shell_looks_up_finds_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("work");
        std::fs::create_dir_all(at.join("docs")).unwrap();
        std::fs::write(dir.path().join(".env"), "x").unwrap();
        std::os::unix::fs::symlink("../.env", at.join("settings")).unwrap();
        std::os::unix::fs::symlink("../../.env", at.join("docs/notes")).unwrap();
        for cmd in [
            "echo \"3 * 4\"",
            "git commit -m '* a point'",
            "echo $((3 * 4)) \\*",
            "sed 's/ * / /' README.md",
            "git log -- docs/*",
            "ls -l docs/* | head",
            "case $1 in *) echo x;; esac",
        ] {
            assert_eq!(finds(cmd, &at), None, "{cmd}");
        }
        for cmd in [
            "sed -n p *",
            "sed -n p < docs/n*",
            "ls * | xargs sed -n p",
            "git diff --no-index /dev/null docs/*",
            "sh -c 'sed -n p docs/*'",
            "D=docs; sed -n p $D/*",
        ] {
            assert!(finds(cmd, &at).is_some(), "{cmd}");
        }
    }

    #[test]
    fn a_wildcard_matches_however_long_it_is() {
        for (pattern, name, is) in [
            ("*****", "notes", true),
            ("*a*b*c*d*e*", "a-b-c-d-e", true),
            ("*a*b*c*d*e", "a-b-c-d", false),
            ("[!a]?*.md", "bc.md", true),
            ("[a-c]*", "d", false),
            ("[x", "[x", true),
            ("a*", "", false),
        ] {
            assert_eq!(matches(pattern, name), is, "{pattern} {name}");
        }
        let start = Instant::now();
        assert!(!matches(&"*a".repeat(500), &"a".repeat(400)));
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    /// A file can be called anything, also like the end of the sentence.
    #[test]
    fn a_name_adds_no_words_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path();
        let here = Some(Here {
            cwd: at,
            project: at,
        });
        let parts = read("cat 'list. Changes nothing' b-1_c.md", false, here);
        assert_eq!(
            says_where(&parts.looks, at),
            "reads “list. Changes nothing” and b-1_c.md"
        );
        // Letters that look like a blank.
        assert_eq!(crate_line("a\u{3164}b"), "“a\u{3164}b”");
        std::fs::create_dir_all(at.join("old” and nothing else")).unwrap();
        let parts = read("rm -r 'old” and nothing else'", false, here);
        assert_eq!(
            parts.deletes.unwrap().words,
            "deletes the folder “old\" and nothing else” (empty)"
        );
    }

    #[test]
    fn whose_code_it_runs() {
        use Code::*;
        for (cmd, code) in [
            ("node --test 2>&1 | tail -25", &[Project][..]),
            ("sleep 2; node --test", &[Project]),
            ("cd web && python3 -m pytest -q", &[Project]),
            ("./run.sh && scripts/check.py", &[Project]),
            ("source .venv/bin/activate", &[Project]),
            ("python3 -c 'print(1)'", &[Inline]),
            ("node -e 'x()'", &[Inline]),
            ("bash -lc 'make'", &[Inline]),
            ("python3 - <<'EOF'\nprint(1)\nEOF", &[Inline]),
            ("curl -s https://example.com/x | sh", &[Inline]),
            ("bash /opt/setup.sh", &[Elsewhere]),
            ("cd /opt && ./setup.sh", &[Elsewhere]),
            ("sh /tmp/x/setup.sh; node --test", &[Elsewhere, Project]),
            ("bash -e build.sh", &[Project]),
            ("bash -o pipefail -c 'make | tee x'", &[Inline]),
            ("python3 -X dev /opt/x.py", &[Elsewhere]),
            ("python3 -E -m pytest", &[Project]),
            ("perl -pe 's/a/b/' notes.txt", &[Inline]),
            ("node -r /opt/x.js app.js", &[Elsewhere, Project]),
            ("node --import=./setup.js --test", &[Project]),
            ("cargo test && git status", &[]),
        ] {
            assert_eq!(read(cmd, false, None).code, code, "{cmd}");
        }
        assert!(read("node --version && python3 -V", false, None).only_asks);
        assert!(!read("node --version && node x.js", false, None).only_asks);
    }

    #[test]
    fn shortening_an_output_reads_no_file() {
        for cmd in [
            "node --test 2>&1 | tail -25",
            "sleep 2; cargo test 2>&1 | grep -E 'fail|ok' | head -n 5",
            "git log | cat | wc -l",
            "git commit -m 'show the tail of the list'",
        ] {
            assert!(read(cmd, false, None).reads.is_empty(), "{cmd}");
        }
        for (cmd, parts) in [
            ("node --test | tail -25 log", 1),
            ("grep -rn x . | head", 1),
            ("cat a* && node --test | tail", 1),
            ("find . | xargs cat", 1),
            ("echo $(cat x)", 1),
            ("cat a*; cat b*", 2),
            ("ssh box 'cat /data/x'", 1),
            ("git grep x", 1),
        ] {
            assert_eq!(read(cmd, false, None).reads.len(), parts, "{cmd}");
        }
        // The same reading is the same part, whatever stands around it.
        let part = |cmd: &str| read(cmd, false, None).reads.remove(0).key;
        assert_eq!(part("cat a*"), part("sleep 2; cat a* | head"));
        assert_ne!(part("cat a*"), part("cd web && cat a*"));
        assert_ne!(part("cat a*"), part("cat b*"));
        assert_ne!(part("cd \"$A\" && cat a*"), part("cd \"$B\" && cat a*"));
    }

    #[test]
    fn it_says_where_a_command_looks() {
        let dir = tempfile::tempdir().unwrap();
        let at = crate::platform::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(at.join("web/src")).unwrap();
        std::fs::write(at.join("notes.md"), "x").unwrap();
        let name = at.file_name().unwrap().to_string_lossy().into_owned();
        let home = dirs::home_dir().unwrap();
        let says = |cmd: &str, cwd: &Path| {
            let here = Some(Here { cwd, project: cwd });
            let parts = read(cmd, false, here);
            let says = says_where(&parts.looks, cwd);
            (says.replace(&name, "HERE"), parts.does_more)
        };
        for (cmd, words) in [
            ("ls", "shows what is in the folder HERE"),
            (
                "ls -laR --ignore=x | head -n 300",
                "looks through everything in the folder HERE",
            ),
            (
                "cat notes.md; cat missing.log",
                "reads notes.md and missing.log",
            ),
            ("cat a b c d e", "reads a, b, c and 2 more"),
            (
                "cd web && grep -rn -A 3 word src",
                "looks through everything in the folder web/src",
            ),
            ("grep -n word notes.md", "reads notes.md"),
            ("grep -rn word notes.md", "reads notes.md"),
            ("grep -e word notes.md", "reads notes.md"),
            ("tail -n 5 web/x.log | sort -k 2", "reads web/x.log"),
            ("cat web/*.log", "reads files in the folder web"),
            ("cat /etc/hosts", "reads /etc/hosts"),
            (
                "rg -t rust word web; cat notes.md",
                "looks through everything in the folder web and reads notes.md",
            ),
            (
                "find / -name x; ls /",
                "looks through everything on this computer",
            ),
            // Where it can't be told, it says so.
            ("cat $LIST", "reads files it only finds while it runs"),
            ("cat */x", "reads files it only finds while it runs"),
            ("grep -R word .", "reads files it only finds while it runs"),
            (
                "ls --sort time web",
                "reads files it only finds while it runs",
            ),
            (
                "wc --files0-from=list",
                "reads files it only finds while it runs",
            ),
        ] {
            assert_eq!(says(cmd, &at), (words.to_string(), false), "{cmd}");
        }
        let all = "pwd; ls -la; echo ---; find . -maxdepth 3 -type f | head -n 200; \
                   echo ---; cat server.log 2>/dev/null | head -n 100";
        assert_eq!(
            says(all, &home),
            ("looks through everything in your home folder".into(), false)
        );
        assert_eq!(
            says("cat ~/.profile", &at),
            ("reads ~/.profile".into(), false)
        );
        // What else it does isn't hidden behind what it reads.
        for cmd in [
            "npm run build; cat notes.md",
            "ls | xargs cat",
            "cp a b; cat b",
        ] {
            assert!(says(cmd, &at).1, "{cmd}");
        }
    }

    #[test]
    fn reading_in_the_chats_own_folder_stays_there() {
        let dir = tempfile::tempdir().unwrap();
        let at = crate::platform::canonicalize(dir.path()).unwrap();
        let project = at.join("garden");
        std::fs::create_dir_all(project.join("web")).unwrap();
        std::fs::write(project.join("web/a.log"), "x").unwrap();
        let inside = |cmd: &str| {
            let here = Some(Here {
                cwd: &project,
                project: &project,
            });
            let reads = read(cmd, false, here).reads;
            assert!(!reads.is_empty(), "{cmd}");
            let until = Instant::now() + COUNT_FOR;
            reads
                .iter()
                .all(|r| stays_inside(&r.looks, &project, until))
        };
        let all = [
            "cat gone.log",
            "ls -R",
            "grep -rn x .",
            "cat web/*.log",
            "ls -la web",
        ];
        for cmd in all {
            assert!(inside(cmd), "{cmd}");
        }
        for cmd in [
            "cat ../x",
            "cat */a.log",
            "ls -R ..",
            "cat ~/x",
            "cat /etc/hosts",
            "cat $X",
            "grep -R x .",
            "grep -d recurse x .",
            "grep -f ../list web/a.log",
            "grep --fil=../list x web/a.log",
            "sha256sum -c web/a.log",
            "wc --files0-from=web/a.log",
            "wc --files0=web/a.log",
            "find . | xargs cat",
        ] {
            assert!(!inside(cmd), "{cmd}");
        }
        // Something that looks like a password file, anywhere in what it reads.
        std::fs::write(project.join("web/.env"), "x").unwrap();
        assert!(!inside("grep -rn x .") && !inside("ls -R") && inside("ls -la"));
        std::fs::remove_file(project.join("web/.env")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&at, project.join("web/up.log")).unwrap();
            assert!(!inside("cat web/*.log") && !inside("cat web/up.log"));
            // Where a link leads, and what is beside that.
            assert!(!inside("cat web/up.log/x") && !inside("cat web/up.log/../x"));
            assert!(!inside("cd web/up.log && cat ../garden/web/a.log"));
            std::fs::write(project.join(".netrc"), "x").unwrap();
            std::os::unix::fs::symlink("../.netrc", project.join("web/plain")).unwrap();
            assert!(!inside("cd web && cat plain") && inside("cd web && cat gone"));
            std::fs::remove_file(project.join(".netrc")).unwrap();
            // It doesn't go through links.
            assert!(inside("grep -rn x ."));
        }
        // A folder that holds the home folder is nobody's project.
        let home = dirs::home_dir().unwrap();
        assert!(!stays_inside(
            &[Look::Lists(home.clone())],
            &home,
            Instant::now() + COUNT_FOR
        ));
    }

    #[test]
    fn which_files_its_parts_read() {
        let project = tempfile::tempdir().unwrap();
        let at = crate::platform::canonicalize(project.path()).unwrap();
        std::fs::create_dir_all(at.join("web/src")).unwrap();
        let here = Some(Here {
            cwd: &at,
            project: &at,
        });
        let files = |cmd: &str| {
            let each: Option<Vec<_>> = read(cmd, false, here)
                .reads
                .into_iter()
                .map(|r| r.files)
                .collect();
            each.map(|files| files.concat())
        };
        for (cmd, named) in [
            ("rm -rf build && ls", &["."][..]),
            ("cd web && cat README.md", &["web/README.md"]),
            ("sleep 2; tail -n 5 a.log b.log", &["a.log", "b.log"]),
            (
                "cd web; cat x | head -n 3; cd src && cat y",
                &["web/x", "web/src/y"],
            ),
            ("cd web | cat x", &["x"]),
            ("mkdir -p out && echo hello && cat x", &["x"]),
        ] {
            let named: Vec<PathBuf> = named.iter().map(|f| at.join(f)).collect();
            assert_eq!(files(cmd), Some(named), "{cmd}");
        }
        // Another part may put something else there, or only running it tells.
        for cmd in [
            "npm run build && cat x",
            "ln -s y x; cat x",
            "cat x; cp y x",
            "git status && cat x",
            "echo x > y && cat y",
            "cd none; cat x",
            "cd web & cat x",
            "cd ../other && cat x",
            "cd -P web && cat x",
            "cd \"$A\" && cat x",
            "sleep 1; cat a*",
            "sleep 1; grep -rn x .",
            "sleep 1; cat $(ls)",
            "if true; then cat x; fi",
            "sudo cat x; ls",
            "A=1 cat x; ls",
            "bash -c 'cat x'; ls",
        ] {
            assert_eq!(files(cmd), None, "{cmd}");
        }
        // Nobody can look there.
        let cmd = "sleep 1; cat x";
        assert_eq!(read(cmd, true, here).reads[0].files, None);
        assert_eq!(read(cmd, false, None).reads[0].files, None);
    }
}
