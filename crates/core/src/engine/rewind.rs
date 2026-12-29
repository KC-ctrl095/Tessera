//! Rewind: put back the files the agent changed since a point in the
//! conversation, and/or cut the conversation back to that point (the full
//! history is kept as a new "(rewound)" session in the archive, so nothing is
//! lost and the list doesn't fill up).
//!
//! Files come back from the snapshots `write` and `edit` take before every
//! change (and `agents apply` before applying a subagent's patch), including
//! those of the session's subagents; in Claude Code chats from those its
//! `PreToolUse` hook takes before its Edit, Write and NotebookEdit change a
//! file (its subagents' too, `engine/claude_code.rs`). Changes made by shell
//! commands are not tracked, so they are not undone; the result lists those
//! commands.

use std::collections::BTreeMap;
use std::path::Path;

use super::*;
use crate::store::FileSnapshot;

pub(super) fn conversation_preview(entries: &[Entry]) -> Option<String> {
    let from = entries
        .iter()
        .rposition(tessera_proto::starts_answer_turn)
        .unwrap_or(0);
    if let Some(line) = tessera_proto::turn_answer_line(&entries[from..]) {
        return Some(line.to_owned());
    }
    if !tessera_proto::turn_answer_parts(&entries[from..]).is_empty() {
        return Some(String::new());
    }
    entries[from..].iter().find_map(|e| match &e.body {
        EntryBody::User { content, .. } if tessera_proto::starts_answer_turn(e) => {
            super::user_preview(content)
        }
        _ => None,
    })
}

impl RtState {
    pub(super) fn check_not_rewinding(&self) -> Result<(), ApiError> {
        if self.rewinding {
            return Err(ApiError::new(ErrorCode::Busy, "The chat is being rewound."));
        }
        Ok(())
    }
}

/// How long an edited message waits for the work it stops.
const STOPS_WITHIN: std::time::Duration = std::time::Duration::from_secs(30);

/// Why a file stays that the person was shown as one that goes back or goes.
/// (The apps look for these words, `ui/src/lib/rewindAction.ts`.)
const CHANGED_MEANWHILE: &str = "changed meanwhile, by a command or by hand";

/// A changed message on its way into the place of the one it was.
struct Edited {
    /// The one it was: its seq and when it was sent.
    was: (u64, u64),
    message: Waiting,
    uploads: uploads::UploadBatch,
}

