//! Takes a command line apart the way a shell does: into programs with their words, also those that run inside of other
//! words (`$(…)`, `` `…` ``, `<(…)`).

use std::str::Chars;

/// Inside of each other deeper than this they are not taken apart.
const DEEPEST: usize = 10;
/// A longer command line isn't read. (Linux doesn't start one either.)
const LONGEST: usize = 128 << 10;
/// Stands where something ran. No program is called that.
const HERE: &str = "$()";

#[derive(Default)]
pub(super) struct Found {
    /// The programs of the command line itself, each with its words: without quotes, comments, and the files its input
    /// comes from and its output goes to.
    pub(super) own: Vec<Vec<String>>,
    /// Those that run inside of its words.
    pub(super) inside: Vec<Vec<String>>,
    /// Text for one of them is written in there (`<<`).
    pub(super) with_text: bool,
    /// One of them runs on by itself (`&`): nothing after it waits for it or ends it.
    pub(super) runs_on: bool,
}

/// `None`: it is too long, too much is inside of each other, or nobody can tell.
pub(super) fn read(command: &str) -> Option<Found> {
    if command.len() > LONGEST {
        return None;
    }
    let mut found = Found::default();
    found.own = found.commands(&mut command.chars(), false, 0)?;
    Some(found)
}

/// The commands that were read, and the one that is being read.
#[derive(Default)]
struct Line {
    done: Vec<Vec<String>>,
    words: Vec<String>,
    word: Option<String>,
    /// The next word is a file, not one of the command's.
    file: bool,
    /// One of them may be a `case`: it has a `)` of its own after each pattern.
    case: bool,
    /// One was sent to the background, and nothing after it waits for it or ends it.
    runs_on: bool,
    /// The first sign of two was read just now (`&&`, `|&`).
    two: bool,
}

/// It waits for what was started before it, or ends it.
fn waits_or_ends(words: &[String]) -> bool {
    let has = |what: &str| words.iter().any(|word| word == what);
    match words[0].as_str() {
        "wait" | "pkill" | "killall" => true,
        "kill" => !has("-0"),
        "while" | "until" => has("kill") || has("pgrep"),
        "tail" => words.iter().any(|word| word.starts_with("--pid")),
        _ => false,
    }
}

impl Line {
    fn add(&mut self, text: &str) {
        self.word.get_or_insert_default().push_str(text);
    }

    fn push(&mut self, c: char) {
        self.word.get_or_insert_default().push(c);
    }

    fn end_word(&mut self) {
        if let Some(word) = self.word.take()
            && !std::mem::take(&mut self.file)
        {
            self.words.push(word);
        }
    }

    fn end_command(&mut self) {
        self.end_word();
        self.file = false;
        if !self.words.is_empty() {
            self.case |= self.words.iter().any(|word| word == "case");
            self.runs_on &= !waits_or_ends(&self.words);
            self.done.push(std::mem::take(&mut self.words));
        }
    }
}

