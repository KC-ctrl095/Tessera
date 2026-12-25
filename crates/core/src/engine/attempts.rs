//! One persisted terminal cause and boundary for every helper/bot attempt.
use super::{Inner, Outcome, Rt};
use crate::store::{Attempt, AttemptOutcome};
use tessera_proto::{AssistantPart, Entry, EntryBody, StopReason};
use tokio_util::sync::CancellationToken;

pub(super) fn notes(outcome: Option<AttemptOutcome>, partial: Option<String>) -> String {
    let line = match outcome {
        Some(AttemptOutcome::Completed) => return partial.unwrap_or_default(),
        Some(AttemptOutcome::Failed) => super::FAILED_REPLY_NOTICE,
        Some(AttemptOutcome::Stopped) => {
            "This attempt was stopped before it finished; these are its last notes, not a final report."
        }
        Some(AttemptOutcome::TimedOut) => "This attempt timed out before it finished.",
        Some(AttemptOutcome::Interrupted) => {
            "This attempt was interrupted by a server restart before it finished."
        }
        Some(AttemptOutcome::Exhausted) => {
            "This attempt exhausted its budget without a final answer."
        }
        None => {
            "This attempt has no confirmed terminal result; these are working notes, not a final report."
        }
    };
    match partial.filter(|s| !s.trim().is_empty()) {
        Some(text) => format!("{line}\n\nPartial notes, not a final reply or report:\n\n{text}"),
        None => line.into(),
    }
}

pub(super) fn last_text(entries: &[Entry]) -> Option<String> {
    tessera_proto::turn_report(entries)
}

/// Whether a reply says anything at all. The report drops lead-ins ("Saving my
/// progress."), but a helper that ended on one has still ended: asking the report
/// marked such a run as out of steps.
pub(super) fn has_words(e: &Entry) -> bool {
    !tessera_proto::is_protocol_entry(e)
        && matches!(&e.body, EntryBody::Assistant { content, .. }
            if content.iter().any(|p| matches!(p, AssistantPart::Text { text }
                if !tessera_proto::trim_answer_text(text).is_empty())))
}

/// `attempts`: all of the helper's, the current one last.
pub(super) fn history(entries: &[Entry], attempts: &[Attempt]) -> String {
    let attempt = attempts.last();
    let boundary = boundary(entries, attempt);
    let current: Vec<_> = entries
        .iter()
        .filter(|e| e.seq > boundary && e.seq <= attempt.and_then(|a| a.to_seq).unwrap_or(u64::MAX))
        .cloned()
        .collect();
    history_with_text(entries, attempts, last_text(&current), None)
}

fn boundary(entries: &[Entry], attempt: Option<&Attempt>) -> u64 {
    attempt.map_or_else(
        || {
            entries
                .iter()
                .rev()
                .find(|e| {
                    matches!(
                        &e.body,
                        EntryBody::Assistant {
                            stop: StopReason::Stop,
                            ..
                        }
                    ) && has_words(e)
                })
                .map_or(0, |e| e.seq)
        },
        |a| a.from_seq,
    )
}

pub(super) fn status(outcome: AttemptOutcome) -> &'static str {
    match outcome {
        AttemptOutcome::Completed => "finished",
        AttemptOutcome::Failed => "failed",
        AttemptOutcome::Stopped => "stopped",
        AttemptOutcome::TimedOut => "timed out",
        AttemptOutcome::Exhausted => "out of steps",
        AttemptOutcome::Interrupted => "interrupted by restart",
    }
}

fn current_text(attempt: Option<&Attempt>, report: Option<String>) -> String {
    let mut text = notes(attempt.and_then(|a| a.outcome), report);
    if let Some(cause) = attempt
        .filter(|a| a.outcome == Some(AttemptOutcome::Failed))
        .and_then(|a| a.safe_cause.as_deref())
    {
        text.replace_range(..super::FAILED_REPLY_NOTICE.len(), cause);
    }
    text
}