impl Inner {
    /// `Request::EditMessage`. Boxed: it stops the chat the way a request does.
    pub(super) fn edit_message<'a>(
        self: &'a Arc<Self>,
        req: Request,
        device: Option<&'a str>,
    ) -> BoxFuture<'a, ApiResult> {
        Box::pin(async move {
            let Request::EditMessage {
                session_id,
                seq,
                ts,
                content,
                attachments,
                client_id,
                voice,
                files,
            } = req
            else {
                return Err(bad("not an edited message"));
            };
            let rt = self.rt(&session_id)?;
            // No answer reached the app the first time: it is there already.
            let taken = {
                let st = rt.st.lock();
                st.has_taken(client_id.as_ref())
                    .then(|| nothing_undone(&st.info))
            };
            if let Some(there) = taken {
                return to_value(there);
            }
            let was = (seq, ts);
            // All that can be refused is, before anything is stopped for it.
            self.check_rewinds(&rt.st.lock().info)?;
            self.still_there(&session_id, was)?;
            let (message, uploads) =
                self.typed_message(&session_id, content, attachments, voice, client_id)?;
            let late = tokio::time::Instant::now() + STOPS_WITHIN;
            while self.at_work_on(&rt) {
                if tokio::time::Instant::now() >= late {
                    return Err(ApiError::new(
                        ErrorCode::Busy,
                        "The agent has not stopped yet.",
                    ));
                }
                {
                    // Like Stop pressed twice: what waits doesn't start a turn.
                    let mut st = rt.st.lock();
                    st.listening.stopped_by_user = st.running;
                }
                let stop = Request::AbortAll {
                    session_id: session_id.clone(),
                };
                self.clone().handle(stop, device).await?;
                let soon = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                while self.at_work_on(&rt) && tokio::time::Instant::now() < soon {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            }
            let edited = Edited {
                was,
                message,
                uploads,
            };
            let to = seq.saturating_sub(1);
            to_value(self.rewind_for(&session_id, to, files, true, false, Some(edited))?)
        })
    }

    /// The chat or a helper of it is working.
    fn at_work_on(&self, rt: &Rt) -> bool {
        let id = {
            let st = rt.st.lock();
            if st.running {
                return true;
            }
            st.info.id.clone()
        };
        self.background
            .lock()
            .get(&id)
            .is_some_and(|l| l.iter().any(|a| !a.done))
    }

    fn check_rewinds(&self, info: &SessionInfo) -> Result<(), ApiError> {
        if self.store.is_private(&info.id) {
            return Err(bad("private chats can't be rewound"));
        }
        if info.kind == SessionKind::Subagent {
            return Err(bad(
                "a subagent's session can't be rewound; rewind the chat that started it",
            ));
        }
        Ok(())
    }

    /// The message that was edited is still the one at its place.
    fn still_there(&self, id: &str, (seq, ts): (u64, u64)) -> Result<(), ApiError> {
        let entries = self
            .store
            .entries(id, seq.saturating_sub(1))
            .map_err(internal)?;
        let there = entries.first().is_some_and(|e| {
            e.seq == seq && e.ts == ts && matches!(e.body, EntryBody::User { author: None, .. })
        });
        if there {
            return Ok(());
        }
        Err(ApiError::new(
            ErrorCode::Conflict,
            "The message you changed is no longer in this chat.",
        ))
    }

    pub(super) fn rewind(
        self: &Arc<Self>,
        id: &str,
        to_seq: u64,
        files: bool,
        conversation: bool,
        dry_run: bool,
    ) -> Result<RewindResult, ApiError> {
        self.rewind_for(id, to_seq, files, conversation, dry_run, None)
    }

    fn rewind_for(
        self: &Arc<Self>,
        id: &str,
        to_seq: u64,
        files: bool,
        conversation: bool,
        dry_run: bool,
        edited: Option<Edited>,
    ) -> Result<RewindResult, ApiError> {
        if !files && !conversation {
            return Err(bad(
                "choose what to rewind: `files`, `conversation` or both",
            ));
        }
        let rt = self.rt(id)?;
        self.check_rewinds(&rt.st.lock().info)?;
        let (info, running) = {
            let mut st = rt.st.lock();
            st.check_not_rewinding()?;
            // Held for the whole rewind, decided with the running check:
            // nothing Claude Code starts by itself goes on meanwhile.
            if !dry_run && !st.running {
                st.rewinding = true;
                st.internal.report_wake = None;
                st.invalidate_voice_link();
            }
            (st.info.clone(), st.running)
        };
        let held = Rewinding((!dry_run && !running).then_some(&*rt));
        // (Looking at what would happen is harmless while it works.)
        if !dry_run && (running || self.at_work_on(&rt)) {
            return Err(ApiError::new(
                ErrorCode::Busy,
                "the session is running; stop it (and its subagents) before rewinding",
            ));
        }
        if let Some(edited) = &edited {
            self.still_there(id, edited.was)?;
        }
        if !dry_run {
            // What it kept for the next turn holds what may be cut now.
            self.claude.close_for(id);
        }
        let entries = self.store.entries(id, 0).map_err(internal)?;
        let to_seq = safe_point(&entries, to_seq);
        let after: Vec<&Entry> = entries.iter().filter(|e| e.seq > to_seq).collect();
        let calls: std::collections::HashSet<&str> = after
            .iter()
            .flat_map(|e| match &e.body {
                EntryBody::Assistant { content, .. } => content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::ToolCall { id, .. } => Some(id.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>(),
                _ => Vec::new(),
            })
            .collect();
        let mut child_history = Vec::new();
        for child in self.store.children_of(id).map_err(internal)? {
            if child.kind == SessionKind::Subagent
                && child
                    .parent_call
                    .as_deref()
                    .is_some_and(|c| calls.contains(c))
            {
                child_history.push((
                    PathBuf::from(child.cwd),
                    self.store.entries(&child.id, 0).map_err(internal)?,
                ));
            }
        }
        let mut res = RewindResult {
            to_seq,
            dry_run,
            restored: Vec::new(),
            deleted: Vec::new(),
            skipped: Vec::new(),
            not_undone: shell_commands(&after),
            notes: Vec::new(),
            removed_entries: if conversation { after.len() as u64 } else { 0 },
            session: info.clone(),
            branch: None,
        };
        let Some(cutoff) = after.first().map(|e| e.ts) else {
            return Ok(res); // nothing after that point
        };
        let snaps = self.rewind_snapshots(id, to_seq, cutoff)?;
        let cwd = Path::new(&info.cwd);
        let shown = |p: &str| {
            Path::new(p)
                .strip_prefix(cwd)
                .map(|r| r.display().to_string())
                .unwrap_or_else(|_| p.to_string())
        };
        for (_, entries) in &child_history {
            res.not_undone.extend(
                shell_commands(&entries.iter().collect::<Vec<_>>())
                    .into_iter()
                    .map(|cmd| format!("Helper: {cmd}")),
            );
        }
        if files {
            // Missing CLI snapshots must not look like a successful restore.
            let histories = std::iter::once((cwd, after.clone())).chain(
                child_history
                    .iter()
                    .map(|(dir, es)| (dir.as_path(), es.iter().collect())),
            );
            for (dir, entries) in histories {
                for e in &entries {
                    if let EntryBody::Assistant { content, .. } = &e.body {
                        for p in content {
                            if let AssistantPart::ToolCall {
                                name, arguments, ..
                            } = p
                                && crate::claude_code::is_edit_tool(name)
                                && let Some(path) = crate::claude_code::edit_path(arguments)
                            {
                                let path = dir.join(path).to_string_lossy().into_owned();
                                if !snaps.contains_key(&path)
                                    && !res.skipped.iter().any(|s| s.path == shown(&path))
                                {
                                    res.skipped.push(RewindSkip { path: shown(&path), reason: "No saved snapshot (unreadable, too large, not permitted or edit not observed). Left as it is.".into() });
                                }
                            }
                        }
                    }
                }
            }
            if dry_run {
                self.restore_files(&snaps, dry_run, &shown, &mut res);
            }
        }
        if dry_run {
            return Ok(res);
        }
        let mut admitted = None;
        if conversation {
            let branch = self.fork_as(id, None, format!("{} (rewound)", info.title), true)?;
            // Claude Code's process kept from the last turn holds what is cut now.
            self.claude.close_for(id);
            let cut = || {
                self.store
                    .truncate_entries_revision(id, to_seq)
                    .map_err(internal)
                    .map(|_| ())
            };
            let result = {
                let mut st = rt.st.lock();
                // What was changed is in the chat with the cut, or neither is.
                match edited {
                    None => cut(),
                    Some(e) => self
                        .admit(&mut st, e.message, Delivery::Steer, true, e.uploads, cut)
                        .map(|a| admitted = Some(a)),
                }
            };
            if let Err(e) = result {
                // All is as it was, and nothing of it is in the archive.
                let _ = self.remove_session(branch.id);
                return Err(e);
            }
            // It is done: nothing after this may look like a failure.
            if let Err(e) = self.store.delete_snapshots_after(id, to_seq) {
                tracing::warn!("file snapshots of a cut history stay: {e}");
            }
            {
                let mut st = rt.st.lock();
                let kept = &entries[..entries.partition_point(|e| e.seq <= to_seq)];
                st.info.last_seq = to_seq;
                st.info.preview = conversation_preview(kept)
                    .map(|p| crate::util::plain_preview(&self.veiled(p), "", 140))
                    .unwrap_or_default();
                st.now_rewound(cutoff, kept);
                // Context bookkeeping keyed by seq must not reach the entries
                // that will reuse the seqs just freed.
                let limit = to_seq + 1;
                let human = |e: &Entry| matches!(e.body, EntryBody::User { author: None, .. });
                st.internal
                    .unread_human
                    .retain(|seq| kept.iter().any(|e| e.seq == *seq && human(e)));
                st.internal.human_at = kept.iter().rev().find(|e| human(e)).map_or(0, |e| e.ts);
                st.listening.reply_due = !st.internal.unread_human.is_empty();
                st.internal.checkpoint_headrooms.clear();
                if let Some(review) = &st.reviewing {
                    review.cancel();
                }
                st.internal.reviewed_seq = st.internal.reviewed_seq.min(limit);
                st.internal.trim_review_skips(to_seq);
                st.internal.reviewable_seq = st.internal.reviewable_seq.map(|end| end.min(limit));
                st.internal.pruned_until = st.internal.pruned_until.min(limit);
                st.internal.demote_before = st.internal.demote_before.min(limit);
                st.internal.thinking_before = st.internal.thinking_before.min(limit);
                // A checkpoint written ahead of time may have read what is gone.
                st.internal.completion_acknowledged = None;
                st.internal.completion_recheck = None;
                // Counts reflect accepted launches, not a rewound conversation.
                st.internal.helper_request = None;
                st.internal.completion_pending = None;
                st.pre = None;
                // An environment note after the cut may have been removed.
                // Re-emit current facts rather than trust the old shown stamp.
                st.internal.environment = None;
                super::compaction::history_edited(&mut st);
            }
            self.save(&rt);
            self.logins_settled(id);
            let _ = self.events.send(Event::SessionRewound {
                session_id: id.to_string(),
                to_seq,
            });
            res.branch = Some(branch);
        }
        // Only now: a cut that fails leaves the files as they are, too.
        if files {
            self.restore_files(&snaps, dry_run, &shown, &mut res);
        }
        // Tell the agent what no longer matches its history.
        let paths: Vec<String> = {
            let mut v: Vec<String> = snaps.keys().map(|p| shown(p)).collect();
            v.dedup();
            v
        };
        let note = match (files, conversation) {
            (true, false) if !res.restored.is_empty() || !res.deleted.is_empty() => {
                let mut n = format!(
                    "[Rewind] The user put files back as they were after entry {to_seq} of this conversation; the edits made since are undone."
                );
                if !res.restored.is_empty() {
                    n.push_str(&format!(" Restored: {}.", res.restored.join(", ")));
                }
                if !res.deleted.is_empty() {
                    n.push_str(&format!(" Deleted: {}.", res.deleted.join(", ")));
                }
                Some(n)
            }
            (false, true) if !paths.is_empty() => Some(format!(
                "[Rewind] The user rewound the conversation to this point, but the files changed after it were kept as they are now: {}.",
                paths.join(", ")
            )),
            _ => None,
        };
        if let Some(mut n) = note {
            if !res.skipped.is_empty() {
                let left: Vec<String> = res.skipped.iter().map(|s| s.path.clone()).collect();
                n.push_str(&format!(" Left as they are: {}.", left.join(", ")));
            }
            if !res.not_undone.is_empty() {
                n.push_str(" Changes made by shell commands were not undone.");
            }
            let _ = self.append_entry(
                &rt,
                EntryBody::User {
                    content: vec![ContentPart::text(n)],
                    author: Some("harness".into()),
                },
                true,
            );
        }
        res.session = rt.st.lock().info.clone();
        drop(held);
        if let Some(admitted) = admitted {
            self.admitted(rt, admitted, Vec::new())?;
        }
        Ok(res)
    }

    /// Per path, the first and last snapshot taken after `to_seq`, by the
    /// session itself or by its subagents (those that edited this checkout
    /// directly: an isolated one's changes arrive through `agents apply`,
    /// which the session records itself).
    fn rewind_snapshots(
        &self,
        id: &str,
        to_seq: u64,
        cutoff: u64,
    ) -> Result<BTreeMap<String, (FileSnapshot, FileSnapshot)>, ApiError> {
        let children: Vec<(String, bool)> = self
            .store
            .list_sessions(false)
            .map_err(internal)?
            .into_iter()
            .filter(|s| s.kind == SessionKind::Subagent && s.parent_id.as_deref() == Some(id))
            .filter(|s| {
                !matches!(self.store.get_session(&s.id), Ok(Some((_, int)))
                    if int.subagent.as_ref().is_some_and(|sub| sub.worktree.is_some()))
            })
            .map(|s| (s.id, s.created_at >= cutoff))
            .collect();
        let snaps = self
            .store
            .snapshots_after(id, to_seq, &children, cutoff)
            .map_err(internal)?;
        let mut by_path: BTreeMap<String, (FileSnapshot, FileSnapshot)> = BTreeMap::new();
        for s in snaps {
            match by_path.get_mut(&s.path) {
                Some((_, last)) => *last = s,
                None => {
                    by_path.insert(s.path.clone(), (s.clone(), s));
                }
            }
        }
        Ok(by_path)
    }

    /// Post-edit hashes are reads too: the store only persists a hash already
    /// computed from an authorized object, never follows snapshot pathnames.
    pub(super) fn seal_snapshots(self: &Arc<Self>, sid: &str, seq: u64) -> Result<(), ApiError> {
        let rt = self.rt(sid)?;
        let cwd = rt.st.lock().info.cwd.clone();
        let ctx = ToolCtx {
            session_id: sid.into(),
            call_id: String::new(),
            admission: crate::tools::admission::ActionAdmission::default(),
            seq,
            cwd: cwd.into(),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(self.clone(), false)),
            progress: Arc::new(|_| {}),
            depth: 0,
            cleared: None,
        };
        for (id, path) in self.store.open_snapshots(sid, seq).map_err(internal)? {
            if let Ok(bytes) = rewind_current(Path::new(&path), &ctx) {
                let hash = bytes
                    .as_deref()
                    .map(crate::util::sha256_hex)
                    .unwrap_or_else(|| "-".into());
                self.store.seal_snapshot_hash(id, &hash).map_err(internal)?;
            }
        }
        Ok(())
    }
    fn restore_files(
        self: &Arc<Self>,
        snaps: &BTreeMap<String, (FileSnapshot, FileSnapshot)>,
        dry_run: bool,
        shown: &dyn Fn(&str) -> String,
        res: &mut RewindResult,
    ) {
        let ctx = ToolCtx {
            session_id: res.session.id.clone(),
            call_id: String::new(),
            admission: crate::tools::admission::ActionAdmission::default(),
            seq: 0,
            cwd: PathBuf::from(&res.session.cwd),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(self.clone(), false)),
            progress: Arc::new(|_| {}),
            depth: 0,
            cleared: None,
        };
        // The person may have written in a file since they were asked: only
        // what they were shown goes, and what the agent itself left there.
        let rt = self.rt(&res.session.id).ok();
        let shown_then = rt
            .as_ref()
            .map(|rt| std::mem::take(&mut rt.st.lock().files_shown))
            .unwrap_or_default();
        let mut shown_now = HashMap::new();
        for (path, (first, last)) in snaps {
            let p = Path::new(path);
            let name = shown(path);
            let skip = |res: &mut RewindResult, reason: String| {
                res.skipped.push(RewindSkip {
                    path: name.clone(),
                    reason,
                })
            };
            if !p.is_absolute() {
                skip(res, "outside what the agent may change".into());
                continue;
            }
            let current = match rewind_current(p, &ctx) {
                Ok(bytes) => bytes,
                Err(e) => {
                    skip(res, e);
                    continue;
                }
            };
            let current_hash = current.as_deref().map(crate::util::sha256_hex);
            match &first.content {
                Some(before) => {
                    if current.as_deref() == Some(before.as_slice()) {
                        continue; // already as it was
                    }
                    let known = [last.after_hash.as_ref(), shown_then.get(path)];
                    if let Some(now) = &current_hash {
                        if dry_run {
                            shown_now.insert(path.clone(), now.clone());
                        } else if known != [None, None] && !known.contains(&Some(now)) {
                            skip(res, CHANGED_MEANWHILE.into());
                            continue;
                        }
                    }
                    if let (Some(after), Some(now)) = (&last.after_hash, &current_hash)
                        && after != now
                    {
                        res.notes.push(format!(
                            "{name} had changes made after the agent's last edit (by a command or by hand); {} them.",
                            if dry_run { "rewinding would overwrite" } else { "rewinding overwrote" }
                        ));
                    }
                    if !dry_run {
                        let written = crate::tools::file_object::Destination::prepare_guarded(
                            p,
                            |p| crate::tools::files::authorize_file(p, &ctx, false),
                            ctx.admission.clone(),
                        )
                        .and_then(|d| {
                            d.write_bytes(current.as_deref(), before)
                                .map_err(|e| e.to_string())
                        });
                        if let Err(e) = written {
                            skip(res, format!("could not write it: {e}"));
                            continue;
                        }
                    }
                    res.restored.push(name.clone());
                }
                // Created after that point: delete it, unless someone changed
                // it since the agent wrote it.
                None => {
                    let Some(now) = current_hash else {
                        continue; // already gone
                    };
                    match &last.after_hash {
                        Some(after) if *after == now => {
                            if dry_run {
                                shown_now.insert(path.clone(), now);
                            } else if let Err(e) = crate::tools::file_object::Destination::prepare_guarded(p,
                                |p| crate::tools::files::authorize_file(p, &ctx, false), ctx.admission.clone())
                                .and_then(|d| d.delete(current.as_deref().unwrap()).map_err(|e| e.to_string())) {
                                skip(res, format!("could not delete it: {e}"));
                                continue;
                            }
                            res.deleted.push(name.clone());
                        }
                        _ if shown_then.contains_key(path) => {
                            skip(res, CHANGED_MEANWHILE.into())
                        }
                        Some(_) => skip(
                            res,
                            "created by the agent, but changed since it wrote it; delete it yourself if it should go"
                                .into(),
                        ),
                        None => skip(
                            res,
                            "created by the agent, but whether it changed since can't be checked; delete it yourself if it should go"
                                .into(),
                        ),
                    }
                }
            }
        }
        if let Some(rt) = rt.filter(|_| dry_run) {
            rt.st.lock().files_shown = shown_now;
        }
    }
}