impl Found {
    /// The commands up to the end. `closes`: up to the `)` that belongs to a `(` before them.
    fn commands(
        &mut self,
        rest: &mut Chars,
        closes: bool,
        deep: usize,
    ) -> Option<Vec<Vec<String>>> {
        let mut line = Line::default();
        let (mut quoted, mut braces) = (false, 0);
        // The texts that come after this line.
        let mut texts: Vec<End> = Vec::new();
        while let Some(c) = rest.next() {
            let next = rest.as_str();
            let plain = !quoted && braces == 0;
            if matches!(c, '`' | '$' | '<' | '>') && self.runs(c, rest, quoted, deep)? {
                line.add(HERE);
                continue;
            }
            match c {
                '\\' => {
                    let c = rest.next();
                    if quoted && !matches!(c, Some('"' | '$' | '`' | '\\' | '\n')) {
                        line.push('\\');
                    }
                    if let Some(c) = c.filter(|c| *c != '\n') {
                        line.push(c);
                    }
                }
                '"' => {
                    quoted = !quoted;
                    line.add("");
                }
                // Some of `"${x#…}"` is read as if there were no quotes around it, some isn't.
                '\'' | '<' | '>' if quoted && braces > 0 => return None,
                '\'' if !quoted => {
                    let (text, after) = next.split_once('\'')?;
                    line.add(text);
                    *rest = after.chars();
                }
                '$' if !quoted && next.starts_with('\'') => {
                    rest.next();
                    line.add("");
                    loop {
                        match rest.next()? {
                            '\'' => break,
                            // It stands for something else. Whoever runs this text runs something unknown.
                            '\\' => {
                                rest.next();
                                line.add(";$();");
                            }
                            c => line.push(c),
                        }
                    }
                }
                '$' if next.starts_with('{') => {
                    rest.next();
                    braces += 1;
                    line.add("${");
                }
                '}' if braces > 0 => {
                    braces -= 1;
                    line.push(c);
                }
                ' ' | '\t' if plain => line.end_word(),
                '#' if plain && line.word.is_none() => {
                    *rest = next[next.find('\n').unwrap_or(next.len())..].chars();
                }
                '<' | '>' if plain => {
                    // (The number before it is its own: `2>`.)
                    line.word
                        .take_if(|word| word.bytes().all(|b| b.is_ascii_digit()));
                    line.end_word();
                    self.with_text |= c == '<' && next.starts_with('<');
                    if c == '<' && next.starts_with('<') && !next.starts_with("<<") {
                        texts.push(End::read(rest));
                    } else {
                        *rest = next.trim_start_matches(['<', '>', '&', '|']).chars();
                        line.file = true;
                    }
                }
                '&' if plain && next.starts_with('>') => line.end_word(),
                ';' | '&' | '|' if plain => {
                    line.end_command();
                    // (Of `&&` and `|&` the second is no `&` by itself.)
                    let two = std::mem::replace(&mut line.two, next.starts_with('&'));
                    line.runs_on |= c == '&' && !two && !line.two && !line.done.is_empty();
                }
                '\n' if plain => {
                    line.end_command();
                    for end in texts.drain(..) {
                        let text = end.text_before(rest, closes)?;
                        if !end.quoted {
                            self.text(text, deep)?;
                        }
                    }
                }
                '(' if plain && next.starts_with('(') => {
                    rest.next();
                    self.calculation(rest, deep + 1)?;
                }
                '(' if plain => {
                    line.end_command();
                    if deep >= DEEPEST || !texts.is_empty() {
                        return None;
                    }
                    line.done.extend(self.commands(rest, true, deep + 1)?);
                }
                ')' if plain => {
                    let before = line.done.len();
                    line.end_command();
                    match (closes, line.case) {
                        (true, false) if texts.is_empty() => {
                            self.runs_on |= line.runs_on;
                            return Some(line.done);
                        }
                        // It closes nothing: before it stands a pattern of `case`.
                        (false, true) => line.done.truncate(before),
                        _ => return None,
                    }
                }
                c => line.push(c),
            }
        }
        line.end_command();
        self.runs_on |= line.runs_on;
        // What never ends was something else than it looked like.
        (!closes && !quoted && braces == 0 && texts.is_empty()).then_some(line.done)
    }

