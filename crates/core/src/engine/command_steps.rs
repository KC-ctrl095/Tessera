//! Commands that go on in the background. One outlives the turn that started
//! it (its time was up, the person wrote, the agent wanted it so), and then
//! its step in the chat goes on as well: the chat says that it runs
//! (`SessionInfo::commands`), what it prints comes as of any call, and at its
//! end the step says how it ended. That is kept in the `details` of its
//! result, never in what the agent read of it: that stays as it was.
use super::*;
use crate::store::{NewNotification, Replace};
use crate::tools::bash::{self, BackgroundJob, CommandEnd};

/// How much of what each printed goes to a client that opens the chat.
const SHOWN_OUTPUT: usize = 48 * 1024;
/// By whom a command was ended that ended with the server.
const RESTART: &str = "restart";

/// A command Claude Code runs itself in the background.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct ClaudeCommand {
    pub call: String,
    pub command: String,
    pub about: String,
    pub since: u64,
}

impl ClaudeCommand {
    /// It has ended, as Claude Code says.
    pub fn ended(&self, over: crate::claude_code::CommandOver) -> CommandEnd {
        CommandEnd {
            ms: Some(over.ms.unwrap_or(now_ms().saturating_sub(self.since))),
            exit: over.exit,
            failed: over.failed,
            stopped: over.stopped,
            output: over.output,
            call: self.call.clone(),
            about: self.about.clone(),
            ..Default::default()
        }
    }

    /// It ended with the process it ran in.
    pub fn cut_off(&self, by: Option<&'static str>) -> CommandEnd {
        let stopped = crate::claude_code::CommandOver {
            stopped: true,
            ..Default::default()
        };
        CommandEnd {
            by,
            ..self.ended(stopped)
        }
    }
}

/// "48s", "1m 30s", "2h 5m", as the apps write it (`fmtDuration` in lib/util.ts).
fn time(ms: u64) -> String {
    match (ms + 500) / 1000 {
        s @ 0..60 => format!("{s}s"),
        s @ 60..3600 => format!("{}m {}s", s / 60, s % 60),
        s => format!("{}h {}m", s / 3600, s / 60 % 60),
    }
}

/// How it went, for the chat's line and the notification center: "Build the
/// planner finished, 1m 30s". None: somebody ended it, so it is no news.
fn how_it_went(what: &str, end: &CommandEnd) -> Option<String> {
    let what = if what.is_empty() { "A command" } else { what };
    let what = what.trim_end_matches(['.', '!', '?', '…']);
    match (end.failed, end.exit) {
        _ if end.by == Some(RESTART) => Some(format!("{what} was cut off by a restart")),
        _ if end.stopped => None,
        (true, Some(code)) => Some(format!("{what} failed, exit {code}")),
        (true, None) => Some(format!("{what} failed")),
        (false, _) => Some(match end.ms {
            Some(ms) => format!("{what} finished, {}", time(ms)),
            None => format!("{what} finished"),
        }),
    }
}

/// The result of `call` as it is once its command has ended. None: it is not
/// one that goes on, or its end is kept already.
fn with_end(mut entry: Entry, end: &CommandEnd) -> Option<Entry> {
    let EntryBody::ToolResult {
        details: Some(details),
        ..
    } = &mut entry.body
    else {
        return None;
    };
    if details["background"] != true {
        return None;
    }
    let kept = details.as_object_mut()?;
    // (Apps from before this read the exit code and the time of any result.)
    kept.insert("background".into(), json!(false));
    kept.insert("went_on".into(), json!(true));
    kept.insert("exit_code".into(), json!(end.exit));
    kept.insert("stopped".into(), json!(end.stopped));
    kept.insert("failed".into(), json!(end.failed));
    if let Some(ms) = end.ms {
        kept.insert("duration_ms".into(), json!(ms));
    } else {
        kept.remove("duration_ms");
    }
    if let Some(by) = end.by {
        kept.insert("by".into(), json!(by));
    }
    if !end.why.is_empty() {
        kept.insert("why".into(), json!(end.why));
    }
    if let Some(output) = &end.output {
        kept.insert("output".into(), json!(output));
    }
    Some(entry)
}

