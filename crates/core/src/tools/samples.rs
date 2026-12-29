//! Texts a pattern takes, made from the pattern itself: for the tests of the
//! quick looks that go before one.

use regex::Regex;
use regex_syntax::hir::{Class, Hir, HirKind};

/// Numbers that look random and are the same in every run.
struct Dice(u64);

impl Dice {
    /// 0 up to (not with) `n`.
    fn roll(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

/// `n` texts that `pattern` matches.
pub(crate) fn matching(pattern: &str, n: usize) -> Vec<String> {
    let hir = regex_syntax::parse(pattern).unwrap();
    let re = Regex::new(pattern).unwrap();
    let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
    // (What a pattern asks of the characters around it may not hold.)
    let mut texts = (0..n * 50).map(|_| {
        let mut text = String::new();
        write(&hir, &mut dice, &mut text);
        text
    });
    let out: Vec<String> = texts.by_ref().filter(|t| re.is_match(t)).take(n).collect();
    assert_eq!(out.len(), n, "too few texts for {pattern}");
    out
}

fn write(hir: &Hir, dice: &mut Dice, out: &mut String) {
    match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => {}
        HirKind::Literal(l) => out.push_str(std::str::from_utf8(&l.0).unwrap()),
        HirKind::Class(Class::Unicode(class)) => {
            let ranges = class.ranges();
            let range = ranges[dice.roll(ranges.len())];
            let (from, to) = (range.start() as u32, range.end() as u32);
            let c = from + dice.roll((to - from + 1) as usize) as u32;
            // (The gap in the middle of all characters is none.)
            out.push(char::from_u32(c).unwrap_or(range.start()));
        }
        HirKind::Class(Class::Bytes(_)) => panic!("a pattern of bytes"),
        HirKind::Repetition(r) => {
            let more = r.max.map_or(5, |max| (max - r.min).min(5)) as usize;
            for _ in 0..r.min as usize + dice.roll(more + 1) {
                write(&r.sub, dice, out);
            }
        }
        HirKind::Capture(c) => write(&c.sub, dice, out),
        HirKind::Concat(all) => all.iter().for_each(|h| write(h, dice, out)),
        HirKind::Alternation(any) => write(&any[dice.roll(any.len())], dice, out),
    }
}
