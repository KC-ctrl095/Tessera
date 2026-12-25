//! The vocabulary hint for the final pass of speech recognition: names and
//! unusual words the person is likely to say (their bots and computers, the
//! app's own words, distinctive words from the recent chat). Whisper reads it
//! as text that came before the speech, so it spells those words the way the
//! chat does ("Zinnia", not "cinema"). It is built on the server, kept
//! short, and only ever given to a speech engine on this server or on the
//! owner's own local network (never to a cloud service).
//!
//! The hint leaves the chat: Whisper takes it on its command line (it has
//! no other way in; other users of this computer can read command lines),
//! and a local service gets it in the request. So the chat's part is built
//! only from what the person wrote themselves, never for a private chat
//! (`Inner::voice_hint`), never holds a saved password or key or anything
//! that looks like one, and of words with digits only the kind a model
//! number has ("Q42", "ZXQ4000") might help. We skip those too, like "foobar7".
//! And an engine's answer that merely repeats the hint is thrown away on
//! every route (`voice::echoes_hint`): the hint is never the person's words.

/// Whisper's prompt may hold half its 448-token text window; far less is
/// enough for a glossary and keeps the extra decoding time small.
pub const MAX_HINT_BYTES: usize = 360;
const MAX_TERMS: usize = 40;
const MAX_WORD: usize = 24;

/// Words the app itself uses for things a person asks it to do.
const PRODUCT_WORDS: &[&str] = &["Tessera", "sub agents", "whiteboard", "web view"];

/// Capitalised words that say nothing about the vocabulary.
const PLAIN: &[&str] = &[
    "i",
    "i'm",
    "i'll",
    "i've",
    "i'd",
    "ok",
    "okay",
    "yes",
    "no",
    "hi",
    "hello",
    "thanks",
    "please",
    "sure",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

/// The hint for `names` (people's bots, computers; most important first)
/// and `recent` chat texts (newest first). Empty when there is nothing.
pub fn vocabulary<'a>(
    names: impl IntoIterator<Item = &'a str>,
    recent: impl IntoIterator<Item = &'a str>,
) -> String {
    vocabulary_without(names, recent, &|_| false)
}

/// [`vocabulary`], leaving out every term `secret` says must not leave the
/// chat (a saved password or key).
pub fn vocabulary_without<'a>(
    names: impl IntoIterator<Item = &'a str>,
    recent: impl IntoIterator<Item = &'a str>,
    secret: &dyn Fn(&str) -> bool,
) -> String {
    let mut terms: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut used = 0;
    let mut add = |term: &str, terms: &mut Vec<String>| -> bool {
        let term = term.trim();
        if term.is_empty() || terms.len() >= MAX_TERMS || secret(term) {
            return terms.len() < MAX_TERMS;
        }
        // ", " between terms and the closing ".".
        let cost = term.len() + 2;
        if used + cost > MAX_HINT_BYTES {
            return false;
        }
        if seen.insert(term.to_lowercase()) {
            used += cost;
            terms.push(term.to_string());
        }
        true
    };
    for name in names {
        if let Some(name) = clean_name(name)
            && !add(&name, &mut terms)
        {
            break;
        }
    }
    for word in PRODUCT_WORDS {
        add(word, &mut terms);
    }
    'texts: for text in recent {
        for word in distinctive(text) {
            if !add(word, &mut terms) {
                break 'texts;
            }
        }
    }
    if terms.is_empty() {
        String::new()
    } else {
        format!("{}.", terms.join(", "))
    }
}

/// A saved name as a speech hint: plain words only, a few at most.
fn clean_name(name: &str) -> Option<String> {
    if !name
        .chars()
        .all(|c| c.is_alphanumeric() || c == ' ' || "-'.()".contains(c))
    {
        return None;
    }
    let words: Vec<&str> = name
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()))
        .collect();
    let ok = !words.is_empty()
        && words.iter().all(|w| !w.is_empty())
        && words.len() <= 3
        && words.iter().all(|w| plain_word(w) && w.len() <= MAX_WORD)
        && words.iter().any(|w| w.chars().any(char::is_alphabetic));
    ok.then(|| words.join(" "))
}

/// Letters, digits and the joiners a name can have inside it (D'Zin, Wi-Fi).
fn plain_word(w: &str) -> bool {
    w.chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '-' | '\'' | '.'))
}

