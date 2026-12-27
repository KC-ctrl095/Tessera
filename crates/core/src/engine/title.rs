//! Conservative title handling: an uncertain answer leaves the local title intact.

use tessera_proto::{AssistantPart, Entry, EntryBody};

use super::{instructs, queues, user_preview};

/// What a chat is named after.
pub(super) struct First {
    /// The message as its first line in a list.
    pub said: String,
    /// All its words, for the model that names the chat.
    pub written: String,
    /// Nobody wrote a word yet, `said` is only what the files are called.
    pub only_files: bool,
}

impl First {
    /// The name a chat has until something better is known.
    pub(super) fn name(&self) -> String {
        if self.only_files {
            crate::util::one_line(&self.said, 60)
        } else {
            fallback(&self.said)
        }
    }
}

/// A chat with a first name, and what makes a better one.
pub(super) struct Naming {
    /// The name it has.
    pub named: String,
    /// What a model reads to name it.
    pub asked: String,
    /// The answer's first words, better than the name of a file.
    pub answered: Option<String>,
}

/// The first message with words that set the chat its task: the person's, a
/// job's, never a helper's report or what the app says by itself. Without any
/// it is the first that brought files.
pub(super) fn first(entries: &[Entry]) -> Option<First> {
    let mut files = None;
    for entry in entries {
        let EntryBody::User { content, author } = &entry.body else {
            continue;
        };
        if !instructs(author.as_deref()) {
            continue;
        }
        let Some(said) = user_preview(content).filter(|said| !said.trim().is_empty()) else {
            continue;
        };
        let written = queues::written(content);
        let first = First {
            only_files: written.trim().is_empty(),
            // A goal's note is for the agent, the goal itself is the task.
            written: if written.starts_with(super::GOAL_SET) {
                said.clone()
            } else {
                written
            },
            said,
        };
        if !first.only_files {
            return Some(first);
        }
        files.get_or_insert(first);
    }
    files
}

/// More was said to it than what it is named after.
pub(super) fn goes_on(entries: &[Entry]) -> bool {
    let said = entries.iter().filter(|entry| {
        matches!(&entry.body, EntryBody::User { author, .. } if instructs(author.as_deref()))
    });
    said.count() > 1
}

/// What the chat answered last.
pub(super) fn answered(entries: &[Entry]) -> Option<String> {
    entries.iter().rev().find_map(|entry| match &entry.body {
        EntryBody::Assistant { content, .. } => {
            Some(final_answer(content)).filter(|text| !text.trim().is_empty())
        }
        _ => None,
    })
}

/// A name that an older version made from what the app itself wrote into the chat.
pub(super) fn from_a_report(title: &str) -> bool {
    title.starts_with("[Report from")
}

/// The task's name in the title an older version gave a scheduled run, which
/// ended in its date: "Water the beds · 2026-10-12 18:05".
pub(super) fn without_date(title: &str) -> Option<&str> {
    let (name, date) = title.rsplit_once(" · ")?;
    let digits = |c: char| if c.is_ascii_digit() { '0' } else { c };
    (date.chars().map(digits).eq("0000-00-00 00:00".chars()) && !name.is_empty()).then_some(name)
}