/// Bot conversations are reused for unrelated requests. No receipt means
/// no authority to return anything from the conversation.
pub(super) fn bot_reply(entries: &[Entry], attempt: Option<&Attempt>) -> String {
    let answer = attempt.and_then(|a| {
        tessera_proto::turn_report(
            entries
                .iter()
                .filter(|e| e.seq > a.from_seq && a.to_seq.is_some_and(|end| e.seq <= end)),
        )
    });
    current_text(attempt, answer)
}

/// What the helper reported before, newest first, with its last entry. An
/// attempt's report is all it said for the reader, not only its last message;
/// entries of helpers saved before attempts were recorded stand alone.
fn earlier_reports(
    entries: &[Entry],
    attempts: &[Attempt],
    boundary: u64,
) -> Vec<(u64, AttemptOutcome, String)> {
    let ended: Vec<(&Attempt, u64, AttemptOutcome)> = attempts
        .iter()
        .filter_map(|a| Some((a, a.to_seq.filter(|to| *to <= boundary)?, a.outcome?)))
        .collect();
    let mut out: Vec<_> = ended
        .iter()
        .filter_map(|(a, to, outcome)| {
            let said: Vec<Entry> = entries
                .iter()
                .filter(|e| e.seq > a.from_seq && e.seq <= *to)
                .cloned()
                .collect();
            let last = said.iter().rev().find(|e| has_words(e))?.seq;
            Some((last, *outcome, last_text(&said)?))
        })
        .collect();
    out.extend(entries.iter().filter_map(|e| {
        let alone = e.seq <= boundary
            && matches!(
                &e.body,
                EntryBody::Assistant {
                    stop: StopReason::Stop,
                    ..
                }
            )
            && !ended
                .iter()
                .any(|(a, to, _)| e.seq > a.from_seq && e.seq <= *to);
        let text = alone.then(|| last_text(std::slice::from_ref(e)))??;
        Some((e.seq, AttemptOutcome::Completed, text))
    }));
    out.sort_by_key(|(seq, ..)| std::cmp::Reverse(*seq));
    out
}

/// Only automatic deliveries have a history allowance. An explicit pull
/// can retrieve the rest, including an old helper without attempt IDs.
fn history_with_text(
    entries: &[Entry],
    attempts: &[Attempt],
    report: Option<String>,
    delivered: Option<&[String]>,
) -> String {
    let attempt = attempts.last();
    let boundary = boundary(entries, attempt);
    let mut seen = std::collections::HashSet::new();
    if let Some(final_text) = &report {
        seen.insert(final_text.trim().to_owned());
    }
    let mut text = current_text(attempt, report);
    let limit = text.len() + 4096;
    const MORE: &str = "\n\n[More earlier findings available with `agents report`.]";
    for (seq, outcome, report) in earlier_reports(entries, attempts, boundary) {
        if !seen.insert(report.trim().to_owned())
            || delivered.is_some_and(|prior| {
                prior
                    .iter()
                    .any(|body| body.contains(&format!("\n{}\n", report.trim())))
            })
        {
            continue;
        }
        let how = match outcome {
            AttemptOutcome::Completed => String::new(),
            other => format!(", {}, not a final report", status(other)),
        };
        let header = format!("\n\n## Earlier report (historical{how}), assistant entry {seq}\n\n");
        if delivered.is_some() && text.len() + header.len() + report.len() + MORE.len() > limit {
            text.push_str(MORE);
            break;
        }
        text.push_str(&header);
        text.push_str(&report);
    }
    text
}

impl Inner {
    pub(super) fn helper_reply(
        &self,
        parent: Option<&str>,
        id: &str,
        entries: &[Entry],
        attempts: &[Attempt],
        report: Option<String>,
    ) -> String {
        // Use the parent's actual entries, not a high-water mark on the
        // helper. A shortened or rewound delivery need not contain a finding.
        let mut prior = Vec::new();
        if boundary(entries, attempts.last()) > 0
            && let Some(parent) = parent
            && let Ok(history) = self.store.history(parent)
        {
            for e in history.iter() {
                let parts = match &e.body {
                    EntryBody::User {
                        author: Some(a),
                        content,
                    } if a.strip_prefix("subagent:") == Some(id) => content,
                    EntryBody::ToolResult {
                        tool,
                        content,
                        details: Some(d),
                        ..
                    } if (tool == "agents" && d["report_child"] == id)
                        || (tool == "agent"
                            && d["subagents"].as_array().is_some_and(|rows| {
                                rows.iter()
                                    .any(|r| r["session_id"] == id && r["background"] == false)
                            })) =>
                    {
                        content
                    }
                    _ => continue,
                };
                prior.push(format!("\n{}\n", tessera_proto::plain_text(parts).trim()));
            }
        }
        history_with_text(entries, attempts, report, Some(&prior))
    }

