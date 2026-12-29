//! Owner-authorized command checks. Nothing about a quiet run needs a chat.
use super::*;
use crate::store::notify::NewNotification;
use sha2::{Digest, Sha256};
use std::time::Duration;

impl Inner {
    pub(super) fn validate_check(&self, job: &mut Job) -> Result<()> {
        let Some(check) = &job.check else {
            return Ok(());
        };
        anyhow::ensure!(
            job.bot_id.is_none(),
            "Command checks run on the server, not as a bot."
        );
        anyhow::ensure!(
            matches!(
                job.permission,
                PermissionMode::Default | PermissionMode::Auto
            ),
            "Command checks need Default or YOLO permission. They never ask at run time."
        );
        anyhow::ensure!(
            !check.command.trim().is_empty() && check.command.len() <= 8192,
            "Enter a command of at most 8,192 bytes."
        );
        let secrets = self.redaction_secrets();
        anyhow::ensure!(
            crate::util::visible_controls_lines(&check.command) == check.command
                && crate::tools::redact_known(&check.command, &secrets) == check.command
                && crate::tools::scrub_authored(&check.command, false) == check.command,
            "The command contains a secret or hidden characters. It was not saved."
        );
        if let Some(pattern) = &check.urgent_pattern {
            crate::jobs::check_regex(pattern)?;
        }
        let cwd = crate::platform::canonicalize(&crate::util::expand_home(&job.cwd))?;
        anyhow::ensure!(
            !self.protected_paths().covers(&cwd) && !self.other_chats_upload("", &cwd),
            "That working folder is protected."
        );
        job.cwd = cwd.display().to_string();
        Ok(())
    }

    pub(super) fn cancel_check(&self, id: &str) {
        if let Some(token) = self.active_checks.lock().get(id) {
            token.cancel();
        }
    }

    pub(super) fn check_active(&self, id: &str) -> bool {
        self.active_checks.lock().contains_key(id)
    }

    pub(super) fn recover_check(&self, mut job: Job) -> Job {
        if job.last_status.as_deref() != Some("checking") || self.check_active(&job.id) {
            return job;
        }
        let gate = self.job_gate(&job.id);
        let _guard = gate.lock();
        // Reload under the gate: the initial snapshot may be from before an edit.
        if let Ok(jobs) = self.store.jobs()
            && let Some(current) = jobs.into_iter().find(|j| j.id == job.id)
        {
            job = current;
        } else {
            return job;
        }
        if job.last_status.as_deref() == Some("checking") && !self.check_active(&job.id) {
            job.last_status = Some("interrupted".into());
            job.last_end = Some(now_ms());
            if self
                .store
                .put_job_with_check_result(
                    &job,
                    Some("The server restarted before the check finished."),
                )
                .is_ok()
            {
                let _ = self.events.send(Event::JobUpdated { job: job.clone() });
            }
        }
        job
    }

    /// The admission mutex is held by the caller through the reservation.
    pub(super) fn admit_check(self: &Arc<Self>, mut job: Job, scheduled: bool) -> Result<()> {
        anyhow::ensure!(
            self.stopped_here().is_none(),
            "This computer was stopped by the user."
        );
        anyhow::ensure!(
            self.active_checks.lock().len() < 4,
            "Four command checks are already running."
        );
        let start = now_ms();
        job.runs = job.runs.saturating_add(1);
        job.last_run = Some(start);
        job.last_status = Some("checking".into());
        job.last_session = None;
        job.last_end = None;
        job.next_run = job
            .enabled
            .then(|| crate::jobs::next_run_within(&job, start))
            .flatten();
        let token = CancellationToken::new();
        self.store.put_job(&job)?;
        self.active_checks
            .lock()
            .insert(job.id.clone(), token.clone());
        tracing::info!(job_id = %job.id, runs = job.runs, "command check started");
        let marks = self.stops_here();
        let _ = self.events.send(Event::JobUpdated { job: job.clone() });
        let me = self.clone();
        tokio::spawn(async move {
            let check = job.check.as_ref().expect("validated check");
            let session_id = format!("scheduled:{}", job.id);
            let sandbox = me.sandbox_spec().map(|(mut spec, _)| {
                spec.group = session_id.clone();
                (spec, true) // Never let Automatic fall back to a weaker sandbox.
            });
            let ctx = ToolCtx {
                session_id,
                call_id: String::new(),
                seq: 0,
                cwd: PathBuf::from(&job.cwd),
                cancel: token.clone(),
                host: Arc::new(Host(me.clone(), false)),
                progress: Arc::new(|_| {}),
                depth: 0,
                cleared: None,
                admission: tools::admission::ActionAdmission::default().with_cancel(token.clone()),
            };
            if !me.running_here_since(&marks) {
                token.cancel();
            }
            let watch = async {
                loop {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if !me.running_here_since(&marks) {
                        token.cancel();
                        return;
                    }
                }
            };
            let run = tools::bash::run_scheduled(&check.command, &ctx, sandbox);
            tokio::pin!(run);
            let result = tokio::select! { r = &mut run => r, _ = watch => run.await };
            if !me.running_here_since(&marks) {
                token.cancel();
            }
            me.finish_check(job.clone(), scheduled, &token, result);
        });
        Ok(())
    }