/// Words of `text` that look like names or terms: capitalised in the middle
/// of a sentence, or with capitals inside (HDMI, ZyxMesh). Addresses,
/// paths, code and long strings are left out, and so is every word with a
/// digit in it: that is what a password or a recovery code typed into the
/// chat looks like ("foobar7", "Summer24", "K7QX2M9P"), and a model number
/// ("Q42") can't be told apart from them.
fn distinctive(text: &str) -> impl Iterator<Item = &str> {
    let mut sentence_start = true;
    text.split_whitespace().filter_map(move |raw| {
        let starts = sentence_start;
        sentence_start = raw.ends_with(['.', '!', '?', ':']) || raw.starts_with('#');
        if raw.contains([
            '/', '@', '\\', '_', '=', '<', '>', '{', '}', '[', ']', '`', '$', '|', '*',
        ]) {
            return None;
        }
        let word = raw.trim_matches(|c: char| !c.is_alphanumeric());
        let word = word
            .strip_suffix("'s")
            .or_else(|| word.strip_suffix("’s"))
            .unwrap_or(word);
        if word.len() < 2 || word.len() > MAX_WORD || !plain_word(word) {
            return None;
        }
        let letters = word.chars().filter(|c| c.is_alphabetic()).count();
        if letters == 0 || PLAIN.contains(&word.to_lowercase().as_str()) {
            return None;
        }
        if word.chars().any(char::is_numeric) {
            return None;
        }
        let inner_capital = word.chars().skip(1).any(char::is_uppercase);
        let capital = word.chars().next().is_some_and(char::is_uppercase);
        let keep = (inner_capital && letters >= 2) || (capital && !starts && letters >= 3);
        keep.then_some(word)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_first_then_the_apps_words_then_the_chats() {
        let hint = vocabulary(
            ["Atlas", "Kiosk (2)", "Courier"],
            [
                "Restart the Dahlia pump and check the HDMI on the Q42 phone.",
                "Ask Opus about it. The Zorb is fine.",
            ],
        );
        assert_eq!(
            hint,
            "Atlas, Kiosk 2, Courier, Tessera, sub agents, whiteboard, web view, Dahlia, HDMI, Opus, Zorb."
        );
    }

    #[test]
    fn plain_sentence_starts_code_paths_and_addresses_are_left_out() {
        let hint = vocabulary(
            [],
            [
                "Then run cargo test in ./Atlas/tessera with RUST_LOG=debug. I think So.",
                "Mail me at someone@example.com or see https://example.com/Page now.",
                "Yes. Okay. The thing works on Monday.",
                "averyveryverylongwordwithoutanybreaks ThisIsAlsoFarTooLongToBeAWord",
            ],
        );
        assert_eq!(hint, "Tessera, sub agents, whiteboard, web view.");
    }

    #[test]
    fn the_hint_is_bounded_and_has_no_duplicates() {
        // Distinct words without digits: NAMEBA, NAMEBB, ...
        let letters = |i: usize| -> String {
            [i / 26, i % 26]
                .iter()
                .map(|n| char::from(b'A' + *n as u8))
                .collect()
        };
        let many: Vec<String> = (0..200)
            .map(|i| format!("see NAME{}X here", letters(i + 26)))
            .collect();
        let hint = vocabulary(["Opus", "opus", "OPUS"], many.iter().map(String::as_str));
        assert!(hint.len() <= MAX_HINT_BYTES + 1, "{}", hint.len());
        assert!(hint.len() > 300, "{}", hint.len());
        assert_eq!(hint.matches("pus").count(), 1);
        assert!(hint.split(", ").count() <= MAX_TERMS);
        assert!(hint.ends_with('.'));
    }

    #[test]
    fn what_looks_like_a_password_or_is_a_saved_one_stays_out() {
        // A word with digits is what a password or a recovery code looks
        // like, wherever it stands: model numbers go with them.
        let hint = vocabulary(
            [],
            [
                "The Q42 and the ZXQ4000 are fine, and so is TV101.",
                "My login is foobar7 and then Summer24 or maybe Tr0ub4dor here.",
                "Use the Zorb8 with Zed11 today.",
            ],
        );
        assert_eq!(hint, "Tessera, sub agents, whiteboard, web view.");
        // A saved value is left out whatever it looks like, also as a name.
        let saved = ["Dahlia", "Q42"];
        let hint = vocabulary_without(
            ["Dahlia", "Nova"],
            ["Restart the Dahlia pump and the Q42 and the HDMI."],
            &|term| saved.iter().any(|s| s.eq_ignore_ascii_case(term)),
        );
        assert_eq!(
            hint,
            "Nova, Tessera, sub agents, whiteboard, web view, HDMI."
        );
    }

    /// Capitals with digits are the shape of a recovery code as much as of
    /// a model number: none of them is vocabulary.
    #[test]
    fn capitals_with_digits_stay_out() {
        let hint = vocabulary(
            [],
            ["My code is K7QX2M9P and the other is 4HJ8KL2N, on the Q42 and the HDMI."],
        );
        assert_eq!(hint, "Tessera, sub agents, whiteboard, web view, HDMI.");
    }

    #[test]
    fn nothing_odd_in_names_reaches_the_engine() {
        assert_eq!(clean_name("  Nova  "), Some("Nova".into()));
        assert_eq!(clean_name("rm -rf /"), None);
        assert_eq!(clean_name("a b c d"), None);
        assert_eq!(clean_name("--"), None);
        assert_eq!(
            vocabulary(["$(boom)"], []),
            "Tessera, sub agents, whiteboard, web view."
        );
    }
}