    pub(super) fn formatted_attempt(&self, rt: &Rt, report: String) -> String {
        let st = rt.st.lock();
        let attempts = st.internal.attempts.clone();
        let parent = st.info.parent_id.clone();
        let id = st.info.id.clone();
        drop(st);
        let entries = self.store.entries(&id, 0).unwrap_or_default();
        self.helper_reply(parent.as_deref(), &id, &entries, &attempts, Some(report))
    }

    /// The answer the attempt ended on, for a requested output format: the report
    /// carries the whole turn, and a JSON example quoted on the way must not be
    /// taken for the result.
    pub(super) fn latest_attempt_answer(&self, rt: &Rt) -> Option<String> {
        let st = rt.st.lock();
        let boundary = st.internal.attempts.last()?.from_seq;
        let id = st.info.id.clone();
        drop(st);
        tessera_proto::turn_latest_answer(&self.store.entries(&id, boundary).ok()?)
    }
    pub(super) fn begin_attempt(&self, rt: &Rt) -> Option<String> {
        let mut st = rt.st.lock();
        if st.internal.subagent.is_none() && st.bot_depth == 0 {
            return None;
        }
        // Setup may append notices. They do not start another attempt.
        if let Some(a) = st
            .internal
            .attempts
            .last_mut()
            .filter(|a| a.outcome.is_none())
        {
            if a.id.is_empty() {
                a.id = crate::util::new_id();
            }
            return Some(a.id.clone());
        }
        let id = crate::util::new_id();
        let from_seq = st.info.last_seq;
        st.internal.attempts.push(Attempt {
            id: id.clone(),
            safe_cause: None,
            from_seq,
            to_seq: None,
            outcome: None,
        });
        drop(st);
        self.save(rt);
        Some(id)
    }

    pub(super) fn attempt_result(
        &self,
        rt: &Rt,
        attempt_id: Option<&str>,
        outcome: &Outcome,
    ) -> Option<AttemptOutcome> {
        let attempt_id = attempt_id?;
        let (id, attempt) = {
            let st = rt.st.lock();
            (
                st.info.id.clone(),
                st.internal
                    .attempts
                    .iter()
                    .find(|a| a.id == attempt_id)
                    .cloned(),
            )
        };
        let attempt = attempt?;
        let entries = self
            .store
            .entries(&id, attempt.from_seq)
            .unwrap_or_default();
        let completed = entries
            .iter()
            .rev()
            .find(|e| !crate::tools::meta::is_protocol_entry(e))
            .is_some_and(|e| {
                matches!(
                    &e.body,
                    EntryBody::Assistant {
                        stop: StopReason::Stop,
                        ..
                    }
                ) && has_words(e)
            });
        let result = match outcome {
            Outcome::Failed(_) => AttemptOutcome::Failed,
            Outcome::Aborted => AttemptOutcome::Stopped,
            Outcome::Done if completed => AttemptOutcome::Completed,
            Outcome::Done => AttemptOutcome::Exhausted,
        };
        Some(result)
    }

    #[cfg(test)]
    pub(super) fn end_attempt(&self, rt: &Rt, attempt_id: Option<&str>, outcome: &Outcome) {
        if let Some(id) = attempt_id
            && let Some(result) = self.attempt_result(rt, Some(id), outcome)
        {
            self.set_attempt_outcome(rt, id, result, None);
        }
    }