    /// Whether something runs inside of a word from here on. Then it is read.
    fn runs(&mut self, c: char, rest: &mut Chars, quoted: bool, deep: usize) -> Option<bool> {
        let next = rest.as_str();
        // (`${ make; }`: only newer shells run that.)
        let newer = ["{ ", "{\t", "{\n", "{|"];
        if c == '$' && newer.iter().any(|new| next.starts_with(new)) {
            return None;
        }
        if c != '`' && !(next.starts_with('(') && (c == '$' || !quoted)) {
            return Some(false);
        }
        if deep >= DEEPEST {
            return None;
        }
        let found = if c == '`' {
            let mut text = String::new();
            loop {
                match (rest.next()?, rest.as_str().chars().next()) {
                    ('`', _) => break,
                    ('\\', Some(c @ ('`' | '\\' | '$'))) => {
                        rest.next();
                        text.push(c);
                    }
                    // Between quotes this is one more, elsewhere it isn't.
                    ('\\', Some('"')) if quoted => return None,
                    (c, _) => text.push(c),
                }
            }
            self.commands(&mut text.chars(), false, deep + 1)?
        } else if c == '$' && next.starts_with("((") {
            *rest = next[2..].chars();
            self.calculation(rest, deep + 1)?;
            Vec::new()
        } else {
            rest.next();
            self.commands(rest, true, deep + 1)?
        };
        self.inside.extend(found);
        Some(true)
    }

    /// Up to the `))` after a `((`. `None`: that was something else.
    fn calculation(&mut self, rest: &mut Chars, deep: usize) -> Option<()> {
        let mut open = 0;
        loop {
            match rest.next()? {
                '(' => open += 1,
                ')' if open > 0 => open -= 1,
                ')' => return (rest.next()? == ')').then_some(()),
                c @ ('`' | '$') => {
                    self.runs(c, rest, true, deep)?;
                }
                _ => {}
            }
        }
    }

    /// A text for a program. Quotes mean nothing in there.
    fn text(&mut self, text: &str, deep: usize) -> Option<()> {
        let mut rest = text.chars();
        while let Some(c) = rest.next() {
            match c {
                '\\' => {
                    rest.next();
                }
                '`' | '$' => {
                    self.runs(c, &mut rest, true, deep)?;
                }
                // (In `${x#<(make)}` it runs, alone it doesn't.)
                '<' | '>' if rest.as_str().starts_with('(') => return None,
                _ => {}
            }
        }
        Some(())
    }
}

/// What ends a text for a program: the word after `<<`.
struct End {
    word: String,
    /// Some of it is quoted: then the text is taken as it is.
    quoted: bool,
    /// Tabs may stand before it (`<<-`).
    tabs: bool,
}

impl End {
    fn read(rest: &mut Chars) -> End {
        let next = &rest.as_str()[1..];
        let tabs = next.starts_with('-');
        let next = next.strip_prefix('-').unwrap_or(next);
        *rest = next.trim_start_matches([' ', '\t']).chars();
        let (mut word, mut quote, mut quoted) = (String::new(), None, false);
        loop {
            let before = rest.clone();
            match rest.next() {
                None => break,
                Some(c) if quote == Some(c) => quote = None,
                Some(c @ ('\'' | '"')) if quote.is_none() => (quote, quoted) = (Some(c), true),
                Some('\\') if quote != Some('\'') => {
                    quoted = true;
                    word.extend(rest.next());
                }
                Some(c) if quote.is_none() && " \t\n;&|()<>".contains(c) => {
                    *rest = before;
                    break;
                }
                Some(c) => word.push(c),
            }
        }
        End { word, quoted, tabs }
    }

    /// The text up to this end, which is skipped too. `None`: there is none, or nobody can tell.
    fn text_before<'a>(&self, rest: &mut Chars<'a>, closes: bool) -> Option<&'a str> {
        let next = rest.as_str();
        let tabs: &[char] = if self.tabs { &['\t'] } else { &[] };
        let after = |line: &'a str| line.trim_start_matches(tabs).strip_prefix(&*self.word);
        let ends = |more: &str| matches!(more, "" | "\n") || closes && more.contains(')');
        let text = next
            .split_inclusive('\n')
            .take_while(|line| !after(line).is_some_and(ends));
        let (text, next) = next.split_at(text.map(str::len).sum());
        *rest = after(next)?.chars();
        // (`EOF)` ends both for some shells, `EOF )` for fewer.)
        matches!(rest.clone().next(), None | Some('\n')).then_some(text)
    }
}