/// The step goes on without its call.
pub(super) fn goes_on(entry: &Entry) -> bool {
    matches!(&entry.body, EntryBody::ToolResult { details: Some(d), .. } if d["background"] == true)
}

impl Inner {
    /// What a command does, as its step says it. Empty: the agent didn't say.
    fn step_name(&self, about: &str) -> String {
        crate::tools::redact(&chat_now::own_words(about), &self.redaction_secrets())
    }

    /// The chat's commands in the background, the oldest first.
    fn commands_now(&self, st: &RtState) -> Vec<BackgroundCommand> {
        let own = bash::background_commands(&st.info.id).into_iter();
        let own = own.map(|job: BackgroundJob| BackgroundCommand {
            what: self.step_name(&job.about),
            call_id: job.call,
            since: job.since,
            waits: job.waits.is_some(),
        });
        let claudes = st.claude_background.iter().map(|c| BackgroundCommand {
            what: self.step_name(&c.about),
            call_id: c.call.clone(),
            since: c.since,
            waits: false,
        });
        let mut all: Vec<_> = own.chain(claudes).collect();
        all.sort_by(|a, b| (a.since, &a.call_id).cmp(&(b.since, &b.call_id)));
        all
    }

    /// What they have printed so far, for a client that opens the chat.
    pub(super) fn commands_output(&self, id: &str) -> Vec<RunningTool> {
        let shown = |(call_id, output)| RunningTool {
            call_id,
            name: "bash".into(),
            output,
        };
        let all = bash::background_output(id, SHOWN_OUTPUT);
        all.into_iter().map(shown).collect()
    }

    /// One of the chat's background commands began, ended or got its turn.
    pub(super) fn background_jobs_changed(&self, id: &str) {
        let Some(rt) = self.live_session(id) else {
            return;
        };
        // First the steps: nobody sees one that runs no longer and doesn't
        // say how it ended.
        let mut ended = Vec::new();
        for end in bash::ended_in_background(id) {
            if let Some(told) = self.keep_end(id, &end)
                && bash::end_is_kept(id, &end.call)
                && told
            {
                ended.push(end);
            }
        }
        let claudes = std::mem::take(&mut rt.st.lock().claude_ended);
        for end in claudes {
            match self.keep_end(id, &end) {
                Some(told) => ended.extend(told.then_some(end)),
                None => rt.st.lock().claude_ended.push(end),
            }
        }
        self.commands_changed(&rt, ended);
    }

    /// How the command of a step ended is kept with the step. None: its result
    /// is still on its way. False: it isn't one that goes on, says it already,
    /// or this chat has no such step and never gets one, since a reply is kept
    /// before what it calls can end. (A helper inside Claude Code runs its
    /// commands in the name of this chat, but its steps stand in its own.)
    fn keep_end(&self, session: &str, end: &CommandEnd) -> Option<bool> {
        let Some(result) = self.store.result_of(session, &end.call).ok()? else {
            return Some(false);
        };
        let Some(mut entry) = with_end(result?, end) else {
            return Some(false);
        };
        self.redact_entry(&mut entry.body);
        if let Err(e) = self.store.amend_entry(session, &entry) {
            tracing::error!(
                session_id = session,
                "saving how a background command ended: {e}"
            );
            return Some(false);
        }
        let _ = self.events.send(Event::EntriesChanged {
            session_id: session.into(),
            entries: vec![entry],
        });
        Some(true)
    }