    /// A reminder's time has come: its words, by no model and in no chat. The
    /// admission mutex is held by the caller.
    pub(super) fn remind(&self, mut job: Job, scheduled: bool) -> Result<()> {
        let now = now_ms();
        let due = job.next_run.filter(|_| scheduled).unwrap_or(now);
        job.runs = job.runs.saturating_add(1);
        job.last_run = Some(now);
        job.last_end = Some(now);
        job.last_session = None;
        job.last_status = Some("notified".into());
        job.next_run = job
            .enabled
            .then(|| crate::jobs::next_run_within(&job, now))
            .flatten();
        // Kept before it is told: a server that stops in between never says
        // it a second time.
        self.store.put_job(&job)?;
        let (title, text) = self.reminder_words(&job, due, now);
        let sent = self.send_notification(NewNotification {
            title,
            body: text.clone(),
            says: text,
            from: job.name.clone(),
            due_at: now,
            kind: "reminder".into(),
            source_key: format!("job_{}", job.id),
            source: "job".into(),
            ..Default::default()
        });
        tracing::info!(job_id = %job.id, runs = job.runs, told = sent.is_ok(), "reminder");
        if sent.is_err() {
            job.last_status = Some("error".into());
        }
        self.finish_check_status(job, sent.err().as_deref());
        Ok(())
    }

