//! Which lines of a text match a pattern, asked of the whole text at once:
//! most files hold no match at all, and then no line of them is looked at by
//! itself.

use regex_automata::{Input, meta};
use regex_syntax::hir::{Class, ClassBytes, ClassBytesRange, ClassUnicode, ClassUnicodeRange};
use regex_syntax::hir::{Hir, HirKind, Look, Repetition};

/// A pattern may not grow larger than this.
const MOST: usize = 1 << 24;

#[derive(Clone)]
pub(super) struct Lines {
    /// Has a match in every line the pattern has one in, and none that goes
    /// over the end of a line.
    text: Option<meta::Regex>,
    /// The pattern itself, for one line. Not needed where `text` says it all.
    line: Option<regex::Regex>,
}

impl Lines {
    pub fn new(pattern: &str, ignore_case: bool) -> Result<Self, regex::Error> {
        let mut says_it_all = true;
        let text = regex_syntax::ParserBuilder::new()
            .case_insensitive(ignore_case)
            .multi_line(true)
            .build()
            .parse(pattern)
            .ok()
            .and_then(|given| within_a_line(&given, &mut says_it_all))
            .and_then(|hir| {
                let most = meta::Config::new().nfa_size_limit(Some(MOST));
                meta::Builder::new()
                    .configure(most)
                    .build_from_hir(&hir)
                    .ok()
            });
        // (What is wrong with a pattern is also said here.)
        let line = || {
            regex::RegexBuilder::new(pattern)
                .case_insensitive(ignore_case)
                .size_limit(MOST)
                .build()
        };
        let line = (text.is_none() || !says_it_all).then(line).transpose()?;
        Ok(Self { text, line })
    }

    /// Calls `hit` with the number of each line that matches, counted from 0
    /// as `str::lines` does.
    pub fn each(&self, text: &str, mut hit: impl FnMut(usize)) {
        let in_line = |line| {
            self.line.as_ref().is_none_or(|l| {
                #[cfg(test)]
                crate::platform::counted::note_here("a pattern asked");
                l.is_match(line)
            })
        };
        let Some(re) = &self.text else {
            for (n, _) in text.lines().enumerate().filter(|(_, l)| in_line(l)) {
                hit(n);
            }
            return;
        };
        // A line ends before `\r\n` too.
        let short;
        let text = if text.contains('\r') {
            short = text.replace("\r\n", "\n");
            &short
        } else {
            text
        };
        let bytes = text.as_bytes();
        let is_end = |b: &u8| *b == b'\n';
        // Line `n` begins at `at`.
        let (mut at, mut n) = (0, 0);
        while at < bytes.len() {
            #[cfg(test)]
            crate::platform::counted::note_here("a pattern asked");
            let Some(found) = re.search_half(&Input::new(text).range(at..).earliest(true)) else {
                return;
            };
            // The first line with a match is the one this match ends in.
            let found = found.offset();
            let from = (bytes[at..found].iter().rposition(is_end)).map_or(at, |i| at + i + 1);
            if from == bytes.len() {
                return; // Nothing, after the end of the last line.
            }
            let to = (bytes[found..].iter().position(is_end)).map_or(bytes.len(), |i| found + i);
            n += bytes[at..from].iter().filter(|b| is_end(b)).count();
            if in_line(&text[from..to]) {
                hit(n);
            }
            (at, n) = (to + 1, n + 1);
        }
    }
}

