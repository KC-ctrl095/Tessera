//! Shared source markers and narrow old-server completion fallbacks.
use crate::{AssistantPart, ContentPart, Entry, EntryBody, StopReason, UserNotification};
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerRules {
    space: String,
    line_break: String,
    brief_tail: usize,
    max_lead_in: usize,
    plan_heads: Vec<String>,
    plan_actions: Vec<String>,
    result_words: Vec<String>,
    lead_ins: Vec<String>,
    numbered_lead: String,
}

static RULES: LazyLock<AnswerRules> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../apps/tessera/ui/src/lib/answer-rules.json"
    ))
    .expect("shared answer rules")
});

fn space(c: char) -> bool {
    RULES.space.contains(c)
}

pub fn trim_answer_text(text: &str) -> &str {
    text.trim_matches(space)
}

fn harness_note(content: &[ContentPart], label: &str) -> bool {
    content
        .iter()
        .find_map(|p| match p {
            ContentPart::Text { text } => {
                let text = text.trim_start_matches(space);
                (!text.is_empty()).then_some(text)
            }
            _ => None,
        })
        .is_some_and(|text| text.starts_with(label))
}

/// Persisted on acknowledgements, not on anything the agent tells the user.
pub const CHECK_AUTHOR: &str = "harness:completion";

/// A narrow legacy fallback: meaningful answers such as "✓ Tests passed"
/// are content, not protocol.
pub fn is_check_ack(text: &str) -> bool {
    let t = trim_answer_text(text);
    if !t.chars().any(|c| matches!(c, '✓' | '✔' | '✅'))
        || t.chars().any(|c| RULES.line_break.contains(c))
    {
        return false;
    }
    let words = t
        .trim_matches(|c: char| matches!(c, '✓' | '✔' | '✅' | '.' | '!') || space(c))
        .to_ascii_lowercase();
    matches!(
        words.as_str(),
        "" | "done" | "checked" | "ok" | "okay" | "acknowledged"
    )
}

pub fn check_ack_parts(content: &[AssistantPart]) -> bool {
    let text: String = content
        .iter()
        .filter_map(|p| match p {
            AssistantPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    is_check_ack(&text)
        && content
            .iter()
            .all(|p| !matches!(p, AssistantPart::ToolCall { name, .. } if name != "task"))
}

/// How every mid-turn note starts, also the ones older servers stored.
pub const MID_TURN_PREFIX: &str = "[Mid-turn update]";

/// Read before what the user sent while the agent worked. It is their word
/// on what to do now, not an aside to fit around the plan.
pub const MID_TURN_MESSAGE: &str = "[Mid-turn update] The user sent the message(s) below while you were working. \
They are the user's current direction: follow them over your plan and the task ledger unless they say otherwise. \
Reply first, in words they see: the answer if they ask something (look it up first if you must), else one line that you have it. \
It stays under their message while you work. Then act, and go on with what they did not change.";

pub const MESSAGE_BURST: &str = "[Message burst]";

/// How the note with today's date and the model in use starts.
pub const ENVIRONMENT_UPDATE: &str = "[Environment update]";

/// How the note starts that tells an agent the person stopped a command of
/// its own. The command's step says it to them.
pub const COMMAND_STOPPED: &str = "[Command stopped]";

/// Internal protocol stays in model history, never in a client or a report.
pub fn is_protocol_entry(e: &Entry) -> bool {
    is_protocol_body(&e.body)
}

pub fn is_protocol_body(body: &EntryBody) -> bool {
    match body {
        EntryBody::Assistant { author, .. } => author.as_deref() == Some(CHECK_AUTHOR),
        EntryBody::User { content, author } => {
            author.as_deref() == Some("harness")
                && (harness_note(content, "[Completion check]")
                    || harness_note(content, MID_TURN_PREFIX)
                    || harness_note(content, MESSAGE_BURST)
                    || harness_note(content, ENVIRONMENT_UPDATE)
                    || harness_note(content, COMMAND_STOPPED))
        }
        _ => false,
    }
}

/// What a client gets of a stored entry (`previous`: the hidden check right before it). Protocol stays with the
/// server, but where a run ended is history: the mark that ends a quiet check is sent without its words. An app
/// that hears nothing of it takes the check's last step for work going on.
pub fn for_client(previous: Option<&Entry>, mut entry: Entry) -> Option<Entry> {
    let legacy = is_legacy_check_ack(previous, &entry);
    if let EntryBody::Assistant {
        content, author, ..
    } = &mut entry.body
        && (legacy || author.as_deref() == Some(CHECK_AUTHOR))
    {
        content.retain(|p| matches!(p, AssistantPart::ToolCall { .. }));
        if content.is_empty() {
            *author = Some(CHECK_AUTHOR.into());
        }
        return Some(entry);
    }
    (!is_protocol_entry(&entry)).then_some(entry)
}

/// Before source markers, only an adjacent server check gave this text its meaning.
pub fn is_legacy_check_ack(previous: Option<&Entry>, entry: &Entry) -> bool {
    matches!(previous.filter(|e| e.seq.checked_add(1) == Some(entry.seq)).map(|e| &e.body), Some(EntryBody::User { content, author })
        if author.as_deref() == Some("harness") && harness_note(content, "[Completion check]"))
        && matches!(&entry.body, EntryBody::Assistant { content, .. } if check_ack_parts(content))
}

pub fn is_legacy_protocol_entry(previous: Option<&Entry>, entry: &Entry) -> bool {
    is_legacy_check_ack(previous, entry)
        && matches!(&entry.body, EntryBody::Assistant { content, .. }
            if !content.iter().any(|p| matches!(p, AssistantPart::ToolCall { .. })))
}

/// Old servers may already have queued the mark as a notification.
pub fn is_protocol_notification(n: &UserNotification) -> bool {
    is_check_ack(&n.title) || is_check_ack(&n.body)
}

/// A real message starts a new answer. Reports and server notes belong to the turn.
pub fn starts_answer_turn(e: &Entry) -> bool {
    matches!(&e.body, EntryBody::User { author, .. }
        if !author.as_deref().is_some_and(|a| a == "harness" || a == "goal" || a.starts_with("subagent:")))
}

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c| RULES.line_break.contains(c))
}