    fn finish_check(
        self: &Arc<Self>,
        mut job: Job,
        scheduled: bool,
        token: &CancellationToken,
        result: Result<String, tools::bash::CheckFailure>,
    ) {
        let gate = self.job_gate(&job.id);
        let guard = gate.lock();
        self.active_checks.lock().remove(&job.id);
        self.sched.notify_one();
        let Some(current) = self
            .store
            .jobs()
            .ok()
            .and_then(|jobs| jobs.into_iter().find(|j| j.id == job.id))
        else {
            return;
        };
        if current.last_status.as_deref() != Some("checking") || current.last_run != job.last_run {
            return; // Disabled, deleted or edited while its command ran.
        }
        job = current;
        let check = job.check.as_ref().expect("still checking");
        let key = format!("job_check_output:{}", job.id);
        let result = if token.is_cancelled() {
            Err(tools::bash::CheckFailure::stopped(
                "The check was cancelled.",
            ))
        } else {
            result
        };
        let mut fingerprint = None;
        let mut reason = None;
        let status = match result {
            Err(failure) => {
                let text = crate::tools::redact_known(&failure.reason, &self.redaction_secrets());
                reason = Some(crate::util::one_line(
                    &crate::util::visible_controls_lines(&text),
                    300,
                ));
                failure.status
            }
            Ok(text) if text.is_empty() => {
                let _ = self.store.kv_set(&key, "");
                "quiet"
            }
            Ok(text) => {
                let mut hasher = Sha256::new();
                hasher.update(
                    serde_json::to_vec(&(
                        check,
                        &job.cwd,
                        &job.prompt,
                        &job.model,
                        &job.thinking,
                        &text,
                    ))
                    .unwrap_or_default(),
                );
                let hash = format!("{:x}", hasher.finalize());
                if check.only_when_changed
                    && self.store.kv_get(&key).ok().flatten().as_ref() == Some(&hash)
                {
                    "unchanged"
                } else if check.notify {
                    let (title, body) = text.split_once('\n').unwrap_or((&text, ""));
                    let urgent = check
                        .urgent_pattern
                        .as_deref()
                        .and_then(|s| crate::jobs::check_regex(s).ok())
                        .is_some_and(|re| re.is_match(&text));
                    match self.send_notification(NewNotification {
                        title: title.into(),
                        body: body.into(),
                        from: job.name.clone(),
                        urgent,
                        due_at: now_ms(),
                        kind: "job".into(),
                        source_key: job.id.clone(),
                        source: "job".into(),
                        // Only the owner can save this pattern. Output itself
                        // cannot claim to be a security incident.
                        alert_reason: if urgent {
                            "requested".into()
                        } else {
                            String::new()
                        },
                        ..Default::default()
                    }) {
                        Ok(_) => {
                            fingerprint = Some(hash);
                            "notified"
                        }
                        Err(_) => {
                            reason = Some("The notification could not be sent.".into());
                            "error"
                        }
                    }
                } else {
                    match self
                        .clone()
                        .start_job_chat(job.clone(), scheduled, Some(&text), guard)
                    {
                        Ok(_) => {
                            let _ = self.store.kv_set(&key, &hash);
                        }
                        Err(_) => self.fail_check_chat(&job),
                    }
                    return;
                }
            }
        };
        if let Some(hash) = fingerprint {
            let _ = self.store.kv_set(&key, &hash);
        }
        tracing::info!(job_id = %job.id, outcome = status, "command check ended");
        job.last_status = Some(status.into());
        job.last_end = Some(now_ms());
        self.finish_check_status(job, reason.as_deref());
    }

    fn fail_check_chat(&self, job: &Job) {
        let gate = self.job_gate(&job.id);
        let _guard = gate.lock();
        if let Ok(jobs) = self.store.jobs()
            && let Some(mut current) = jobs.into_iter().find(|j| j.id == job.id)
            && current.last_run == job.last_run
            && current.last_status.as_deref() == Some("checking")
        {
            current.last_status = Some("error".into());
            current.last_end = Some(now_ms());
            self.finish_check_status(current, Some("The check could not start a chat."));
        }
    }

    fn finish_check_status(&self, mut job: Job, reason: Option<&str>) {
        if job.enabled
            && let Some(why) = crate::jobs::schedule_over(&job, now_ms()).or_else(|| {
                (job.next_run.is_none() && job.until.is_some())
                    .then(|| "no run comes before its end date".to_string())
            })
        {
            job.enabled = false;
            job.next_run = None;
            job.ended = Some(why);
        }
        match self.store.put_job_with_check_result(&job, reason) {
            Ok(()) => {
                let _ = self.events.send(Event::JobUpdated { job });
            }
            Err(e) => tracing::warn!(job_id = %job.id, "could not record check result: {e}"),
        }
    }
}

impl Inner {
    pub(super) fn clean_job_chats(&self, id: &str, apply: bool) -> Result<usize> {
        let gate = self.job_gate(id);
        let _guard = gate.lock();
        anyhow::ensure!(
            self.store.jobs()?.iter().any(|j| j.id == id),
            "No such task."
        );
        let mut count = 0;
        for chat in self.store.old_job_chats(id)? {
            // Do not race an open, message or pin that loads the chat. A live
            // runtime may still be settling, even if its job row is final.
            let gate = self.load_gate(&chat);
            let _loading = gate.lock();
            if self.sessions.lock().contains_key(&chat) {
                continue;
            }
            let uploads = self.paths.uploads_dir().join(&chat);
            if uploads
                .read_dir()
                .is_ok_and(|mut entries| entries.next().is_some())
            {
                continue;
            }
            if self.store.unused_job_chat(id, &chat, apply)? {
                count += 1;
                if apply {
                    let _ = std::fs::remove_dir(&uploads); // Empty sandbox folder, if present.
                    let _ = self.events.send(Event::SessionRemoved { session_id: chat });
                }
            }
        }
        Ok(count)
    }
}