/// Providers keep thinking separate from answer text. Only the last answer
/// block is a title candidate, never a reasoning block or earlier commentary.
pub(super) fn final_answer(parts: &[AssistantPart]) -> String {
    parts
        .iter()
        .rev()
        .find_map(|part| match part {
            AssistantPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

/// The first sentence of a message, or as much of it as a row holds. What
/// marks code in it is no word: neither a fence's line nor the ticks around a
/// name.
pub(super) fn fallback(first: &str) -> String {
    let words = first
        .lines()
        .filter(|line| !line.trim_start().starts_with("```"))
        .flat_map(str::split_whitespace)
        .map(|word| word.replace('`', ""))
        .filter(|word| !word.is_empty());
    let mut name = String::new();
    for (i, word) in words.enumerate() {
        // ("Good morning!" is a sentence and no name.)
        let begins = i > 2 && !word.starts_with(char::is_lowercase);
        if begins && name.ends_with(['.', '!', '?']) {
            break;
        }
        if i > 0 && name.chars().count() + word.chars().count() > 47 {
            name.truncate(name.trim_end_matches([',', ';', ':', '.']).len());
            name.push('…');
            break;
        }
        if i > 0 {
            name.push(' ');
        }
        name.push_str(&word);
    }
    let name = match name.trim_end_matches('.') {
        "" => &name,
        name => name,
    };
    crate::util::one_line(name, 60)
}

pub(super) fn clean(answer: &str) -> Option<String> {
    let decorations = ['"', '\'', '“', '”', '‘', '’', '*', '#', '`'];
    let mut title = answer.trim().trim_matches(decorations).trim();
    if let Some((label, rest)) = title.split_once(':')
        && matches!(
            label.trim().to_ascii_lowercase().as_str(),
            "title" | "chat title" | "conversation title"
        )
    {
        title = rest.trim();
    }
    title = title.trim_matches(decorations).trim();
    // A label on its own line is fine, but multiple answer lines are ambiguous.
    if title.lines().count() != 1 {
        return None;
    }
    let title = title.trim_end_matches(['.', '!', '?']).trim();
    let lower = title.to_lowercase();
    let reasoning = [
        "we need",
        "we should",
        "we can",
        "i need",
        "i should",
        "i think",
        "i will",
        "i'll",
        "let me",
        "let's",
        "maybe",
        "perhaps",
        "the user",
        "the title",
        "a title",
        "this title",
        "here is",
        "here's",
        "sure",
        "final answer",
        "analysis",
        "reasoning",
        "thinking",
        // What the app writes about files and helpers is no name either.
        "attached image",
        "attached file",
        "report from",
    ];
    // What a model says that was shown nothing it could name.
    let nothing = [
        "new chat",
        "new conversation",
        "new session",
        "untitled",
        "untitled chat",
        "untitled conversation",
        "private chat",
        "chat",
        "conversation",
        "title",
        "no title",
    ];
    if title.chars().count() < 3
        || title.starts_with('[')
        || nothing.contains(&lower.as_str())
        || title.chars().count() > 80
        || title.split_whitespace().count() > 10
        || title.contains(['\n', '\r', '<', '>'])
        // Several sentences are reasoning, not a title; a dot inside a word
        // ("Node.js", "example.com") is fine.
        || title
            .split_whitespace()
            .rev()
            .skip(1)
            .any(|w| w.ends_with(['.', '!', '?', ';']))
        || title.chars().any(char::is_control)
        || reasoning.iter().any(|prefix| {
            lower == *prefix
                || lower.strip_prefix(prefix).is_some_and(|rest| {
                    rest.starts_with(|c: char| c.is_whitespace() || c == ':' || c == ',')
                })
        })
    {
        return None;
    }
    Some(title.split_whitespace().collect::<Vec<_>>().join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_strips_quotes_labels_and_punctuation() {
        for answer in [
            "\"Water Violet and Daisy\"",
            "Title: Water Violet and Daisy",
            "\"Title: Water Violet and Daisy\"",
            "Chat title: ‘Water Violet and Daisy’",
            "Title:\nWater Violet and Daisy",
            "Water Violet and Daisy.",
        ] {
            assert_eq!(
                clean(answer).as_deref(),
                Some("Water Violet and Daisy"),
                "{answer}"
            );
        }
    }

    #[test]
    fn the_first_words_come_without_the_marks_of_code() {
        for (message, title) in [
            (
                "The pump hums again. I ran `systemctl status pump` and got this:\n\n```sh\n$ systemctl",
                "The pump hums again",
            ),
            (
                "Hi Robin! Can you look at the balcony plan, and tell me what is missing?",
                "Hi Robin! Can you look at the balcony plan, and…",
            ),
            (
                "make a plan step by step for the pond",
                "make a plan step by step for the pond",
            ),
            ("Did the pkg. arrive? I was out.", "Did the pkg. arrive?"),
            (
                "```js\nconst beds = plan.beds;\n```",
                "const beds = plan.beds;",
            ),
            ("Why does `a` fail?", "Why does a fail?"),
            ("Water the beds", "Water the beds"),
        ] {
            assert_eq!(fallback(message), title);
        }
    }

    #[test]
    fn titles_with_dots_inside_words_stay() {
        assert_eq!(clean("Node.js Setup").as_deref(), Some("Node.js Setup"));
        assert_eq!(
            clean("Fix example.com DNS").as_deref(),
            Some("Fix example.com DNS")
        );
        assert_eq!(clean("Why is CI slow?").as_deref(), Some("Why is CI slow"));
        assert_eq!(clean("Plan it. Then write the title"), None);
    }

    #[test]
    fn title_rejects_leaked_reasoning_and_ambiguous_answers() {
        let first = "Water Violet and Daisy corners behind the allotment please";
        for answer in [
            "We need title 3-7 words. Maybe \"Water Viol…",
            "We need a short title",
            "Maybe Water Violet and Daisy",
            "I think Water Violet and Daisy",
            "Water the allotment. Keep corners moist.",
            "Water Violet and Daisy\nKeep corners moist",
            "<think>Choose a title</think>Water Violet and Daisy",
            "One two three four five six seven eight nine ten eleven",
            "",
            "   ",
            "Title:",
            "New chat",
            "\"New Chat\"",
            "Untitled conversation.",
            "[Report from subagent Good neighbours ·",
            "Report from subagent Good neighbours",
            "[Attached image: upper-bed.png · 184 KB]",
            "Attached image: upper-bed.png",
        ] {
            assert_eq!(clean(answer), None, "{answer}");
            assert_eq!(
                clean(answer).unwrap_or_else(|| fallback(first)),
                "Water Violet and Daisy corners behind the…"
            );
        }
    }

    #[test]
    fn title_uses_only_final_text_not_thinking_or_commentary() {
        let thinking = AssistantPart::Thinking {
            text: "We need title 3-7 words. Maybe \"Water Viol…".into(),
            opaque: None,
        };
        let parts = vec![
            AssistantPart::Text {
                text: "Let me choose a title".into(),
            },
            thinking.clone(),
            AssistantPart::Text {
                text: "Title: Water Violet and Daisy".into(),
            },
        ];
        assert_eq!(
            clean(&final_answer(&parts)).as_deref(),
            Some("Water Violet and Daisy")
        );
        assert_eq!(final_answer(&[thinking]), "");
    }

    #[test]
    fn a_scheduled_run_loses_only_its_date() {
        for (title, name) in [
            ("Water the beds · 2026-10-12 18:05", Some("Water the beds")),
            ("A · B · 2026-10-12 18:05", Some("A · B")),
            ("Water the beds", None),
            ("Water the beds · soon", None),
            (" · 2026-10-12 18:05", None),
        ] {
            assert_eq!(without_date(title), name, "{title}");
        }
    }

    #[test]
    fn title_fallback_is_short_and_handles_unicode() {
        assert_eq!(fallback("  Sort\n the photos.  "), "Sort the photos");
        assert_eq!(fallback("..."), "...");
        let long = "写真".repeat(100);
        assert!(fallback(&long).chars().count() <= 61);
    }
}