fn fence(line: &str) -> bool {
    line.starts_with("```") || line.starts_with("~~~")
}

fn structured(raw: &str) -> bool {
    lines(raw).any(|line| {
        let t = trim_answer_text(line);
        if t.is_empty() {
            return false;
        }
        let ordered = t.trim_start_matches(|c: char| c.is_ascii_digit());
        let list_space = |s: &str| s.starts_with(space);
        fence(t)
            || line.starts_with('\t')
            || line.starts_with("    ")
            || t.starts_with('•')
            || t.strip_prefix(['-', '+', '*']).is_some_and(list_space)
            || (ordered.len() < t.len() && ordered.strip_prefix(['.', ')']).is_some_and(list_space))
            || (t.contains('|')
                && (((t.starts_with('|') || t.ends_with('|'))
                    && t.bytes().filter(|&c| c == b'|').take(2).count() == 2)
                    || t.chars().all(|c| matches!(c, '|' | '-' | ':') || space(c))))
    })
}

fn work_lead_in(text: &str) -> bool {
    let text = text.strip_suffix(['.', '!', '?']).unwrap_or(text);
    if text.chars().take(RULES.max_lead_in + 1).count() > RULES.max_lead_in
        || text
            .chars()
            .any(|c| RULES.line_break.contains(c) || matches!(c, '.' | '!' | '?' | '`' | ':' | ';'))
    {
        return false;
    }
    let lower = text.to_ascii_lowercase().replace('’', "'");
    let lower = lower.strip_prefix("now ").unwrap_or(&lower);
    RULES.lead_ins.iter().any(|phrase| lower == phrase)
        || lower
            .strip_prefix(&RULES.numbered_lead)
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        || RULES.plan_heads.iter().any(|head| {
            lower
                .strip_prefix(head)
                .map(|rest| rest.split_once(' ').unwrap_or((rest, "")))
                .is_some_and(|(verb, rest)| {
                    RULES.plan_actions.iter().any(|v| v == verb)
                        && rest.split_once(',').is_none_or(|(_, purpose)| {
                            purpose.starts_with(" so ") && !purpose.contains(',')
                        })
                        && !rest
                            .split(' ')
                            .any(|word| RULES.result_words.iter().any(|w| w == word))
                })
        })
}

type AnswerPart<'a> = (u64, usize, &'a str);

struct Words<'a> {
    part: AnswerPart<'a>,
    raw: &'a str,
    ending: bool,
    lead: bool,
    bookkeeping: bool,
    repeat: bool,
}