pub(super) fn rewind_current(path: &Path, ctx: &ToolCtx) -> Result<Option<Vec<u8>>, String> {
    crate::tools::files::authorize_file(&crate::tools::canonical(path), ctx, false)?;
    match crate::tools::file_object::Opened::open(path) {
        Ok(opened) => {
            crate::tools::files::authorized_opened_bytes(&opened, ctx, 16 * 1024 * 1024).map(Some)
        }
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                && std::fs::symlink_metadata(path).is_err() =>
        {
            Ok(None)
        }
        Err(e) => Err(e.to_string()),
    }
}

/// The answer to an edit that was made before.
fn nothing_undone(info: &SessionInfo) -> RewindResult {
    RewindResult {
        to_seq: info.last_seq,
        dry_run: false,
        restored: Vec::new(),
        deleted: Vec::new(),
        skipped: Vec::new(),
        not_undone: Vec::new(),
        notes: Vec::new(),
        removed_entries: 0,
        session: info.clone(),
        branch: None,
    }
}

/// `to_seq`, moved back to before an assistant message whose tool calls
/// would otherwise lose their results.
fn safe_point(entries: &[Entry], to_seq: u64) -> u64 {
    let Some(asst) = entries.iter().rev().find(|e| {
        e.seq <= to_seq
            && matches!(&e.body, EntryBody::Assistant { content, .. }
                if content.iter().any(|p| matches!(p, AssistantPart::ToolCall { .. })))
    }) else {
        return to_seq;
    };
    let EntryBody::Assistant { content, .. } = &asst.body else {
        return to_seq;
    };
    let calls: Vec<&str> = content
        .iter()
        .filter_map(|p| match p {
            AssistantPart::ToolCall { id, .. } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let split = entries.iter().any(|e| {
        e.seq > to_seq
            && matches!(&e.body, EntryBody::ToolResult { call_id, .. } if calls.contains(&call_id.as_str()))
    });
    if split {
        asst.seq.saturating_sub(1)
    } else {
        to_seq
    }
}

/// Shell commands in these entries (their effects can't be rewound).
fn shell_commands(entries: &[&Entry]) -> Vec<String> {
    entries
        .iter()
        .flat_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => content
                .iter()
                .filter_map(|p| match p {
                    // Tessera's command tool, and Claude Code's.
                    AssistantPart::ToolCall {
                        name, arguments, ..
                    } if matches!(name.as_str(), "bash" | "Bash" | "PowerShell") => arguments
                        .get("command")
                        .and_then(Value::as_str)
                        .map(|c| one_line(c, 200)),
                    AssistantPart::ToolCall {
                        name, arguments, ..
                    } if name == "machines"
                        && arguments
                            .get("action")
                            .and_then(Value::as_str)
                            .is_some_and(|a| matches!(a, "write" | "edit" | "run")) =>
                    {
                        Some(format!(
                            "Remote machine {}: {} (not restored)",
                            arguments
                                .get("machine")
                                .and_then(Value::as_str)
                                .unwrap_or("default"),
                            one_line(
                                arguments
                                    .get("command")
                                    .or_else(|| arguments.get("path"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("remote action"),
                                160
                            )
                        ))
                    }
                    AssistantPart::ToolCall { name, .. } if name.starts_with("mcp__") => {
                        Some(format!("{name}: external effects are not restored"))
                    }
                    _ => None,
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        })
        .collect()
}

/// A chat being rewound (`RtState::rewinding`, set with its running check),
/// until dropped.
struct Rewinding<'a>(Option<&'a Rt>);

impl Drop for Rewinding<'_> {
    fn drop(&mut self) {
        if let Some(rt) = self.0 {
            rt.st.lock().rewinding = false;
        }
    }
}
#[cfg(test)]
mod revision_tests {
    use super::*;

    #[tokio::test]
    async fn rewind_rejects_new_message_admission() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().rewinding = true;
        let _held = Rewinding(Some(&rt));
        let result = engine.0.send(
            &id,
            vec![ContentPart::text("Keep this message")],
            Delivery::Auto,
            vec![],
            false,
            None,
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::Busy);
        let st = rt.st.lock();
        assert!(!st.running && st.delivering.is_empty());
    }

    fn file_ctx(engine: &Engine, rt: &Rt, project: &Path) -> ToolCtx {
        let mut st = rt.st.lock();
        st.info.cwd = project.display().to_string();
        ToolCtx {
            session_id: st.info.id.clone(),
            call_id: "fixture".into(),
            seq: 1,
            cwd: project.into(),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(engine.0.clone(), false)),
            progress: Arc::new(|_| {}),
            depth: 0,
            cleared: None,
            admission: crate::tools::admission::ActionAdmission::default(),
        }
    }

    #[tokio::test]
    async fn rewind_leaves_another_writers_file_after_a_refused_create() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let ctx = file_ctx(&engine, &rt, project.path());
        let path = project.path().join("notes.txt");
        // Another writer won after the tool observed the absent file.
        std::fs::write(&path, "Written by somebody else").unwrap();
        assert!(
            crate::tools::files::commit(&ctx, &path, "notes.txt", None, "Agent text", true)
                .await
                .is_err()
        );
        engine.0.seal_snapshots(&ctx.session_id, ctx.seq).unwrap();
        assert!(
            engine
                .0
                .rewind_snapshots(&ctx.session_id, 0, 0)
                .unwrap()
                .is_empty()
        );

        let path = project.path().join("created.txt");
        crate::tools::files::commit(&ctx, &path, "created.txt", None, "Agent text", true)
            .await
            .unwrap();
        std::fs::write(&path, "Written by somebody else").unwrap();
        engine.0.seal_snapshots(&ctx.session_id, ctx.seq).unwrap();
        let snapshots = engine.0.rewind_snapshots(&ctx.session_id, 0, 0).unwrap();
        let (_, last) = snapshots.values().next().unwrap();
        assert_eq!(
            last.after_hash.as_deref(),
            Some(crate::util::sha256_hex(b"Agent text").as_str())
        );
    }

    #[tokio::test]
    async fn whole_file_text_write_preserves_non_utf8_original() {
        use crate::tools::Tool;
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let ctx = file_ctx(&engine, &rt, project.path());
        let path = project.path().join("notes.txt");
        let before = b"caf\xe9";
        std::fs::write(&path, before).unwrap();
        // Mark the legacy text as seen, so the unread-file rule cannot mask the result.
        let read = crate::tools::files::Read
            .run(json!({"path":"notes.txt"}), &ctx)
            .await;
        assert!(!read.is_error, "{}", plain_text(&read.content));
        let write = crate::tools::files::Write
            .run(json!({"path":"notes.txt", "content":"cafe"}), &ctx)
            .await;
        assert!(write.is_error);
        assert_eq!(std::fs::read(path).unwrap(), before);
    }

    #[tokio::test]
    async fn moving_a_file_onto_its_own_path_keeps_the_file() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let ctx = file_ctx(&engine, &rt, project.path());
        let path = project.path().join("notes.txt");
        for dest in ["notes.txt", "./notes.txt"] {
            std::fs::write(&path, "Keep this line\n").unwrap();
            let patch = format!(
                "*** Begin Patch\n*** Update File: notes.txt\n*** Move to: {dest}\n*** End Patch"
            );
            let out = crate::tools::patch::run(&patch, &ctx).await;
            assert!(!out.is_error, "{}", plain_text(&out.content));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "Keep this line\n");
        }
        let out = crate::tools::patch::run("*** Begin Patch\n*** Update File: notes.txt\n*** Move to: ./notes.txt\n@@\n-Keep this line\n+New line\n*** End Patch", &ctx).await;
        assert!(!out.is_error, "{}", plain_text(&out.content));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "New line\n");
    }

    #[tokio::test]
    async fn early_fork_keeps_context_cutoffs_inside_copied_history() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        for text in ["keep this", "leave this out"] {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text(text)],
                        author: None,
                    },
                )
                .unwrap();
        }
        {
            let mut st = rt.st.lock();
            st.internal.pruned_until = 100;
            st.internal.demote_before = 101;
            st.internal.thinking_before = 102;
        }
        rt.st.lock().info.title = "Watering plan".into();
        for at in [0, 1] {
            let fork = engine.0.fork(&id, Some(at)).unwrap();
            assert_eq!(fork.title, "Branch of Watering plan");
            let (info, int) = engine.0.store.get_session(&fork.id).unwrap().unwrap();
            assert_eq!(info.last_seq, at);
            assert_eq!(
                (int.pruned_until, int.demote_before, int.thinking_before),
                (at + 1, at + 1, at + 1)
            );
        }
    }

    /// Whichever write fails, the chat is as it was: nothing cut, nothing
    /// sent, nothing in the archive, and it takes the message once it can.
    #[tokio::test]
    async fn an_edit_that_cannot_be_saved_changes_nothing() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let mut of = Vec::new();
        for text in ["plant tomatoes", "and beans"] {
            of.push(
                engine
                    .0
                    .append(
                        &rt,
                        EntryBody::User {
                            content: vec![ContentPart::text(text)],
                            author: None,
                        },
                    )
                    .unwrap(),
            );
        }
        let edit = || Request::EditMessage {
            session_id: id.clone(),
            seq: of[0].seq,
            ts: of[0].ts,
            content: vec![ContentPart::text("plant peas")],
            attachments: Vec::new(),
            client_id: Some("ab12".into()),
            voice: None,
            files: false,
        };
        let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
        for (what, event, row) in [
            ("session_queues", "INSERT", "NEW"),
            ("entries", "DELETE", "OLD"),
        ] {
            db.execute_batch(&format!(
                "CREATE TRIGGER refuse BEFORE {event} ON {what} WHEN {row}.session_id='{id}' BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;"
            ))
            .unwrap();
            assert!(engine.handle(edit(), None).await.is_err(), "{what}");
            db.execute_batch("DROP TRIGGER refuse").unwrap();
            let st = rt.st.lock();
            assert!(!st.running && !st.rewinding && st.delivering.is_empty());
            assert_eq!(st.info.last_seq, of[1].seq);
            drop(st);
            assert_eq!(engine.0.store.entries(&id, 0).unwrap().len(), 2);
            let list = engine.0.store.list_sessions(true).unwrap();
            assert_eq!(list.iter().filter(|s| s.id != id).count(), 0, "{list:?}");
            let queue = engine.0.store.queued(&id).unwrap().unwrap_or_default();
            assert!(!queue.contains("peas"), "{queue}");
        }
        engine.handle(edit(), None).await.unwrap();
        assert!(rt.st.lock().has_taken(Some(&"ab12".to_string())));
        assert!(engine.0.store.entries(&id, 0).unwrap().iter().all(|e| {
            !matches!(&e.body, EntryBody::User { content, .. } if plain_text(content).contains("tomatoes"))
        }));
    }

    #[tokio::test]
    async fn rewind_keeps_only_surviving_human_delivery_state() {
        for keep_unread in [false, true] {
            let (engine, dir, rt) = super::super::test_support::engine().await;
            let id = rt.st.lock().info.id.clone();
            let append = |text| {
                engine
                    .0
                    .append_waiting(
                        &rt,
                        Waiting::user(vec![ContentPart::text(text)], StopMarks::default()),
                    )
                    .unwrap()
            };
            let kept = append("keep this");
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            let cut = append("change course");
            assert!(cut.ts > kept.ts);
            {
                let mut st = rt.st.lock();
                if keep_unread {
                    st.sent_unread(&[kept.seq]);
                }
                st.sent_unread(&[cut.seq]);
            }
            engine.0.save(&rt);
            engine.0.rewind(&id, kept.seq, false, true, false).unwrap();
            let expected = if keep_unread { vec![kept.seq] } else { vec![] };
            let check = |rt: &Rt| {
                let st = rt.st.lock();
                assert_eq!(st.internal.unread_human, expected);
                assert_eq!(st.internal.human_at, kept.ts);
                assert_eq!(st.listening.reply_due, keep_unread);
            };
            check(&rt);
            let reopened = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
                .await
                .unwrap();
            let restored = reopened.0.rt(&id).unwrap();
            check(&restored);
            assert_eq!(append("replacement").seq, cut.seq);
            assert_eq!(rt.st.lock().internal.unread_human, expected);
        }
    }

    #[tokio::test]
    async fn a_rewind_takes_back_how_the_chat_had_ended() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let append = |text| {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text(text)],
                        author: None,
                    },
                )
                .unwrap()
        };
        let kept = append("keep this");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let cut = append("this one failed");
        assert!(cut.ts > kept.ts);
        {
            let info = &mut rt.st.lock().info;
            info.status = SessionStatus::Error;
            info.now.stopped = "Model can't be reached".into();
            info.now.helps = "Try again".into();
            info.now.needs = [kept.ts, cut.ts]
                .map(|since| tessera_proto::ChatNeed {
                    kind: "login".into(),
                    what: "Sign in".into(),
                    since,
                })
                .into();
        }
        engine.0.rewind(&id, kept.seq, false, true, false).unwrap();
        let info = rt.st.lock().info.clone();
        assert_eq!(info.status, SessionStatus::Idle);
        assert!(info.now.stopped.is_empty() && info.now.helps.is_empty());
        // A card that is still in the chat still waits for them.
        assert_eq!(info.now.needs.len(), 1);
        assert_eq!(info.now.needs[0].since, kept.ts);
    }

    #[tokio::test]
    async fn rewind_revision_survives_sequence_reuse_and_restart() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        for text in ["kept one", "kept two", "removed one", "removed two"] {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text(text)],
                        author: None,
                    },
                )
                .unwrap();
        }
        let before = engine.0.snapshot(&id, 0).unwrap();
        assert_eq!(before.history_revision, 0);
        engine.0.rewind(&id, 2, false, true, false).unwrap();
        for text in ["replacement one", "replacement two", "new tail"] {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text(text)],
                        author: None,
                    },
                )
                .unwrap();
        }
        let incremental = engine.0.snapshot(&id, before.info.last_seq).unwrap();
        assert!(incremental.info.last_seq > before.info.last_seq);
        assert_eq!(incremental.history_revision, 1);
        assert_eq!(
            incremental.entries.len(),
            1,
            "a tail alone cannot repair reused seqs"
        );
        let reopened = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        assert_eq!(reopened.0.snapshot(&id, 0).unwrap().history_revision, 1);
        let mut legacy = serde_json::to_value(before).unwrap();
        legacy.as_object_mut().unwrap().remove("history_revision");
        assert_eq!(
            serde_json::from_value::<SessionSnapshot>(legacy)
                .unwrap()
                .history_revision,
            0
        );
    }
}