/// The pattern for a text in which every line stands for itself. `None` where
/// that can't be said: then line by line.
fn within_a_line(hir: &Hir, says_it_all: &mut bool) -> Option<Hir> {
    let mut all = |subs: &[Hir]| -> Option<Vec<Hir>> {
        (subs.iter())
            .map(|sub| within_a_line(sub, says_it_all))
            .collect()
    };
    Some(match hir.kind() {
        HirKind::Empty => Hir::empty(),
        HirKind::Literal(l) if l.0.contains(&b'\n') => Hir::fail(),
        HirKind::Literal(l) => Hir::literal(l.0.clone()),
        HirKind::Class(Class::Unicode(class)) => {
            let mut class = class.clone();
            class.difference(&ClassUnicode::new([ClassUnicodeRange::new('\n', '\n')]));
            Hir::class(Class::Unicode(class))
        }
        HirKind::Class(Class::Bytes(class)) => {
            let mut class = class.clone();
            class.difference(&ClassBytes::new([ClassBytesRange::new(b'\n', b'\n')]));
            Hir::class(Class::Bytes(class))
        }
        HirKind::Look(Look::Start | Look::StartLF) => Hir::look(Look::StartLF),
        HirKind::Look(Look::End | Look::EndLF) => Hir::look(Look::EndLF),
        // These know a `\r` in the middle of a line.
        HirKind::Look(Look::StartCRLF | Look::EndCRLF) => return None,
        // The edges of words. Where a text isn't all ASCII they are slow to
        // look for, so only a line that has the rest is asked for them.
        HirKind::Look(_) => {
            *says_it_all = false;
            Hir::empty()
        }
        HirKind::Repetition(again) => {
            // A long run (`a.{24}b`) can begin again within itself: every set
            // of beginnings is a state of its own, and there are too many to
            // keep. What remains then is twice as fast for one line at a time.
            let long = again.max.unwrap_or(again.min) > 10;
            if long && !matches!(again.sub.kind(), HirKind::Literal(_)) {
                return None;
            }
            Hir::repetition(Repetition {
                sub: Box::new(within_a_line(&again.sub, says_it_all)?),
                ..again.clone()
            })
        }
        HirKind::Capture(group) => within_a_line(&group.sub, says_it_all)?,
        HirKind::Concat(subs) => Hir::concat(all(subs)?),
        HirKind::Alternation(subs) => Hir::alternation(all(subs)?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As it was: the pattern asked about every line by itself.
    fn before(re: &regex::Regex, text: &str) -> Vec<usize> {
        let lines = text.lines().enumerate();
        lines
            .filter(|(_, l)| re.is_match(l))
            .map(|(n, _)| n)
            .collect()
    }

    fn now(lines: &Lines, text: &str) -> Vec<usize> {
        let mut found = Vec::new();
        lines.each(text, |n| found.push(n));
        found
    }

    /// Every line of every file was asked about by itself.
    #[test]
    fn a_pattern_is_asked_once_for_each_line_it_finds() {
        use crate::platform::counted::here;
        let mut text = "some words in a line\n".repeat(10_000);
        let lines = |pattern| Lines::new(pattern, false).unwrap();
        for (pattern, asked) in [
            ("needle", 1),
            (r"\bneedle\b", 1),
            (r"^\s+$", 1),
            ("e.{10}needle", 1),
            (" {24}needle", 1),
            ("e.{11}needle", 10_000),
            (r"e\w{11,}needle", 10_000),
        ] {
            assert_eq!(now(&lines(pattern), &text), [0; 0]);
            assert_eq!(here("a pattern asked"), asked, "{pattern}");
        }
        text.insert_str(21 * 5_000, "a needle\nneedles\n");
        for (pattern, found, asked) in [
            ("needle", &[5_000, 5_001][..], 3),
            (r"\bneedle\b", &[5_000][..], 5),
            ("(?R)needle$", &[5_000][..], 10_002),
        ] {
            assert_eq!(now(&lines(pattern), &text), found);
            assert_eq!(here("a pattern asked"), asked, "{pattern}");
        }
    }

    #[test]
    fn the_same_lines_match_as_when_each_is_asked_by_itself() {
        #[rustfmt::skip]
        let patterns = [
            "foo", "foo|bar", "a", "", "|a", "x*", "a*b", "a{2,3}", "^a", "a$", "^$", "^", "$", "^foo$", r"^\s*$", r"\Afoo",
            r"foo\z", r"\A\z", "(?-m)^a", "(?-m)a$", "(?m)^a$", "(?s)a.b", "(?s).", "(?s)a.*b", ".", "a.b", "...", "^.{0,3}$",
            r"\s", r"\s+", r"a\s+b", r"\s$", r"\S+", r"\W", r"\D+", "[^a]", "[^a]+b", "a[^x]*b", r"[\s\S]", r"[\n]", r"[\r\n]+",
            r"\n", r"a\nb", r"\x0A", r"foo|\n|bar", r"\r", r"\r$", r"a\r", r".\r", r"\bfoo\b", r"\bfoo", r"foo\B", r"\Bo", r"\b",
            r"\B", r"^\b", r"\b{start}foo", r"foo\b{end}", r"\b{start-half}a", r"\w+", r"\w+ \w+", r"^\W*\w+\W*$", "(?i)FOO",
            "É", "(?i)É", "日本", r"\p{L}+", r"\p{Greek}", "[[:^alpha:]]", "[é-ü]", r"(?-u:\w)+", r"(?-u:\b)foo", "(?R)^a$",
            "(?mR)a$", "(?mR)^b", "(?x) a b # c", "(a|^)b", "(b|$)", "(?P<name>foo)+", "((a)|(b))c", "(foo", "[a", "a**", r"\p{no}",
            "(?i:f)oo", "o{0}", "(?:a|b|)$", "[^\n]", "[^\r]", r"[^\S\n]+$", "a{1,1000}{1,1000}{1,100}",
            "a.{0,12}b", r"\S{11,}", "^[^a]{11}", " {0,24}b",
        ];
        #[rustfmt::skip]
        let pieces = ["foo", "bar", "a", "b", "ab", "aab", "foofoo", " ", "\t", "é", "É", "ü", "日本", "λ", "x", "_", "-", ".", "\r", "\u{85}",
            "\u{2028}", "\0", "\n", "\n", "\n", "\n", "\n", "\r\n", "\r\n", "\r\n", "\n\n", "\r\r\n"];
        let mut x = 2_463_534_242u32;
        let mut dice = |n: usize| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as usize % n
        };
        let mut texts = vec![
            String::new(),
            "\n".into(),
            "\r\n".into(),
            "\r".into(),
            "a".into(),
            "a\n".into(),
        ];
        for i in 0..800 {
            // (The first half without a `\r`.)
            let some = if i % 2 == 0 {
                pieces.len()
            } else {
                pieces.len() - 12
            };
            let line = |n: usize| if n == some { "\n" } else { pieces[n] };
            texts.push((0..1 + dice(40)).map(|_| line(dice(some + 1))).collect());
        }
        let (mut matched, mut wrong) = (0, 0);
        for pattern in patterns {
            for ignore_case in [false, true] {
                let old = regex::RegexBuilder::new(pattern)
                    .case_insensitive(ignore_case)
                    .size_limit(1 << 24)
                    .build();
                let (old, new) = match (old, Lines::new(pattern, ignore_case)) {
                    (Ok(old), Ok(new)) => (old, new),
                    (old, new) => {
                        let said = |e: Option<regex::Error>| e.map(|e| e.to_string());
                        assert_eq!(said(old.err()), said(new.err()), "/{pattern}/");
                        wrong += 1;
                        continue;
                    }
                };
                for text in &texts {
                    let lines = before(&old, text);
                    assert_eq!(now(&new, text), lines, "/{pattern}/ in {text:?}");
                    matched += lines.len();
                }
            }
        }
        assert!(matched > 100_000 && wrong >= 6, "{matched} {wrong}");
    }
}