fn select_words<'a>(entries: impl IntoIterator<Item = &'a Entry>, report: bool) -> Vec<Words<'a>> {
    let mut words: Vec<Words<'a>> = Vec::new();
    let mut after_work = 0;
    let mut previous = 0..0;
    let mut prior = None;
    let mut barrier = 0;
    let mut checked = false;
    for e in entries {
        let legacy_ack = is_legacy_check_ack(prior, e);
        prior = Some(e);
        if starts_answer_turn(e) {
            words.clear();
            barrier = 0;
            after_work = 0;
            previous = 0..0;
            checked = false;
        }
        match &e.body {
            EntryBody::User {
                author: Some(a), ..
            } if a.starts_with("subagent:") => {
                after_work = words.len();
                barrier = after_work;
                checked = false;
            }
            // Only a public, server-authored verification note counts, not text quoted by a model.
            EntryBody::User {
                content,
                author: Some(a),
            } if a == "harness" => {
                if !is_protocol_entry(e) {
                    checked = harness_note(content, "[Check]");
                }
            }
            EntryBody::Assistant {
                content,
                stop,
                error,
                ..
            } if !is_protocol_entry(e) && !legacy_ack => {
                let start = words.len();
                let last_call = content
                    .iter()
                    .rposition(|p| matches!(p, AssistantPart::ToolCall { .. }));
                let ending = *stop == StopReason::Stop && error.is_none() && last_call.is_none();
                let last_real = content.iter().rposition(|p| matches!(p, AssistantPart::ToolCall { name, .. } if !crate::presentation::is_answer_bookkeeping(name)));
                for (i, part) in content.iter().enumerate() {
                    if last_real == Some(i) {
                        after_work = words.len();
                    }
                    if let AssistantPart::Text { text } = part {
                        let trimmed = trim_answer_text(text);
                        if !trimmed.is_empty() {
                            let finished = last_real.is_none_or(|j| j < i);
                            let lead = work_lead_in(trimmed);
                            words.push(Words {
                                part: (e.seq, i, trimmed),
                                raw: text,
                                ending,
                                lead,
                                bookkeeping: lead && finished && last_call.is_some_and(|j| j > i),
                                repeat: false,
                            });
                        }
                    }
                }
                let end = words.len();
                if checked
                    && last_real.is_none()
                    && start < end
                    && previous.start >= after_work
                    && previous.len() == end - start
                    && words[previous.clone()]
                        .iter()
                        .zip(&words[start..])
                        .all(|(a, b)| a.raw == b.raw)
                {
                    for w in &mut words[start..] {
                        w.repeat = true;
                    }
                } else if start < end {
                    previous = start..end;
                }
                checked = false;
            }
            _ => {}
        }
    }
    // The parent needs the whole turn, not just what fits the chat view.
    if report {
        words.retain(|w| !w.lead);
        return words;
    }
    let mut end_start = after_work;
    if after_work == words.len() {
        // Stopped or no final text: keep the last message with words, not silence.
        let Some(last) = words.iter().rfind(|w| !w.repeat) else {
            return words;
        };
        end_start = words.partition_point(|w| w.part.0 < last.part.0);
    }
    let earlier = |w: &Words<'_>| !w.lead && !w.repeat;
    let later_answer = words.iter().rposition(earlier);
    let mut budget = RULES.brief_tail;
    let mut has_tail = false;
    let visible_tail =
        |i, w: &Words<'_>| !w.repeat && !(w.bookkeeping && later_answer.is_some_and(|j| i < j));
    for (_, w) in words
        .iter()
        .enumerate()
        .skip(end_start)
        .filter(|(i, w)| visible_tail(*i, w))
    {
        let len = w.part.2.chars().take(budget + 1).count() + usize::from(has_tail);
        if len > budget || structured(w.raw) {
            has_tail = false;
            break;
        }
        budget -= len;
        has_tail = true;
    }
    let mut start = end_start;
    if after_work != words.len() && has_tail {
        let mut messages = 0;
        for (i, w) in words[barrier..end_start].iter().enumerate().rev() {
            if earlier(w) && (start == end_start || words[start].part.0 != w.part.0) {
                if messages == 2 {
                    break;
                }
                messages += 1;
            }
            if earlier(w) {
                start = barrier + i;
            }
        }
    }
    words
        .into_iter()
        .enumerate()
        .filter_map(|(i, w)| {
            let kept = if i >= end_start {
                visible_tail(i, &w)
            } else {
                // Deliberate endings survive later work, even across a helper report.
                (w.ending || i >= start) && earlier(&w)
            };
            kept.then_some(w)
        })
        .collect()
}