    /// The chat says what runs now and how `ended` went, all at once.
    fn commands_changed(&self, rt: &Rt, ended: Vec<CommandEnd>) {
        let mut news = None;
        // (In a helper's own chat nobody looks for news.)
        let listed = !ended.is_empty() && {
            let info = rt.st.lock().info.clone();
            self.notification_user_facing(&info)
        };
        let (info, internal, revision) = {
            let mut st = rt.st.lock();
            // Read the current registry under the state lock so racing start
            // and end notifications cannot overwrite a newer count.
            let count = bash::running_background_jobs(&st.info.id) + st.claude_commands;
            let count = (count != 0).then_some(count);
            let commands = self.commands_now(&st);
            for end in &ended {
                let Some(words) = how_it_went(&self.step_name(&end.about), end) else {
                    continue;
                };
                // While the agent works that is what the chat says, and it
                // hears of the end itself where it waits for it.
                if st.now_ended(&words, end.failed) {
                    if listed && !end.failed {
                        // News like the end of a turn (`done_until_seen`).
                        st.info.now.done = Some(ChatDone {
                            at: now_ms(),
                            took: end.ms.unwrap_or_default(),
                            far: None,
                        });
                    }
                    news = Some(words);
                }
            }
            if !self.note_commands(&mut st)
                && st.info.background_jobs == count
                && st.info.commands == commands
                && news.is_none()
            {
                return;
            }
            st.info.background_jobs = count;
            st.info.commands = commands;
            if news.is_some() {
                st.info.updated_at = st.info.updated_at.max(now_ms());
            }
            Self::capture_snapshot(&mut st)
        };
        if let Err(e) = self.persist_snapshot(&info, &internal, revision) {
            tracing::error!(session_id = info.id, "saving background job update: {e}");
        }
        if let Some(words) = news.filter(|_| listed) {
            self.command_news(&info, &words);
        }
        for end in ended.iter().filter(|end| end.unheard) {
            self.tell_stopped_alone(rt, end);
        }
    }

    /// It waits in the notification center, and the chat counts as new. No
    /// device rings for it.
    fn command_news(&self, info: &SessionInfo, words: &str) {
        let private = self.store.is_private(&info.id);
        let n = NewNotification {
            title: if private { "Finished" } else { words }.into(),
            from: self.notification_sender(&info.id),
            session_id: Some(info.id.clone()),
            due_at: now_ms(),
            kind: "finished".into(),
            quiet: true,
            replace: Replace::Unread,
            ..Default::default()
        };
        if let Err(e) = self.send_notification(n) {
            tracing::warn!("couldn't keep how a background command ended: {e}");
        }
    }

    /// The person stopped it alone: the agent reads that with what it does
    /// next. No turn starts for it.
    fn tell_stopped_alone(&self, rt: &Rt, end: &CommandEnd) {
        let stops = rt.st.lock().turn_stops.clone();
        let what = match one_line(&end.about, 80) {
            about if about.is_empty() => String::new(),
            about => format!(" ({about})"),
        };
        let text = format!(
            "{} `{}`{what}. {}",
            tessera_proto::COMMAND_STOPPED,
            end.id,
            bash::STOPPED_ALONE
        );
        let note = Waiting {
            client_id: None,
            burst_count: None,
            report: None,
            voice: false,
            id: new_id(),
            content: vec![ContentPart::text(crate::tools::redact(
                &text,
                &self.redaction_secrets(),
            ))],
            author: Some("harness".into()),
            stops,
        };
        if let Err(e) = self.append_or_steer(rt, note) {
            tracing::error!("telling the agent of a stopped command: {e}");
        }
    }

    /// `stop_command`.
    pub(super) fn stop_command(&self, session: &str, call: &str) -> Result<bool, ApiError> {
        let rt = self.rt(session)?;
        Ok(bash::stop_command(session, call) || self.claude_stop_command(&rt, call))
    }

    /// The server stopped while these ran in the background, and they with
    /// it: their steps say so, and the chat's line if nothing else stopped
    /// it. True: the line does.
    pub(super) fn commands_cut_off(
        &self,
        id: &str,
        info: &mut SessionInfo,
        commands: &[crate::store::RunningCommand],
    ) -> bool {
        let mut said = false;
        for c in commands.iter().filter(|c| c.ended && !c.call.is_empty()) {
            let end = CommandEnd {
                call: c.call.clone(),
                about: c.about.clone(),
                stopped: true,
                by: Some(RESTART),
                ..Default::default()
            };
            if self.keep_end(id, &end) == Some(true) && info.now.stopped.is_empty() {
                let words = how_it_went(&self.step_name(&end.about), &end);
                info.now.stopped = words.unwrap_or_default();
                said = true;
            }
        }
        said
    }
}