    pub(super) fn set_attempt_outcome(
        &self,
        rt: &Rt,
        id: &str,
        result: AttemptOutcome,
        safe_cause: Option<String>,
    ) -> bool {
        let mut st = rt.st.lock();
        let end = st.info.last_seq;
        let changed = st
            .internal
            .attempts
            .iter_mut()
            .find(|a| a.id == id)
            .is_some_and(|a| a.finish(result, end, safe_cause));
        drop(st);
        if changed {
            self.save(rt);
        }
        changed
    }

    pub(super) fn watch_attempt(
        self: &std::sync::Arc<Self>,
        rt: std::sync::Arc<Rt>,
        cancel: CancellationToken,
        hard: Option<std::time::Instant>,
    ) -> tokio::task::JoinHandle<()> {
        let me = self.clone();
        tokio::spawn(async move {
            let Some(mut hard) = hard else {
                return std::future::pending().await;
            };
            loop {
                tokio::time::sleep_until(hard.into()).await;
                // The clock it slept by: any other could be behind, and this
                // would go round and round until that one is there too.
                let soon = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
                // What waited for a free processor meanwhile was no time of its own.
                match Self::hard_deadline(&rt) {
                    Some(later) if tokio::time::Instant::from(later) > soon => hard = later,
                    _ => break,
                }
            }
            me.timeout_attempt(&rt, &cancel);
        })
    }

    /// A helper that is still at work three minutes after its time was over is stopped.
    pub(super) fn hard_deadline(rt: &Rt) -> Option<std::time::Instant> {
        let st = rt.st.lock();
        let extra = std::time::Duration::from_secs(180) + st.waited();
        st.budget.as_ref()?.soft_deadline?.checked_add(extra)
    }

