//! One-shot wakes, kept independently of the in-memory shell output registry,
//! and the look at an answer that says the chat goes on by itself.
use std::sync::LazyLock;

use regex::Regex;

use super::*;
use crate::tools::bash::{JobCondition, JobWake};

/// "I'll look again in an hour", "Once it's done I'll start stage 2",
/// "Waiting for the training to finish": who, and when.
struct Promise {
    /// Its agent will do something …
    will: Regex,
    /// … later, or once something has happened.
    later: Regex,
    /// It says so in one.
    waits: Regex,
    /// It is the person's turn, or it says how it does things.
    not: Regex,
    /// Somebody else's words: the draft of a letter.
    quoted: Regex,
}

static PROMISE: LazyLock<Promise> = LazyLock::new(|| {
    let re = |s: &str| Regex::new(s).expect("a pattern");
    Promise {
        will: re(r"\bi(?:'ll| will|'m going to| am going to|'m gonna)\b|^will\b"),
        later: re(concat!(
            r"\b(?:check|look|come|report|circle|get|be)(?: \w+){0,2} (?:back|again)\b",
            r"|\bkeep (?:you (?:posted|updated)|watching|monitoring|checking|an eye)\b",
            r"|\b(?:when|once|as soon as) (?:it|its|the|they|all|both|this|that|these|those|everything|done|finished|complete|completed|ready)\b",
            r"|\bafter (?:it|they|that|the \w+) (?:is|are|has|have|ends?|finish\w*|complet\w*|stops?)\b",
            r"|\b(?:in|every) (?:about |around |roughly |another |~ ?)?(?:\d+(?:[.,]\d+)?|an?|half an?|a few|a couple of|two|three|four|five|ten|fifteen|twenty|thirty)(?: ?[-–] ?\d+)? ?(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|days?|while|bit)\b",
            r"|\bat (?:about |around |roughly |~ ?)?\d{1,2}(?:[:.]\d\d\b| ?[ap]\.?m\b)",
            r"|\b(?:tonight|tomorrow|overnight)\b",
        )),
        waits: re(concat!(
            r"(?:^|\bi'm |\bi am )(?:still |now )?(?:waiting for|(?:check|look)ing (?:\w+ )?(?:back|again))\b",
            r"|\bi(?:'m| am) (?:still |now )?(?:monitoring|watching|keeping an eye)\b",
        )),
        not: re(concat!(
            r"\bif\b|\b(?:when|once|after|until|unless|before|as soon as) you\b|\bwaiting for you",
            r"|\b(?:tell|let|send|give|show|ping|ask) me\b|\bsay (?:so|the word|yes|ok|go)\b",
            r"|\byour (?:ok|okay|go|answer|reply|approval|confirmation|decision|word|turn)\b|\bapprov",
            r"|\bfrom now on\b|\bin (?:the )?future\b|\b(?:next|every|each) time\b|\bwhenever\b|\balways\b|\bnever\b",
            r"|\bi(?:'ll| will) (?:now |then |also )?(?:remember|use|avoid|prefer|stick|leave|skip|treat|mention|make sure|be (?:careful|here|sure))\b",
        )),
        quoted: re(r#"["“][^"”\n]*["”]"#),
    }
});

/// The answer says that its agent goes on by itself later, and waits for nobody.
pub(super) fn promises_to_go_on(answer: &str) -> bool {
    if answer.trim_end().ends_with('?') {
        return false;
    }
    let mut code = false;
    let words = answer.lines().filter(|line| {
        let line = line.trim_start();
        let fence = line.starts_with("```") || line.starts_with("~~~");
        code ^= fence;
        // (Nor what somebody else says: a quote, a table.)
        !fence && !code && !line.starts_with(['>', '|'])
    });
    let words = words.collect::<Vec<_>>().join("\n").to_lowercase();
    let words = words
        .replace(['’', '‘'], "'")
        .replace(['*', '_', '`', '#'], "");
    let p = &*PROMISE;
    let words = p.quoted.replace_all(&words, "");
    let mut says = Vec::new();
    for line in words.lines() {
        let mut from = 0;
        for (at, c) in line.char_indices() {
            let next = at + c.len_utf8();
            let over = line[next..].chars().next().is_none_or(char::is_whitespace);
            if over && matches!(c, '.' | '!' | '?' | ';' | '…') {
                says.push(&line[from..next]);
                from = next;
            }
        }
        says.push(&line[from..]);
    }
    let marks = |c: char| c.is_whitespace() || "-•.!;:…".contains(c);
    let says = says.into_iter().map(|s| s.trim_matches(marks));
    let says: Vec<&str> = says.filter(|s| !s.is_empty()).collect();
    // Where an answer says it: how it stands comes first or last.
    let ends = says.len().saturating_sub(4);
    says.iter().enumerate().any(|(i, s)| {
        (i < 4 || i >= ends)
            && !s.ends_with('?')
            && !p.not.is_match(s)
            && (p.waits.is_match(s) || p.will.is_match(s) && p.later.is_match(s))
    })
}

impl Inner {
    /// Whether this chat may go on by itself: one of its person's own, with an
    /// assistant or with a bot, that isn't answering somebody else. Only a
    /// server is there later to wake it.
    pub(super) fn may_wake(&self, st: &RtState) -> bool {
        let info = &st.info;
        self.serves
            && info.kind == SessionKind::Chat
            && st.depth == 0
            && !(info.private || info.internal || info.archived)
            && info.working_for.is_none()
            && self.effective_permission(st) != PermissionMode::ReadOnly
    }

    /// The turn is about to end and leaves a command running, let go of work
    /// that `runs_on` by itself, or its answer says that the agent goes on by
    /// itself. Nothing is set for that: the chat would rest until its person
    /// writes, and look as if it had stopped.
    pub(super) fn come_back_note(
        &self,
        rt: &Rt,
        since: u64,
        runs_on: Option<&super::loops::RunsOn>,
    ) -> Option<String> {
        if !self.config.read().agent.completion_check {
            return None;
        }
        let (id, actor) = {
            let st = rt.st.lock();
            let more = !(st.steer.is_empty() && st.followups.is_empty() && st.send_now.is_empty());
            if more || st.internal.wake.is_some() || !self.may_wake(&st) {
                return None;
            }
            (st.info.id.clone(), self.speaker_id(&st))
        };
        if self.has_delegated_work(&id) {
            return None;
        }
        let says = self.says_it_goes_on(&id, since);
        let followed = crate::tools::bash::running_background_jobs(&id) > 0;
        let runs_on = runs_on.filter(|_| !followed);
        if !says && !followed && runs_on.is_none() {
            return None;
        }
        if !(self.callable_tools(&rt.st.lock()).iter()).any(|t| t.name == "job") {
            return None;
        }
        let left = crate::tools::bash::left_running(&id, actor.as_deref());
        // (As it is to be sent: Claude Code's model may never have seen what `job` takes.)
        let what = r#""for":"what the user waits for, in a few words"}"#;
        let at = r#""when":"after","timeout":SECONDS"#;
        let (why, how) = if !left.is_empty() {
            let named = left.iter().map(|job| match one_line(&job.about, 80) {
                about if about.is_empty() => format!("`{}`", job.id),
                about => format!("`{}` ({about})", job.id),
            });
            let named = named.collect::<Vec<_>>().join(", ");
            let (runs, ends, of) = match &left[..] {
                [one] => ("runs", "it ends", format!("\"{}\"", one.id)),
                _ => ("run", "they end", "ONE OF THEM".into()),
            };
            (
                format!("{named} still {runs}, and nothing brings you back when {ends}."),
                format!(r#"`job` {{"action":"wake","when":"exit","id":{of},{what} (or {at})"#),
            )
        } else if let Some(work) = runs_on {
            let by = |what: &str| work.command.contains(what);
            let runs = match () {
                () if by("systemd-run") => "systemctl --user -q is-active UNIT",
                () if by("tmux") => "tmux has-session -t NAME 2>/dev/null",
                () => "kill -0 PID 2>/dev/null",
            };
            let command = format!("while {runs}; do sleep 5; done; tail -n 20 LOG");
            let follow = match work.machine {
                true => {
                    format!(r#"`machines` {{"action":"run","timeout":5,"command":"{command}"}}"#)
                }
                false => format!(r#"`bash` {{"background":true,"command":"{command}"}}"#),
            };
            (
                format!(
                    "`{}` started work that runs on by itself, and nothing brings you back when it ends.",
                    work.command.replace('`', "'")
                ),
                format!(
                    r#"a command that ends when the work does, such as {follow}, and then `job` {{"action":"wake","when":"exit",{what} (or {at})"#
                ),
            )
        } else if says {
            (
                "You said that you go on by yourself, but nothing brings you back: after this turn the chat rests until the user writes.".into(),
                format!(r#"`job` {{"action":"wake",{at},{what}"#),
            )
        } else {
            return None;
        };
        let mut st = rt.st.lock();
        // (Not about the ledger: that one is asked about on its own.)
        st.internal.completion_pending = Some(String::new());
        drop(st);
        self.save(rt);
        Some(format!(
            "[Completion check] {why} If you go on from there, set it now: {how}. When it is set, or if there is nothing to go \
             on with (a server that just keeps running), reply with only {} — your answer above stands. If you can't go on by \
             yourself, tell the user in one sentence.",
            crate::tools::meta::CHECK_ACK
        ))
    }

    /// Its last answer says so, and no schedule or reminder of this turn does it.
    fn says_it_goes_on(&self, id: &str, since: u64) -> bool {
        let last = self.store.last_assistant_seq(id).unwrap_or(0);
        let answer = self.store.entries(id, last.saturating_sub(1));
        let answer = answer.unwrap_or_default().into_iter().next();
        let Some(EntryBody::Assistant { content, .. }) = answer.map(|e| e.body) else {
            return false;
        };
        let text = content.iter().filter_map(|p| match p {
            AssistantPart::Text { text } => Some(text.as_str()),
            _ => None,
        });
        if !promises_to_go_on(&text.collect::<Vec<_>>().join("\n")) {
            return false;
        }
        let turn = self.store.entries(id, since).unwrap_or_default();
        !turn.iter().any(|e| match &e.body {
            EntryBody::Assistant { content, .. } => content.iter().any(|p| match p {
                AssistantPart::ToolCall {
                    name, arguments, ..
                } => match name.strip_prefix("mcp__tessera__").unwrap_or(name) {
                    "schedule" => arguments["action"] != "list",
                    "notify" => !arguments["at"].is_null(),
                    "CronCreate" | "ScheduleWakeup" => true,
                    _ => false,
                },
                _ => false,
            }),
            _ => false,
        })
    }

    pub(super) fn arm_job_wake(
        &self,
        id: &str,
        wake: JobWake,
        cancel: &CancellationToken,
    ) -> Result<(), String> {
        if !self.serves {
            return Err(
                "Not here: only a chat on Tessera's server goes on by itself. Use `wait`.".into(),
            );
        }
        let _gate = self.wake_gate.lock();
        let rt = self.rt(id).map_err(|e| e.message)?;
        let (marks, cwd) = {
            let st = rt.st.lock();
            if !self.may_wake(&st) || self.speaker_id(&st) != wake.actor {
                return Err(
                    "Not in this chat: only the user's own active chats can wake up.".into(),
                );
            }
            (st.turn_stops.clone(), PathBuf::from(&st.info.cwd))
        };
        if cancel.is_cancelled() || !self.running_here_since(&marks) {
            return Err("The chat stopped; no wake was saved.".into());
        }
        if let JobCondition::File { path } = &wake.condition
            && !self.wake_file_allowed(&cwd, path)
        {
            return Err(
                "Choose a path inside the chat folder, outside protected locations.".into(),
            );
        }
        self.store
            .put_job_wake(id, &wake, &marks)
            .map_err(|e| e.to_string())?;
        let what = wake.what.as_deref().and_then(chat_now::fit);
        let what = what.map(|what| format!("Waiting for {what}"));
        self.wake_set(
            id,
            Some(match wake.condition {
                JobCondition::After { at } => (what.unwrap_or_else(|| "Waiting".into()), Some(at)),
                JobCondition::File { .. } => {
                    (what.unwrap_or_else(|| "Waiting for a file".into()), None)
                }
                _ => (what.unwrap_or_else(|| chat_now::FOR_A_COMMAND.into()), None),
            }),
        );
        self.sched.notify_one();
        Ok(())
    }

    pub(super) fn stop_job_wakes(&self, id: &str) {
        let _gate = self.wake_gate.lock();
        if let Err(e) = self.store.remove_job_wake(id) {
            tracing::warn!("could not cancel job wake: {e}");
        }
        self.wake_set(id, None);
    }

    fn wake_file_allowed(&self, cwd: &Path, path: &Path) -> bool {
        // Recheck the existing ancestor too when the watched path is absent.
        let base = crate::tools::canonical(cwd);
        !self.protected_paths().covers(&base)
            && !self.other_chats_upload("", &base)
            && path != base
            && path.starts_with(&base)
            && !path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            && path.ancestors().take_while(|p| *p != base).all(|p| {
                let actual = crate::tools::canonical(p);
                actual.starts_with(&base)
                    && !self.protected_paths().covers(&actual)
                    && !self.other_chats_upload("", &actual)
                    && !crate::tools::credential_file(&actual)
            })
    }

    pub(super) fn deliver_job_wakes(self: &Arc<Self>) -> bool {
        let Ok(rows) = self.store.job_wakes() else {
            return false;
        };
        for (id, wake, marks) in &rows {
            let _gate = self.wake_gate.lock();
            if !self
                .store
                .job_wake_is_current(id, &wake.id)
                .unwrap_or(false)
            {
                continue;
            }
            let Ok(rt) = self.rt(id) else {
                continue;
            };
            let (info, read_only, actor) = {
                let st = rt.st.lock();
                (
                    st.info.clone(),
                    self.effective_permission(&st) == PermissionMode::ReadOnly,
                    self.speaker_id(&st),
                )
            };
            // (What another bot asked of it comes first.)
            if info.working_for.is_some() {
                continue;
            }
            let stale = !self.running_here_since(marks)
                || info.kind != SessionKind::Chat
                || actor != wake.actor
                || info.archived
                || read_only;
            let result = if stale {
                None
            } else {
                match &wake.condition {
                    JobCondition::File { path } if !self.wake_file_allowed(Path::new(&info.cwd), path) =>
                        Some("File watch cancelled: its path no longer stays inside this chat's folder.".into()),
                    _ => crate::tools::bash::wake_result(id, wake, now_ms()),
                }
            };
            if !stale && result.is_none() {
                continue;
            }
            // Claim before delivery: a crash here may lose a wake, but will not
            // start a second turn on a result already acted on.
            if self.store.remove_job_wake(id).is_err() {
                continue;
            }
            self.wake_set(id, None);
            let Some(result) = result else {
                // (What it had waited with is no part of what comes next.)
                rt.st.lock().work_span = None;
                continue;
            };
            let text = format!(
                "[Background wake] {}",
                crate::tools::redact(&result, &self.redaction_secrets())
            );
            let report = Waiting {
                client_id: None,
                burst_count: None,
                report: None,
                voice: false,
                id: new_id(),
                content: vec![ContentPart::text(text)],
                author: Some("job-wake".into()),
                stops: marks.clone(),
            };
            if matches!(self.append_or_steer(&rt, report), Ok(Some(_)))
                && self.running_here_since(marks)
            {
                self.clone().resume_at(rt, Some(marks.clone()));
            }
        }
        !rows.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_that_says_its_agent_goes_on_by_itself() {
        for t in [
            "I'll look again in an hour.",
            "The training is running (about 3 hours). I’ll check back at 14:30.",
            "Stage 1 runs in the background.\n\nOnce it's done I'll start stage 2.",
            "I will report back when the build finishes.",
            "I'm going to pick this up as soon as the download is complete.",
            "**Running.** I'll let you know when it's done.",
            "Will check again in ~30 min.",
            "Waiting for the training to finish before I start the next stage.",
            "I'm monitoring the run and will tell you what comes out.",
            "I'll keep you posted.",
            "It's uploading.\n- I'll have a look at the log in 20–30 minutes\n- nothing else is open",
            "I'll send you the numbers tomorrow at 9 am.",
            "It takes a while: I'll resume after it finishes.",
        ] {
            assert!(promises_to_go_on(t), "{t}");
        }
        for t in [
            "",
            "Done. All 12 tests pass.",
            "Tell me when it's done and I'll start stage 2.",
            "Let me know when the training has finished, then I'll go on.",
            "I'll go on once you have looked at the pictures.",
            "I'll publish it as soon as I have your OK.",
            "Shall I look again in an hour?",
            "I'll be here if you need more help.",
            "If it fails again, I'll look at the driver.",
            "From now on I'll run the tests when a change is done.",
            "I'll use the metric system when the numbers are lengths.",
            "The server will check again in an hour.",
            "The job checks the page every 5 minutes and writes to you when the price drops.",
            "I'll leave the formatting as it is.",
            "Here is the letter:\n> Thanks! I'll get back to you tomorrow.",
            "Here is the letter: “Thanks! I'll get back to you tomorrow.”",
            "```\nI'll be back in 5 minutes\n```",
            "I'm waiting for your answer.",
            "I ran it again in 20 minutes; it was fine.",
        ] {
            assert!(!promises_to_go_on(t), "{t}");
        }
        // In the middle of a long report it is a detail of it.
        let line = "The first part is fine. ";
        let long = format!(
            "{}I'll look again in an hour. {}",
            line.repeat(9),
            line.repeat(9)
        );
        assert!(!promises_to_go_on(&long));
        assert!(promises_to_go_on(&format!(
            "{long}I'll look again in an hour."
        )));
    }
}