/// The latest turn's visible answer, in order, as (entry sequence, part index, text).
pub fn turn_answer_parts<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> Vec<AnswerPart<'a>> {
    select_words(entries, false)
        .into_iter()
        .map(|w| w.part)
        .collect()
}

/// The one line a preview or a finished notification shows: the newest message the
/// turn keeps, minus lead-ins. Never an older statement, even when the newest is only
/// "Done.": an older line may no longer be true ("It is running." when all of it has
/// ended), and the chat itself shows the whole answer. A turn without an answer has
/// no line.
pub fn turn_answer_line<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> Option<&'a str> {
    turn_answer_line_matching(entries, |_| true)
}

/// Choose a line from the same message as the preview, with an extra filter.
pub fn turn_answer_line_matching<'a>(
    entries: impl IntoIterator<Item = &'a Entry>,
    keep: impl Fn(&str) -> bool,
) -> Option<&'a str> {
    let words = select_words(entries, false);
    let line = |text: &'a str| {
        lines(text)
            .map(trim_answer_text)
            .find(|line| !line.is_empty() && !fence(line) && !work_lead_in(line) && keep(line))
    };
    let last = words.last()?.part.0;
    let start = words.partition_point(|w| w.part.0 < last);
    words[start..].iter().find_map(|w| line(w.part.2))
}

pub fn turn_answer<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> Option<String> {
    join_answer(select_words(entries, false))
}

/// The newest kept message on its own, for a requested output format.
pub fn turn_latest_answer<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> Option<String> {
    let mut words = select_words(entries, false);
    let last = words.last()?.part.0;
    words.retain(|w| w.part.0 == last);
    join_answer(words)
}

/// A model-facing report, not the abbreviated display of a finished turn.
pub fn turn_report<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> Option<String> {
    join_answer(select_words(entries, true))
}

fn join_answer(words: Vec<Words<'_>>) -> Option<String> {
    (!words.is_empty()).then(|| {
        words
            .iter()
            .map(|w| w.part.2)
            .collect::<Vec<_>>()
            .join("\n\n")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_turn_answers() {
        #[derive(serde::Deserialize)]
        struct Example {
            name: String,
            entries: Vec<Entry>,
            answer: Vec<String>,
            parts: Vec<(u64, usize)>,
            protocol: Option<Vec<u64>>,
            report: Option<Vec<String>>,
            #[serde(default, deserialize_with = "expected_line")]
            first: Option<Option<String>>,
        }
        fn expected_line<'de, D: serde::Deserializer<'de>>(
            d: D,
        ) -> Result<Option<Option<String>>, D::Error> {
            serde::Deserialize::deserialize(d).map(Some)
        }
        let examples: Vec<Example> = serde_json::from_str(include_str!(
            "../../../apps/tessera/ui/tests/fixtures/turn-answers.json"
        ))
        .unwrap();
        for example in examples {
            let parts = turn_answer_parts(&example.entries);
            assert_eq!(
                parts.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(),
                example.parts,
                "{} part identities",
                example.name
            );
            if let Some(protocol) = example.protocol {
                assert_eq!(
                    example
                        .entries
                        .iter()
                        .enumerate()
                        .filter(|(i, e)| is_protocol_entry(e)
                            || is_legacy_protocol_entry(
                                i.checked_sub(1).map(|j| &example.entries[j]),
                                e
                            ))
                        .map(|(_, e)| e.seq)
                        .collect::<Vec<_>>(),
                    protocol,
                    "{} protocol",
                    example.name
                );
            }
            if let Some(report) = example.report {
                assert_eq!(
                    turn_report(&example.entries),
                    (!report.is_empty()).then(|| report.join("\n\n")),
                    "{} report",
                    example.name
                );
            }
            if let Some(first) = example.first {
                assert_eq!(
                    turn_answer_line(&example.entries),
                    first.as_deref(),
                    "{} first line",
                    example.name
                );
            }
            assert_eq!(
                parts.iter().map(|p| p.2).collect::<Vec<_>>(),
                example.answer,
                "{}",
                example.name
            );
        }
    }
}