    /// The watchdog records its own cause before waking the cancelled run.
    pub(super) fn timeout_attempt(&self, rt: &Rt, cancel: &CancellationToken) {
        if cancel.is_cancelled() {
            return;
        }
        let id = rt
            .st
            .lock()
            .internal
            .attempts
            .last()
            .filter(|a| a.outcome.is_none())
            .map(|a| a.id.clone());
        if let Some(id) = id
            && self.set_attempt_outcome(rt, &id, AttemptOutcome::TimedOut, None)
        {
            cancel.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tessera_proto::AssistantPart;

    #[test]
    fn terminal_transition_is_write_once_including_end_and_safe_cause() {
        let mut a = Attempt {
            id: "once".into(),
            safe_cause: None,
            from_seq: 10,
            to_seq: None,
            outcome: None,
        };
        assert!(a.finish(
            AttemptOutcome::Failed,
            12,
            Some("the working folder changed.".into())
        ));
        assert!(!a.finish(AttemptOutcome::Completed, 99, None));
        assert_eq!(a.outcome, Some(AttemptOutcome::Failed));
        assert_eq!(a.to_seq, Some(12));
        assert_eq!(a.safe_cause.as_deref(), Some("the working folder changed."));
        assert_eq!(status(AttemptOutcome::Exhausted), "out of steps");
    }

    #[test]
    fn legacy_unfinished_notes_are_unconfirmed_after_last_success() {
        let said = |seq, text: &str, stop| Entry {
            client_id: None,
            seq,
            ts: 0,
            body: EntryBody::Assistant {
                content: vec![AssistantPart::Text { text: text.into() }],
                model: tessera_proto::ModelRef {
                    provider: "p".into(),
                    model: "m".into(),
                },
                stop,
                usage: Default::default(),
                author: None,
                error: None,
            },
        };
        let entries = [
            said(1, "Older success.", StopReason::Stop),
            said(2, "Latest unfinished notes.", StopReason::Error),
        ];
        let text = history(&entries, &[]);
        assert!(text.starts_with("This attempt has no confirmed terminal result"));
        assert!(
            text.split("## Earlier")
                .next()
                .unwrap()
                .contains("Latest unfinished notes.")
        );
        assert!(
            !text
                .split("## Earlier")
                .next()
                .unwrap()
                .contains("Older success.")
        );
        assert!(text.contains("Earlier report (historical)"));
    }

    #[test]
    fn a_lead_in_ending_has_words_and_a_quoted_example_is_not_the_result() {
        let said = |seq, content: Vec<AssistantPart>| Entry {
            client_id: None,
            seq,
            ts: 0,
            body: EntryBody::Assistant {
                content,
                model: tessera_proto::ModelRef {
                    provider: "p".into(),
                    model: "m".into(),
                },
                stop: StopReason::Stop,
                usage: Default::default(),
                author: None,
                error: None,
            },
        };
        let text = |t: &str| AssistantPart::Text { text: t.into() };
        // A helper that ends on a lead-in has ended: the report drops the line,
        // the run is still complete.
        let ending = said(3, vec![text("Saving my progress.")]);
        assert!(last_text(std::slice::from_ref(&ending)).is_none());
        assert!(has_words(&ending));
        // A JSON example quoted before the last tool call is in the report for the
        // parent, never in the answer a requested output format is checked against.
        let entries = [
            said(
                1,
                vec![
                    text("A valid value would look like {\"ok\": true}."),
                    AssistantPart::ToolCall {
                        id: "c1".into(),
                        name: "read".into(),
                        arguments: serde_json::json!({"path": "notes.txt"}),
                    },
                ],
            ),
            said(
                2,
                vec![text(
                    "I could not verify it:\n- the file is missing\n- the folder is empty",
                )],
            ),
        ];
        let report = last_text(&entries).unwrap();
        assert!(report.contains("{\"ok\": true}"), "{report}");
        let answer = tessera_proto::turn_latest_answer(&entries).unwrap();
        assert!(!answer.contains("{\"ok\": true}"), "{answer}");
        let fmt = serde_json::json!({"type": "object", "required": ["ok"]});
        assert!(crate::agents::check_output(&fmt, &answer).is_err());
        assert!(crate::agents::check_output(&fmt, &report).is_ok());
    }

    #[test]
    fn structured_output_does_not_use_an_older_kept_answer() {
        let entries = [r#"{"ok":true}"#, "The requested field was not available."]
            .into_iter()
            .enumerate()
            .map(|(i, text)| Entry {
                seq: i as u64,
                ts: 0,
                client_id: None,
                body: EntryBody::Assistant {
                    content: vec![AssistantPart::Text { text: text.into() }],
                    model: tessera_proto::ModelRef {
                        provider: "p".into(),
                        model: "m".into(),
                    },
                    stop: StopReason::Stop,
                    usage: Default::default(),
                    author: None,
                    error: None,
                },
            })
            .collect::<Vec<_>>();
        let fmt = serde_json::json!({"type": "object", "required": ["ok"]});
        let visible = tessera_proto::turn_answer(&entries).unwrap();
        assert!(crate::agents::check_output(&fmt, &visible).is_ok());
        let latest = tessera_proto::turn_latest_answer(&entries).unwrap();
        assert!(crate::agents::check_output(&fmt, &latest).is_err());
        assert_eq!(latest, "The requested field was not available.");
    }

    #[test]
    fn terminal_boundaries_and_causes_survive_persistence_and_share_one_label() {
        for outcome in [
            AttemptOutcome::Completed,
            AttemptOutcome::Failed,
            AttemptOutcome::Stopped,
            AttemptOutcome::TimedOut,
            AttemptOutcome::Exhausted,
            AttemptOutcome::Interrupted,
        ] {
            let a = Attempt {
                id: "roundtrip".into(),
                safe_cause: None,
                from_seq: 42,
                to_seq: Some(45),
                outcome: Some(outcome),
            };
            let saved = serde_json::to_string(&a).unwrap();
            let restored: Attempt = serde_json::from_str(&saved).unwrap();
            assert_eq!(restored.from_seq, 42);
            assert_eq!(restored.outcome, Some(outcome));
            let text = notes(restored.outcome, Some("partial".into()));
            assert_eq!(text == "partial", outcome == AttemptOutcome::Completed);
            if outcome != AttemptOutcome::Completed {
                assert!(text.contains("Partial notes, not a final reply or report:"));
            }
        }
    }
}