#[cfg(all(test, unix))]
mod object_read_tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn rewind_skips_a_swapped_protected_target_without_reading_or_restoring_it() {
        use std::os::unix::fs::symlink;
        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        let path = project.path().join("selected.txt");
        let protected = home.path().join("protected.txt");
        std::fs::write(&path, b"ordinary last edit").unwrap();
        std::fs::write(&protected, b"protected rewind sentinel").unwrap();
        let name = path.to_string_lossy().into_owned();
        let snapshot = |bytes: &[u8], after: &[u8]| FileSnapshot {
            id: 0,
            session_id: rt.st.lock().info.id.clone(),
            seq: 0,
            path: name.clone(),
            content: Some(bytes.to_vec()),
            after_hash: Some(crate::util::sha256_hex(after)),
        };
        let snaps = BTreeMap::from([(
            name.clone(),
            (
                snapshot(b"ordinary before edit", b"protected rewind sentinel"),
                snapshot(b"ordinary before edit", b"protected rewind sentinel"),
            ),
        )]);
        std::fs::remove_file(&path).unwrap();
        symlink(&protected, &path).unwrap();
        let mut res = RewindResult {
            session: rt.st.lock().info.clone(),
            to_seq: 0,
            dry_run: false,
            restored: Vec::new(),
            deleted: Vec::new(),
            skipped: Vec::new(),
            not_undone: Vec::new(),
            notes: Vec::new(),
            removed_entries: 0,
            branch: None,
        };
        engine
            .0
            .restore_files(&snaps, false, &str::to_string, &mut res);
        assert!(res.restored.is_empty());
        assert_eq!(res.skipped.len(), 1);
        assert_eq!(
            std::fs::read(protected).unwrap(),
            b"protected rewind sentinel"
        );
        // Ordinary binary restore still uses exact bytes rather than text.
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"current\0binary").unwrap();
        let snaps = BTreeMap::from([(
            name.clone(),
            (
                snapshot(b"old\0binary", b"current\0binary"),
                snapshot(b"old\0binary", b"current\0binary"),
            ),
        )]);
        engine
            .0
            .restore_files(&snaps, false, &str::to_string, &mut res);
        assert_eq!(std::fs::read(path).unwrap(), b"old\0binary");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_edit_snapshot_hashes_never_read_swapped_protected_files() {
        use std::os::unix::fs::symlink;
        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        let sid = rt.st.lock().info.id.clone();
        let path = project.path().join("edited.txt");
        let protected = home.path().join("protected.txt");
        std::fs::write(&path, b"ordinary").unwrap();
        std::fs::write(&protected, b"protected hash sentinel").unwrap();
        engine
            .0
            .store
            .snapshot_file(&sid, 0, &path.to_string_lossy(), Some(b"before"))
            .unwrap();
        std::fs::remove_file(&path).unwrap();
        symlink(&protected, &path).unwrap();
        engine.0.seal_snapshots(&sid, 0).unwrap();
        assert_eq!(
            engine.0.store.open_snapshots(&sid, 0).unwrap().len(),
            1,
            "unsafe path got hashed"
        );
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"ordinary").unwrap();
        engine.0.seal_snapshots(&sid, 0).unwrap();
        assert!(engine.0.store.open_snapshots(&sid, 0).unwrap().is_empty());
    }
}
