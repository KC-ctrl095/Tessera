//! Queue admission is durable before acknowledgement. Selected messages stay
//! in `delivering` until their history entry and queue removal commit together.
use super::*;
use serde::{Deserialize, Serialize};

/// Sent again at the latest when the network is back: the newest are enough.
const RECENT_IDS: usize = 64;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Snapshot {
    now: Vec<Waiting>,
    steer: Vec<Waiting>,
    followups: Vec<Waiting>,
    delivering: Vec<(Queue, Waiting)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recent_waiting_sends: Vec<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recent_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next_turn_stops: Option<StopMarks>,
}

/// Whether a stored queue has a message on its way into the history (`or_waits`:
/// or any that waits).
pub(super) fn delivering(stored: &str, or_waits: bool) -> bool {
    serde_json::from_str::<Snapshot>(stored).is_ok_and(|s| {
        let waits = !(s.now.is_empty() && s.steer.is_empty() && s.followups.is_empty());
        !s.delivering.is_empty() || or_waits && waits
    })
}

impl Snapshot {
    fn of(st: &RtState) -> Self {
        Self {
            now: st.send_now.clone(),
            steer: st.steer.clone(),
            followups: st.followups.clone(),
            delivering: st.delivering.clone(),
            recent_waiting_sends: st.recent_waiting_sends.clone(),
            recent_ids: st.recent_ids.clone(),
            next_turn_stops: st.next_turn_stops.clone(),
        }
    }
    fn restore(self, st: &mut RtState) {
        st.send_now = self.now;
        st.steer = self.steer;
        st.followups = self.followups;
        st.delivering = self.delivering;
        st.recent_waiting_sends = self.recent_waiting_sends;
        st.recent_ids = self.recent_ids;
        st.next_turn_stops = self.next_turn_stops;
    }
}

impl RtState {
    /// The chat took this message already: a client that never got the
    /// answer sends it again. Also true once it was read or taken back.
    pub(super) fn has_taken(&self, client_id: Option<&String>) -> bool {
        client_id.is_some_and(|id| self.recent_ids.contains(id))
    }

    pub(super) fn record_id(&mut self, client_id: Option<&String>) {
        if let Some(id) = client_id {
            let over = (self.recent_ids.len() + 1).saturating_sub(RECENT_IDS);
            self.recent_ids.drain(..over);
            self.recent_ids.push(id.clone());
        }
    }

    pub(super) fn record_waiting_send(&mut self, sent_at: u64) -> Option<usize> {
        let since = sent_at.saturating_sub(60_000);
        self.recent_waiting_sends
            .retain(|&ts| (since..=sent_at).contains(&ts));
        self.recent_waiting_sends.push(sent_at);
        let count = self.recent_waiting_sends.len();
        (count >= 3).then_some(count)
    }

    pub(super) fn has_admitted(&self, q: Queue) -> bool {
        let list = match q {
            Queue::Now => &self.send_now,
            Queue::Steer => &self.steer,
            Queue::FollowUp => &self.followups,
        };
        list.iter().any(|w| w.stops == self.turn_stops)
    }

    pub(super) fn take_one(&mut self, q: Queue) -> Option<Waiting> {
        if self
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return None;
        }
        let marks = self.turn_stops.clone();
        self.take_admitted(q, &marks, true).pop()
    }
    /// The next message of a chat whose turn hasn't begun: it brings the
    /// Stops it was accepted under.
    pub(super) fn take_next(&mut self) -> Option<Waiting> {
        let mut all = (self.send_now.iter())
            .chain(&self.steer)
            .chain(&self.followups);
        let marks = all.next()?.stops.clone();
        self.turn_stops = marks.clone();
        self.next_turn_stops = Some(marks);
        [Queue::Now, Queue::Steer, Queue::FollowUp]
            .into_iter()
            .find_map(|q| self.take_one(q))
    }
    pub(super) fn take_queue(&mut self, q: Queue) -> Vec<Waiting> {
        if self
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Vec::new();
        }
        let marks = self.turn_stops.clone();
        self.take_admitted(q, &marks, false)
    }

    /// Automatic delivery never borrows another item's newer authority.
    /// A retained pre-Stop message needs an explicit send from its card.
    pub(super) fn take_admitted(&mut self, q: Queue, marks: &StopMarks, one: bool) -> Vec<Waiting> {
        let mut rows = Vec::new();
        let list = self.queue(q);
        let mut i = 0;
        while i < list.len() {
            if list[i].stops == *marks {
                rows.push(list.remove(i));
                if one {
                    break;
                }
            } else {
                i += 1;
            }
        }
        self.delivering.extend(rows.iter().cloned().map(|w| (q, w)));
        rows
    }
}

/// The upload code puts an image's disk note immediately after its picture.
/// Other clients send pictures directly, without a note. An image that the
/// model cannot read is only a note, and still counts as a file.
fn attachment_parts(content: &[ContentPart]) -> impl Iterator<Item = &[ContentPart]> {
    let mut left = content;
    std::iter::from_fn(move || {
        while let Some((part, rest)) = left.split_first() {
            let parts = left;
            left = rest;
            match part {
                ContentPart::Image { .. } => {
                    if let Some((ContentPart::Text { text }, tail)) = rest.split_first()
                        && text.starts_with("[Attached image: ")
                        && !text.contains("\n(Not shown to the model:")
                    {
                        left = tail;
                        return Some(&parts[..2]);
                    }
                    return Some(&parts[..1]);
                }
                ContentPart::Text { text }
                    if text.starts_with("[Attached ") && !text.starts_with(BY_NAME) =>
                {
                    return Some(&parts[..1]);
                }
                _ => {}
            }
        }
        None
    })
}

/// What was picked with "@" while the message was written: this line, then one for each name in the text with what
/// it stands for ("@Shopping list: note nt_…"). No attachment: it goes with the words.
const BY_NAME: &str = "[Attached by name]\n";

/// Of the names that came with a message, the ones that are still in its text.
fn names_in(content: &[ContentPart], text: &str) -> Option<ContentPart> {
    let names = content.iter().find_map(|p| match p {
        ContentPart::Text { text } => text.strip_prefix(BY_NAME),
        ContentPart::Image { .. } => None,
    })?;
    let left: Vec<&str> = names
        .lines()
        .filter(|l| {
            l.rsplit_once(": ")
                .is_some_and(|(name, _)| text.contains(name))
        })
        .collect();
    (!left.is_empty()).then(|| ContentPart::text(format!("{BY_NAME}{}", left.join("\n"))))
}

/// The words of a message, without what the app or the server said about what is attached.
pub(super) fn typed_text(content: &[ContentPart]) -> String {
    content
        .iter()
        .filter_map(|p| match p {
            ContentPart::Text { text } if !text.starts_with("[Attached ") => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn queued_messages(st: &RtState) -> Vec<QueuedMessage> {
    user_queue(st)
        .map(|(q, _, w)| QueuedMessage {
            client_id: w.client_id.clone(),
            text: typed_text(&w.content),
            steer: q == Queue::Steer,
            interrupt: q == Queue::Now,
            attachments: attachment_parts(&w.content).count() as u32,
            edit_id: Some(w.id.clone()),
        })
        .collect()
}

/// Checked only on explicit reads/edits, not whenever the queue is broadcast.
fn attachment_revision(w: &Waiting) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    for part in &w.content {
        std::mem::discriminant(part).hash(&mut hash);
        match part {
            ContentPart::Text { text } => text.hash(&mut hash),
            ContentPart::Image { mime, data } => {
                (mime, data.text().unwrap_or_default()).hash(&mut hash)
            }
        }
    }
    format!("{:016x}", hash.finish())
}

fn file_note(parts: &[ContentPart]) -> Option<(&str, Option<&str>, &str)> {
    let ContentPart::Text { text } = parts.last()? else {
        return None;
    };
    let (head, body) = text.split_once('\n').unwrap_or((text, ""));
    let head = head
        .strip_prefix("[Attached file: ")
        .or_else(|| head.strip_prefix("[Attached image: "))?;
    let head = head.strip_suffix(']')?;
    let (desc, path) = head
        .rsplit_once(" · saved at ")
        .map_or((head, None), |(d, p)| (d, Some(p)));
    let (name, _) = desc.rsplit_once(" · ")?;
    Some((name, path, body))
}

/// What a message says where a chat is named or listed. The notes about files
/// are for the model: the typed words count, else a big paste (it travels as a
/// file), else what came with it (then the second value is true).
pub(super) fn said(content: &[ContentPart]) -> (String, bool) {
    let written = written(content);
    let mut names: Vec<&str> = content.iter().filter_map(came_with).collect();
    // One that came without a note of its name.
    let noted = names.iter().filter(|name| **name == PHOTO).count();
    let pictures = content
        .iter()
        .filter(|p| matches!(p, ContentPart::Image { .. }));
    names.extend(pictures.skip(noted).map(|_| PHOTO));
    if !written.trim().is_empty() || names.is_empty() {
        let typed = typed_text(content);
        return (
            if typed.trim().is_empty() {
                written
            } else {
                typed
            },
            false,
        );
    }
    let named = match names[..] {
        [one] => one.to_string(),
        _ if names.iter().all(|name| *name == PHOTO) => format!("{} photos", names.len()),
        [one, two] => format!("{one}, {two}"),
        _ => format!("{} and {} more", names[0], names.len() - 1),
    };
    (named, true)
}

/// A camera's name for a picture says nothing to anyone.
const PHOTO: &str = "Photo";

/// What a picture or a file is called that came with a message.
fn came_with(part: &ContentPart) -> Option<&str> {
    let (name, _, _) = file_note(std::slice::from_ref(part))?;
    let ContentPart::Text { text } = part else {
        return None;
    };
    if words_of(part).is_some() {
        None
    } else if text.starts_with("[Attached image: ") {
        Some(PHOTO)
    } else {
        Some(name)
    }
}

/// Every word somebody put into a message, typed or pasted.
pub(super) fn written(content: &[ContentPart]) -> String {
    let words: Vec<&str> = content.iter().filter_map(words_of).collect();
    words.join("\n")
}

/// The words in one part of a message: typed, or a big paste. None in what
/// is said about its files.
pub(crate) fn words_of(part: &ContentPart) -> Option<&str> {
    let ContentPart::Text { text } = part else {
        return None;
    };
    match file_note(std::slice::from_ref(part)) {
        None => Some(text),
        Some((name, _, body)) => inline_text(body).filter(|_| name.starts_with("Pasted text")),
    }
}

/// What the file is called whose note this is.
pub(crate) fn name_of(part: &ContentPart) -> Option<&str> {
    file_note(std::slice::from_ref(part)).map(|(name, _, _)| name)
}

/// The files that came with a message: what each is called, and where it is.
pub(crate) fn files_of(content: &[ContentPart]) -> impl Iterator<Item = (&str, &str)> {
    content.iter().filter_map(|part| {
        let (name, path, _) = file_note(std::slice::from_ref(part))?;
        words_of(part).is_none().then_some((name, path?))
    })
}

/// A small text file stands in its note as it is.
fn inline_text(body: &str) -> Option<&str> {
    body.strip_prefix("```\n")?.strip_suffix("\n```")
}

fn queued_file_size(parts: &[ContentPart], uploads: &Path) -> usize {
    if let ContentPart::Image { data, .. } = &parts[0] {
        let data = data.text().unwrap_or_default();
        let data = data.trim();
        return data.len().saturating_mul(3).div_ceil(4).saturating_sub(
            data.bytes()
                .rev()
                .take(2)
                .take_while(|&b| b == b'=')
                .count(),
        );
    }
    if let Some((_, path, body)) = file_note(parts) {
        if let Some(path) = path {
            // A note can also be typed by a user. Never inspect a path outside
            // this chat's uploads or follow a symlink from a note.
            let path = Path::new(path);
            if path
                .file_name()
                .is_some_and(|name| uploads.join(name) == path)
                && let Ok(meta) = std::fs::symlink_metadata(path)
                && meta.is_file()
            {
                return usize::try_from(meta.len()).unwrap_or(usize::MAX);
            }
        } else if let Some(inline) = inline_text(body) {
            return inline.len();
        }
    }
    // Unavailable legacy uploads must not make extra space under the limit.
    MAX_FILE_ATTACHMENT_BYTES
}

impl Inner {
    pub(super) fn get_queued_attachments(
        &self,
        session_id: &str,
        id: &str,
    ) -> Result<QueuedAttachments, ApiError> {
        let rt = self.rt(session_id)?;
        let st = rt.st.lock();
        let (_, _, w) = user_queue(&st)
            .find(|(q, _, w)| *q != Queue::Now && w.id == id)
            .ok_or_else(no_longer_queued)?;
        let uploads = self.paths.uploads_dir().join(session_id);
        let text = typed_text(&w.content);
        let mut preview_budget =
            MAX_SERIALIZED_REQUEST_BYTES.saturating_sub(text.len().saturating_mul(6));
        let files = attachment_parts(&w.content)
            .enumerate()
            .map(|(i, parts)| {
                let (fallback, image) = match &parts[0] {
                    ContentPart::Image { mime, data }
                        if matches!(
                            mime.as_str(),
                            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                        ) =>
                    {
                        let image = data
                            .len()
                            .checked_add(64)
                            .filter(|&n| n <= preview_budget)
                            .map(|n| {
                                preview_budget -= n;
                                parts[0].clone()
                            });
                        (format!("Picture {}", i + 1), image)
                    }
                    ContentPart::Image { .. } => (format!("Picture {}", i + 1), None),
                    _ => (format!("File {}", i + 1), None),
                };
                QueuedAttachment {
                    name: file_note(parts)
                        .map_or(fallback, |(name, _, _)| name.chars().take(120).collect()),
                    size: queued_file_size(parts, &uploads) as u64,
                    image,
                }
            })
            .collect();
        Ok(QueuedAttachments {
            revision: attachment_revision(w),
            text,
            files,
        })
    }

    pub(super) fn edit_queued(
        &self,
        session_id: &str,
        index: u32,
        text: String,
        edit: Option<QueuedAttachmentEdit>,
    ) -> Result<(), ApiError> {
        self.edit_queued_before_commit(session_id, index, text, edit, || {})
    }

    fn edit_queued_before_commit(
        &self,
        session_id: &str,
        index: u32,
        text: String,
        edit: Option<QueuedAttachmentEdit>,
        before_commit: impl FnOnce(),
    ) -> Result<(), ApiError> {
        let rt = self.rt(session_id)?;
        let changed = || bad("This queued message changed. Close the editor and open it again.");
        let locate = |st: &RtState, edit: Option<&QueuedAttachmentEdit>| {
            if let Some(edit) = edit {
                let (q, i, w) = user_queue(st)
                    .find(|(q, _, w)| *q != Queue::Now && w.id == edit.id)
                    .ok_or_else(no_longer_queued)?;
                if attachment_revision(w) != edit.revision {
                    return Err(changed());
                }
                Ok((q, i))
            } else {
                queued_target(st, index, None).ok_or_else(no_longer_queued)
            }
        };
        let (kept, names, private, original_id) = {
            let mut st = rt.st.lock();
            self.check_bot_chat(&st)?;
            st.check_not_rewinding()?;
            let (q, i) = locate(&st, edit.as_ref())?;
            let w = &st.queue(q)[i];
            let parts: Vec<_> = attachment_parts(&w.content).collect();
            let kept: Vec<Vec<ContentPart>> = if let Some(edit) = &edit {
                if edit.keep.windows(2).any(|p| p[0] >= p[1]) {
                    return Err(bad("Attachment slots must be listed once in order."));
                }
                edit.keep
                    .iter()
                    .map(|&i| {
                        parts
                            .get(i as usize)
                            .map(|p| p.to_vec())
                            .ok_or_else(changed)
                    })
                    .collect::<Result<_, _>>()?
            } else {
                parts.into_iter().map(<[_]>::to_vec).collect()
            };
            let id = w.id.clone();
            (kept, names_in(&w.content, &text), st.info.private, id)
        };
        let mut fresh: Vec<_> = (!text.trim().is_empty())
            .then(|| ContentPart::text(text.trim()))
            .into_iter()
            .collect();
        let mut edit = edit;
        let mut uploads = if let Some(edit) = &mut edit
            && !edit.add.is_empty()
        {
            let uploads = self.paths.uploads_dir().join(session_id);
            let bytes = kept
                .iter()
                .map(|p| queued_file_size(p, &uploads))
                .fold(0usize, usize::saturating_add);
            self.stage_attachments(
                session_id,
                &mut fresh,
                std::mem::take(&mut edit.add),
                (kept.len(), bytes),
            )?
        } else {
            Default::default()
        };
        if fresh.is_empty() && kept.is_empty() {
            return Err(bad("the message is empty; remove it instead"));
        }
        let typed = usize::from(!text.trim().is_empty());
        before_commit();
        let (captured, user) = {
            let mut st = rt.st.lock();
            self.check_bot_chat(&st)?;
            st.check_not_rewinding()?;
            let (q, i) = locate(&st, edit.as_ref())?;
            if st.queue(q)[i].id != original_id {
                return Err(changed());
            }
            let user = self.secret_user(&st);
            let vault = self.auth.stage();
            let captured = self.capture_with(&vault.shadow, &mut fresh, private, &user);
            let content = fresh[..typed]
                .iter()
                .cloned()
                .chain(names)
                .chain(kept.into_iter().flatten())
                .chain(fresh[typed..].iter().cloned())
                .collect();
            let content = if private {
                snapshot::checked_private_content(content)?
            } else {
                content
            };
            // Never touch the live vault until the queue write has succeeded.
            // If the vault itself refuses its atomic write, restore the queue.
            self.update_queue_then(
                &mut st,
                |st| {
                    uploads.publish()?;
                    st.queue(q)[i].content = content;
                    Ok(((), vault))
                },
                |vault| vault.commit().map_err(internal),
            )?;
            uploads.commit(self, session_id);
            self.queue_changed(&st);
            (captured, user)
        };
        let notes = captured.finish(self, &user);
        self.grant_mentioned_notes(session_id, &fresh);
        self.post_notes(session_id, notes);
        Ok(())
    }
}

impl Inner {
    pub(super) fn restore_queue(&self, st: &mut RtState) -> Result<()> {
        if let Some(data) = self.store.queued(&st.info.id)? {
            let snapshot: Snapshot = serde_json::from_str(&data)?;
            snapshot.restore(st);
            // A crash between selecting a message and appending it leaves it
            // first in its original queue, never both queued and in history.
            let mut first = Snapshot::default();
            for (q, w) in std::mem::take(&mut st.delivering) {
                match q {
                    Queue::Now => first.now.push(w),
                    Queue::Steer => first.steer.push(w),
                    Queue::FollowUp => first.followups.push(w),
                }
            }
            st.send_now.splice(0..0, first.now);
            st.steer.splice(0..0, first.steer);
            st.followups.splice(0..0, first.followups);
            // What waits again after a restart gives way to it as before.
            if st.steer.iter().any(|w| w.author.is_none()) {
                st.user_spoke();
            }
        }
        Ok(())
    }

    pub(super) fn persist_queue(&self, st: &RtState) -> Result<()> {
        if st.info.private {
            return Ok(());
        }
        self.store
            .put_queued(&st.info.id, &serde_json::to_string(&Snapshot::of(st))?)
    }

    /// Rejected writes restore admission state instead of executing work the
    /// sender was told did not enter the queue.
    pub(super) fn update_queue<T>(
        &self,
        st: &mut RtState,
        edit: impl FnOnce(&mut RtState) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        self.update_queue_then(st, |st| Ok((edit(st)?, ())), |()| Ok(()))
    }

    /// Another order among those that wait for the same moment. It changes
    /// nothing else: each keeps the Stops it was accepted under.
    pub(super) fn move_queued(
        &self,
        session_id: &str,
        id: &str,
        before: Option<&str>,
    ) -> Result<(), ApiError> {
        let rt = self.rt(session_id)?;
        let mut st = rt.st.lock();
        self.update_queue(&mut st, |st| {
            let (list, from) = queued_target(st, 0, Some(id)).ok_or_else(no_longer_queued)?;
            let moved = st.queue(list).remove(from);
            let to = match before {
                None => st.queue(list).len(),
                Some(id) => queued_target(st, 0, Some(id))
                    .filter(|(other, _)| *other == list)
                    .map(|(_, i)| i)
                    .ok_or_else(no_longer_queued)?,
            };
            st.queue(list).insert(to, moved);
            Ok(())
        })?;
        self.queue_changed(&st);
        Ok(())
    }

    /// [`update_queue`](Self::update_queue) with something staged beside the
    /// edit that is written only once the queue write has succeeded (the
    /// vault a typed key was put in): `saved` writes it. If that fails, the
    /// queue is as it was, in memory and on disk.
    pub(super) fn update_queue_then<T, S>(
        &self,
        st: &mut RtState,
        edit: impl FnOnce(&mut RtState) -> Result<(T, S), ApiError>,
        saved: impl FnOnce(S) -> Result<(), ApiError>,
    ) -> Result<T, ApiError> {
        let before = Snapshot::of(st);
        let running = st.running;
        let mut written = false;
        let result = edit(st).and_then(|(value, staged)| {
            self.persist_queue(st).map_err(internal)?;
            written = true;
            saved(staged)?;
            Ok(value)
        });
        if result.is_err() {
            before.restore(st);
            st.running = running;
            if written && let Err(rollback) = self.persist_queue(st) {
                tracing::error!(
                    "Could not restore the queue after a failed vault write: {rollback}"
                );
            }
        }
        result
    }

    /// Admit first. Read now in a chat ends only what the model is writing
    /// (`admit_message`); in a room or a scheduled run it uses the same turn
    /// token as Stop, but answers no cards and clears no independent work.
    pub(super) fn update_delivery(
        &self,
        st: &mut RtState,
        delivery: Delivery,
        item: impl FnOnce(&mut RtState) -> Result<Option<Waiting>, ApiError>,
    ) -> Result<Option<Waiting>, ApiError> {
        self.update_delivery_then(st, delivery, |st| Ok((item(st)?, ())), |()| Ok(()))
    }

    /// [`update_delivery`](Self::update_delivery) for a message that brings
    /// something staged (see [`update_queue_then`](Self::update_queue_then)):
    /// it is written after the queue and before a turn is stopped for the
    /// message, so a refused send saves nothing and stops nothing.
    pub(super) fn update_delivery_then<S>(
        &self,
        st: &mut RtState,
        mut delivery: Delivery,
        item: impl FnOnce(&mut RtState) -> Result<(Option<Waiting>, S), ApiError>,
        saved: impl FnOnce(S) -> Result<(), ApiError>,
    ) -> Result<Option<Waiting>, ApiError> {
        let mut interrupt = delivery == Delivery::Interrupt
            && !super::listening::spoken_to(&st.info)
            && st.running
            && st.depth == 0
            && st.bot_depth == 0
            && st.cancel.is_some();
        // Hold across admission and cancellation so a just-opened approval
        // cannot slip between the check and the stop.
        let approvals = interrupt.then(|| self.approvals.lock());
        if interrupt
            && (st.stop_turn_requires_all()
                || approvals
                    .as_ref()
                    .is_some_and(|all| all.values().any(|p| p.acting_on == st.info.id)))
        {
            // Without that stop, the next step is the soonest there is.
            delivery = Delivery::Steer;
            interrupt = false;
        }
        let start = self.update_queue_then(
            st,
            |st| {
                let (item, staged) = item(st)?;
                let start = item.and_then(|w| admit_message(st, w, delivery));
                if let Some(w) = &start {
                    st.delivering.push((Queue::Now, w.clone()));
                    st.next_turn_stops = Some(w.stops.clone());
                }
                Ok((start, staged))
            },
            saved,
        )?;
        if interrupt {
            st.cancel_turn();
        }
        Ok(start)
    }

    pub(super) fn append_waiting(&self, rt: &Rt, w: Waiting) -> Result<Entry> {
        self.append_waiting_with_note(rt, w, true)
            .map(|(entry, _)| entry)
    }

    pub(super) fn append_waiting_with_note(
        &self,
        rt: &Rt,
        mut w: Waiting,
        include_burst: bool,
    ) -> Result<(Entry, Option<String>)> {
        let (id, entry, note) = {
            let mut st = rt.st.lock();
            anyhow::ensure!(!st.rewinding, "The chat is being rewound.");
            let before = Snapshot::of(&st);
            let queue = st
                .delivering
                .iter()
                .find_map(|(q, pending)| (pending.id == w.id).then_some(*q));
            st.delivering.retain(|(_, pending)| pending.id != w.id);
            let data = serde_json::to_string(&Snapshot::of(&st))?;
            let id = st.info.id.clone();
            self.report_content(&id, &mut w);
            let human = w.author.is_none();
            // The count was fixed when this message entered the queue. Save
            // the note with this input so replay never changes an old prefix.
            let note = w
                .burst_count
                .filter(|_| include_burst)
                .map(super::live_feedback::burst);
            let room_voice = w.author.as_deref() == Some(super::voice_link::ROOM_VOICE);
            let unread = human
                && matches!(queue, Some(Queue::Steer | Queue::FollowUp))
                && self.runs_claude_code(&st)
                && !is_room(&st.info);
            let delivery = human.then(|| {
                let (info, internal, _) = Self::capture_snapshot(&mut st);
                (info, internal, unread)
            });
            let entry = match self.store.append_delivery(
                &id,
                EntryBody::User {
                    content: w.content,
                    author: w.author,
                },
                Some(&data),
                w.client_id,
                note.as_ref().map(|text| EntryBody::User {
                    content: vec![ContentPart::text(text.clone())],
                    author: Some("harness".into()),
                }),
                delivery,
            ) {
                Ok(entry) => entry,
                Err(e) => {
                    before.restore(&mut st);
                    return Err(e);
                }
            };
            // The owner's message can also steer a report turn already in
            // progress. Lift the handoff cap only once delivery succeeds.
            if human && st.info.kind != SessionKind::Subagent && st.bot_depth == 0 {
                st.internal.delegated_recall = None;
            }
            if human {
                st.internal.record_delivery(&entry, unread);
                if unread {
                    st.listening.reply_due = true;
                }
            }
            if (human || room_voice)
                && (st.internal.turn_human.is_none() || queue == Some(Queue::FollowUp))
            {
                st.voice_turn = w.voice;
                if human {
                    st.internal.turn_human = Some((entry.seq, w.voice));
                }
            }
            (id, entry, note)
        };
        self.record_entry(rt, id, entry).map(|entry| (entry, note))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restart_at_each_queue_commit_recovers_the_entry_and_delivery_together() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let mut provider = engine
            .0
            .providers
            .configs()
            .into_iter()
            .find(|p| p.id == "fixture")
            .unwrap();
        provider.kind = ProviderKind::ClaudeCode;
        engine.0.providers.upsert(provider);
        let mut rows = {
            let mut st = rt.st.lock();
            for text in ["one", "two"] {
                st.steer.push(Waiting::user(
                    vec![ContentPart::text(text)],
                    StopMarks::default(),
                ));
            }
            let rows = st.take_queue(Queue::Steer);
            engine.0.persist_queue(&st).unwrap();
            rows.into_iter()
        };
        let mut expected = Vec::new();
        let mut at = 0;
        loop {
            let reopened = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
                .await
                .unwrap();
            let restored = reopened.0.rt(&id).unwrap();
            let st = restored.st.lock();
            assert_eq!(st.steer.len(), rows.len());
            assert_eq!(
                reopened.0.store.entries(&id, 0).unwrap().len(),
                expected.len()
            );
            assert_eq!(st.internal.unread_human, expected);
            assert_eq!(st.internal.human_at, at);
            drop(st);
            let Some(w) = rows.next() else { break };
            let (e, _) = engine.0.append_waiting_with_note(&rt, w, false).unwrap();
            expected.push(e.seq);
            at = e.ts;
        }
    }

    #[tokio::test]
    async fn queued_burst_survives_restart_and_a_long_wait() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        for text in ["one", "two", "three"] {
            engine
                .0
                .send(
                    &sid,
                    vec![ContentPart::text(text)],
                    Delivery::FollowUp,
                    Vec::new(),
                    false,
                    None,
                )
                .unwrap();
        }
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let rt = restarted.0.rt(&sid).unwrap();
        let rows = {
            let mut st = rt.st.lock();
            assert_eq!(st.recent_waiting_sends.len(), 3);
            let now = st.recent_waiting_sends[2];
            assert_eq!(st.record_waiting_send(now + 60_001), None);
            st.take_queue(Queue::FollowUp)
        };
        let notes: Vec<_> = rows
            .into_iter()
            .map(|w| {
                restarted
                    .0
                    .append_waiting_with_note(&rt, w, true)
                    .unwrap()
                    .1
            })
            .collect();
        assert_eq!(&notes[..2], &[None, None]);
        assert_eq!(notes[2], Some(super::super::live_feedback::burst(3)));
    }

    #[tokio::test]
    async fn steering_admission_never_cancels_running_work() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.running = true;
        let cancel = CancellationToken::new();
        st.cancel = Some(cancel.clone());
        engine.0.store.delete_session(&st.info.id).unwrap();
        assert!(
            engine
                .0
                .update_queue(&mut st, |st| {
                    st.next_turn_stops = Some(StopMarks {
                        here: 9,
                        ..Default::default()
                    });
                    Ok(admit_message(
                        st,
                        Waiting::user(vec![ContentPart::text("rejected")], StopMarks::default()),
                        Delivery::Steer,
                    ))
                })
                .is_err()
        );
        assert!(!cancel.is_cancelled());
        assert!(st.steer.is_empty());
        assert!(st.next_turn_stops.is_none());
        engine.0.store.put_session(&st.info, &st.internal).unwrap();
        engine
            .0
            .update_queue(&mut st, |st| {
                Ok(admit_message(
                    st,
                    Waiting::user(vec![ContentPart::text("accepted")], StopMarks::default()),
                    Delivery::Steer,
                ))
            })
            .unwrap();
        assert!(!cancel.is_cancelled());
        assert_eq!(st.steer.len(), 1);
    }

    /// Where nobody speaks to a working agent (a scheduled run here), Send
    /// now still stops the turn, unless that would stop more than the turn.
    #[tokio::test]
    async fn send_now_waits_when_turn_work_cannot_be_stopped_separately() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.info.kind = SessionKind::Job;
        st.running = true;
        let cancel = st.install_cancel();
        for claude in [false, true] {
            st.claude_coupled_work = claude;
            st.foreground_helper_batches = usize::from(!claude);
            engine
                .0
                .update_delivery(&mut st, Delivery::Interrupt, |_| {
                    Ok(Some(Waiting::user(
                        vec![ContentPart::text("Send now")],
                        StopMarks::default(),
                    )))
                })
                .unwrap();
        }
        assert!(!cancel.is_cancelled());
        assert!(st.send_now.is_empty() && st.followups.is_empty());
        assert_eq!(st.steer.len(), 2, "at the next step, not after the turn");
    }

    #[tokio::test]
    async fn failed_send_now_admission_never_cancels_the_turn() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.info.kind = SessionKind::Job;
        st.running = true;
        let cancel = st.install_cancel();
        engine.0.store.delete_session(&st.info.id).unwrap();
        let send = |_: &mut RtState| {
            Ok(Some(Waiting::user(
                vec![ContentPart::text("Send now")],
                StopMarks::default(),
            )))
        };
        assert!(
            engine
                .0
                .update_delivery(&mut st, Delivery::Interrupt, send)
                .is_err()
        );
        assert!(st.send_now.is_empty());
        assert!(!cancel.is_cancelled());
        engine.0.store.put_session(&st.info, &st.internal).unwrap();
        engine
            .0
            .update_delivery(&mut st, Delivery::Interrupt, send)
            .unwrap();
        assert_eq!(st.send_now.len(), 1);
        assert!(cancel.is_cancelled());
    }

    /// In a chat no message stops the turn, whatever the turn is doing: it
    /// goes in with the others, and only it is urgent. Asking for it once
    /// more changes nothing but that, and tells the devices.
    #[tokio::test]
    async fn read_now_in_a_chat_stops_nothing_and_keeps_the_order() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let cancel = {
            let mut st = rt.st.lock();
            st.running = true;
            st.install_cancel()
        };
        for (text, delivery) in [("first", Delivery::Steer), ("second", Delivery::Interrupt)] {
            engine
                .0
                .send(
                    &id,
                    vec![ContentPart::text(text)],
                    delivery,
                    vec![],
                    false,
                    None,
                )
                .unwrap();
        }
        {
            let st = rt.st.lock();
            assert!(st.cuts_in(true), "the second is urgent");
            let waits = queued_messages(&st);
            assert_eq!(
                waits
                    .iter()
                    .map(|q| (q.text.as_str(), q.steer, q.interrupt))
                    .collect::<Vec<_>>(),
                [("first", true, false), ("second", true, false)]
            );
        }
        // Taken back, nothing is urgent any more; then the first one is.
        let row = |i: usize| queued_messages(&rt.st.lock())[i].edit_id.clone();
        let (first, second) = (row(0), row(1));
        engine
            .handle(
                Request::Dequeue {
                    session_id: id.clone(),
                    index: 1,
                    id: second,
                },
                None,
            )
            .await
            .unwrap();
        assert!(!rt.st.lock().cuts_in(true) && rt.st.lock().cuts_in(false));
        let mut events = engine.subscribe();
        engine
            .handle(
                Request::InterruptQueued {
                    session_id: id.clone(),
                    index: 0,
                    id: first,
                },
                None,
            )
            .await
            .unwrap();
        assert!(rt.st.lock().cuts_in(true));
        assert!(
            matches!(events.try_recv(), Ok(Event::QueueChanged { session_id, .. }) if session_id == id)
        );
        assert!(!cancel.is_cancelled());
        assert!(rt.st.lock().send_now.is_empty());
    }

    /// Put first, last or before another one, it is what goes out next, also
    /// after a restart. One that left meanwhile moves nothing.
    #[tokio::test]
    async fn queued_messages_change_places_and_go_out_in_that_order() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        for (text, delivery) in [
            ("one", Delivery::FollowUp),
            ("two", Delivery::FollowUp),
            ("three", Delivery::FollowUp),
            ("now", Delivery::Steer),
        ] {
            engine
                .0
                .send(
                    &sid,
                    vec![ContentPart::text(text)],
                    delivery,
                    vec![],
                    false,
                    None,
                )
                .unwrap();
        }
        let id = |text: &str| {
            let st = rt.st.lock();
            let row = queued_messages(&st).into_iter().find(|q| q.text == text);
            row.unwrap().edit_id.unwrap()
        };
        let order = || {
            let st = rt.st.lock();
            let rows = queued_messages(&st).into_iter().filter(|q| !q.steer);
            rows.map(|q| q.text).collect::<Vec<_>>()
        };
        let put = async |id: String, before: Option<String>| {
            engine
                .handle(
                    Request::MoveQueued {
                        session_id: sid.clone(),
                        id,
                        before,
                    },
                    None,
                )
                .await
        };
        let mut events = engine.subscribe();
        put(id("three"), Some(id("one"))).await.unwrap();
        assert_eq!(order(), ["three", "one", "two"]);
        assert!(matches!(
            events.try_recv(),
            Ok(Event::QueueChanged { queued, .. }) if queued.last().unwrap().text == "two"
        ));
        put(id("three"), None).await.unwrap();
        assert_eq!(order(), ["one", "two", "three"]);
        put(id("two"), Some(id("two"))).await.unwrap_err();
        put(id("two"), Some("gone".into())).await.unwrap_err();
        put(id("two"), Some(id("now"))).await.unwrap_err();
        put("gone".into(), None).await.unwrap_err();
        assert_eq!(order(), ["one", "two", "three"], "a refusal moves nothing");
        put(id("two"), Some(id("one"))).await.unwrap();

        let stored = engine.0.store.queued(&sid).unwrap().unwrap();
        let kept = serde_json::from_str::<Snapshot>(&stored).unwrap();
        assert_eq!(kept.followups[0].id, id("two"), "also after a restart");
        let next = rt.st.lock().take_one(Queue::FollowUp).unwrap();
        assert!(matches!(&next.content[0], ContentPart::Text { text } if text == "two"));
    }

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

    fn upload(name: &str, mime: &str, data: &str) -> Attachment {
        Attachment {
            name: name.into(),
            mime: mime.into(),
            data: data.into(),
        }
    }

    #[tokio::test]
    async fn queued_attachment_edit_persists_and_delivers_the_changed_message() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        engine
            .handle(
                Request::Send {
                    session_id: sid.clone(),
                    content: vec![ContentPart::text("Before")],
                    delivery: Delivery::FollowUp,
                    voice: None,
                    client_id: None,
                    attachments: vec![
                        upload("old.png", "image/png", PNG),
                        upload("keep.txt", "text/plain", "bm90ZXM="),
                    ],
                },
                None,
            )
            .await
            .unwrap();
        let id = queued_messages(&rt.st.lock())[0].edit_id.clone().unwrap();
        let before = engine.0.get_queued_attachments(&sid, &id).unwrap();
        assert_eq!(
            before.files.len(),
            2,
            "an uploaded image and its note are one slot"
        );
        assert!(before.files[0].image.is_some());
        assert_eq!(before.files[0].name, "old.png");
        let edit = QueuedAttachmentEdit {
            id: id.clone(),
            revision: before.revision,
            keep: vec![1],
            add: vec![upload("new.png", "image/png", PNG)],
        };
        engine
            .handle(
                Request::EditQueued {
                    session_id: sid.clone(),
                    index: 9,
                    text: "After".into(),
                    attachments: Some(edit.clone()),
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            engine
                .0
                .edit_queued(&sid, 0, "Stale".into(), Some(edit))
                .is_err()
        );
        // A request from an older app edits the text, not the newly saved files.
        let legacy = serde_json::from_value(json!({ "method": "edit_queued", "params": { "session_id": sid, "index": 0, "text": "Legacy text" } })).unwrap();
        engine.handle(legacy, None).await.unwrap();
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let rt = restarted.0.rt(&sid).unwrap();
        let after = restarted.0.get_queued_attachments(&sid, &id).unwrap();
        assert_eq!(after.text, "Legacy text");
        assert_eq!(
            after
                .files
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "new.png"]
        );
        let w = rt.st.lock().take_one(Queue::FollowUp).unwrap();
        let entry = restarted.0.append_waiting(&rt, w).unwrap();
        let EntryBody::User { content, .. } = entry.body else {
            panic!("not a user entry")
        };
        assert_eq!(typed_text(&content), "Legacy text");
        assert_eq!(attachment_parts(&content).count(), 2);
        let delivered = plain_text(&content);
        assert!(
            delivered.contains("new.png")
                && delivered.contains("keep.txt")
                && !delivered.contains("old.png")
        );
    }

    #[test]
    fn names_picked_while_writing_go_with_the_words() {
        let said = "Move the bulbs from @Shopping list into @src/schedule.js";
        let names = "[Attached by name]\n@Shopping list: note nt_0123456789ab\n@src/schedule.js: file /garden/src/schedule.js";
        let content = [ContentPart::text(said), ContentPart::text(names)];
        assert_eq!(typed_text(&content), said);
        assert_eq!(attachment_parts(&content).count(), 0);
        assert_eq!(names_in(&content, said), Some(ContentPart::text(names)));
        assert_eq!(
            names_in(&content, "Only @Shopping list"),
            Some(ContentPart::text(
                "[Attached by name]\n@Shopping list: note nt_0123456789ab"
            ))
        );
        assert_eq!(names_in(&content, "Neither"), None);
        assert_eq!(names_in(&content[..1], said), None);
        // A title is made of the words.
        assert_eq!(super::super::user_preview(&content).as_deref(), Some(said));
    }

    #[tokio::test]
    async fn queued_attachment_edit_checks_count_size_type_and_keeps_the_original_on_error() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        engine
            .handle(
                Request::Send {
                    session_id: sid.clone(),
                    content: vec![ContentPart::text("Original")],
                    delivery: Delivery::FollowUp,
                    voice: None,
                    client_id: None,
                    attachments: vec![upload("keep.txt", "text/plain", "YQ==")],
                },
                None,
            )
            .await
            .unwrap();
        let id = queued_messages(&rt.st.lock())[0].edit_id.clone().unwrap();
        let before = engine.0.get_queued_attachments(&sid, &id).unwrap();
        let change = |add| {
            Some(QueuedAttachmentEdit {
                id: id.clone(),
                revision: before.revision.clone(),
                keep: vec![0],
                add,
            })
        };
        let err = engine
            .0
            .edit_queued(
                &sid,
                0,
                "rejected".into(),
                change(vec![upload("small.txt", "text/plain", "YQ=="); 10]),
            )
            .unwrap_err();
        assert!(err.message.contains("at most 10"));
        let err = engine
            .0
            .edit_queued(
                &sid,
                0,
                "rejected".into(),
                change(vec![upload("bad.txt", "text/plain", "not base64")]),
            )
            .unwrap_err();
        assert!(err.message.contains("not valid base64"));
        use base64::Engine as _;
        let large =
            base64::engine::general_purpose::STANDARD
                .encode(vec![0; MAX_FILE_ATTACHMENT_BYTES + 1]);
        let err = engine
            .0
            .edit_queued(
                &sid,
                0,
                "rejected".into(),
                change(vec![upload(
                    "large.bin",
                    "application/octet-stream",
                    &large,
                )]),
            )
            .unwrap_err();
        assert!(err.message.contains("too large"));
        let limit = upload(
            "full.bin",
            "application/octet-stream",
            &large[..MAX_FILE_ATTACHMENT_BYTES.div_ceil(3) * 4 - 4],
        );
        let err = engine
            .0
            .stage_attachments(
                &sid,
                &mut vec![],
                vec![limit],
                (1, MAX_FILE_ATTACHMENT_BYTES + 4),
            )
            .unwrap_err();
        assert!(err.message.contains("50 MB per message"));
        rt.st.lock().info.private = true;
        let err = engine
            .0
            .edit_queued(
                &sid,
                0,
                "rejected".into(),
                change(vec![upload(
                    "private.bin",
                    "application/octet-stream",
                    "AA==",
                )]),
            )
            .unwrap_err();
        assert!(err.message.contains("private chats"));
        assert_eq!(engine.0.get_queued_attachments(&sid, &id).unwrap(), before);
        let uploads = engine.0.paths.uploads_dir().join(&sid);
        assert_eq!(std::fs::read_dir(uploads).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn losing_an_attachment_edit_race_leaves_no_uploads() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        engine
            .handle(
                Request::Send {
                    session_id: sid.clone(),
                    content: vec![ContentPart::text("Before")],
                    delivery: Delivery::FollowUp,
                    voice: None,
                    client_id: None,
                    attachments: vec![upload("keep.txt", "text/plain", "bm90ZXM=")],
                },
                Some("first-device"),
            )
            .await
            .unwrap();
        let id = queued_messages(&rt.st.lock())[0].edit_id.clone().unwrap();
        let edit = QueuedAttachmentEdit {
            id: id.clone(),
            revision: engine.0.get_queued_attachments(&sid, &id).unwrap().revision,
            keep: vec![0],
            add: vec![upload("new.txt", "text/plain", "bmV3")],
        };
        let uploads = engine.0.paths.uploads_dir();
        let names = |path: &Path| {
            let mut entries = std::fs::read_dir(path)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<Vec<_>>();
            entries.sort();
            entries
        };
        let before = names(&uploads);
        let files = names(&uploads.join(&sid));
        let mut events = engine.subscribe();
        let err = engine
            .0
            .edit_queued_before_commit(&sid, 0, "Lost edit".into(), Some(edit.clone()), || {
                assert_eq!(
                    names(&uploads.join(&sid)),
                    files,
                    "not published before revision check"
                );
                engine
                    .0
                    .edit_queued(&sid, 0, "Edit from the other device".into(), None)
                    .unwrap();
            })
            .unwrap_err();
        assert!(err.message.contains("changed"));
        assert_eq!(
            engine.0.get_queued_attachments(&sid, &id).unwrap().text,
            "Edit from the other device"
        );
        assert_eq!(names(&uploads), before);
        assert_eq!(names(&uploads.join(&sid)), files);

        // Simulate a write refusal after files were linked, not just a stale edit.
        let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
        db.execute_batch("CREATE TRIGGER refuse_queue_update BEFORE UPDATE ON session_queues BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;").unwrap();
        let current = engine.0.get_queued_attachments(&sid, &id).unwrap();
        engine
            .0
            .edit_queued(
                &sid,
                0,
                "Lost write".into(),
                Some(QueuedAttachmentEdit {
                    revision: current.revision.clone(),
                    ..edit
                }),
            )
            .unwrap_err();
        assert_eq!(engine.0.get_queued_attachments(&sid, &id).unwrap(), current);
        assert_eq!(names(&uploads), before);
        assert_eq!(names(&uploads.join(&sid)), files);
        assert_eq!(
            std::fs::read(uploads.join(&sid).join("keep.txt")).unwrap(),
            b"notes"
        );
        while let Ok(event) = events.try_recv() {
            assert!(
                !matches!(event, Event::FileShared { .. }),
                "no failed upload was offered"
            );
        }
    }

    #[tokio::test]
    async fn queued_edit_keeps_a_typed_secret_only_after_the_write_succeeds() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        engine
            .0
            .send(
                &sid,
                vec![ContentPart::text("Before")],
                Delivery::FollowUp,
                vec![],
                false,
                None,
            )
            .unwrap();
        let auth = Paths::at(dir.path()).auth_file();
        let before = std::fs::read(&auth).ok();
        let typed = format!("My GitHub token is ghp_{}", "Aa0b".repeat(9));
        assert!(
            engine
                .0
                .edit_queued_before_commit(&sid, 0, typed.clone(), None, || {
                    rt.st.lock().followups.clear();
                })
                .is_err()
        );
        assert!(engine.auth().list_secrets().is_empty());
        assert_eq!(std::fs::read(&auth).ok(), before);
        engine
            .0
            .send(
                &sid,
                vec![ContentPart::text("Before")],
                Delivery::FollowUp,
                vec![],
                false,
                None,
            )
            .unwrap();
        let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
        db.execute_batch("CREATE TRIGGER refuse_secret_queue BEFORE UPDATE ON session_queues BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;").unwrap();
        assert!(engine.0.edit_queued(&sid, 0, typed.clone(), None).is_err());
        assert!(engine.auth().list_secrets().is_empty());
        assert_eq!(std::fs::read(&auth).ok(), before);
        assert_eq!(plain_text(&rt.st.lock().followups[0].content), "Before");
        db.execute_batch("DROP TRIGGER refuse_secret_queue")
            .unwrap();
        // The queue write succeeds, but the vault's atomic rename fails.
        assert!(before.is_none());
        std::fs::create_dir(&auth).unwrap();
        assert!(engine.0.edit_queued(&sid, 0, typed.clone(), None).is_err());
        assert_eq!(plain_text(&rt.st.lock().followups[0].content), "Before");
        assert!(
            !engine
                .0
                .store
                .queued(&sid)
                .unwrap()
                .unwrap()
                .contains("ghp_")
        );
        assert!(engine.auth().list_secrets().is_empty());
        std::fs::remove_dir(&auth).unwrap();
        engine.0.edit_queued(&sid, 0, typed.clone(), None).unwrap();
        assert_eq!(engine.auth().list_secrets().len(), 1);
        assert!(!plain_text(&rt.st.lock().followups[0].content).contains(&typed));
        assert!(!plain_text(&rt.st.lock().followups[0].content).contains("ghp_"));
        assert!(
            !engine
                .0
                .store
                .queued(&sid)
                .unwrap()
                .unwrap()
                .contains("ghp_")
        );
    }

    /// An ordinary Send saves a typed key only with its message. A send that
    /// is refused (the chat is being rewound, the queue or the vault cannot
    /// be written) leaves the vault as it was.
    #[tokio::test]
    async fn ordinary_send_keeps_a_typed_secret_only_when_the_message_is_admitted() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        let auth = Paths::at(dir.path()).auth_file();
        let before = std::fs::read(&auth).ok();
        let typed = format!("My GitHub token is ghp_{}", "Aa0b".repeat(9));
        let send = || Request::Send {
            session_id: sid.clone(),
            content: vec![ContentPart::text(typed.clone())],
            delivery: Delivery::FollowUp,
            voice: None,
            client_id: None,
            attachments: vec![],
        };
        let nothing_kept = || {
            assert!(engine.auth().list_secrets().is_empty());
            assert_eq!(std::fs::read(&auth).ok(), before);
            assert!(rt.st.lock().followups.is_empty());
            let stored = engine.0.store.queued(&sid).unwrap().unwrap_or_default();
            assert!(!stored.contains("GitHub token"), "{stored}");
        };
        // The chat is busy, so a message that is taken waits in the queue.
        rt.st.lock().running = true;
        rt.st.lock().cancel = Some(CancellationToken::new());
        // Refused before anything is written: the chat is being rewound.
        rt.st.lock().rewinding = true;
        assert!(engine.handle(send(), None).await.is_err());
        rt.st.lock().rewinding = false;
        nothing_kept();
        // The queue cannot be written.
        let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
        db.execute_batch(
            "CREATE TRIGGER refuse_new BEFORE INSERT ON session_queues BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;
             CREATE TRIGGER refuse_change BEFORE UPDATE ON session_queues BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;",
        )
        .unwrap();
        assert!(engine.handle(send(), None).await.is_err());
        db.execute_batch("DROP TRIGGER refuse_new; DROP TRIGGER refuse_change;")
            .unwrap();
        nothing_kept();
        // The queue write succeeds, but the vault's atomic rename fails.
        assert!(before.is_none());
        std::fs::create_dir(&auth).unwrap();
        assert!(engine.handle(send(), None).await.is_err());
        std::fs::remove_dir(&auth).unwrap();
        nothing_kept();
        // Taken: the key is saved, and the message names it instead.
        engine.handle(send(), None).await.unwrap();
        assert_eq!(engine.auth().list_secrets().len(), 1);
        let queued = plain_text(&rt.st.lock().followups[0].content);
        assert!(!queued.contains("ghp_") && queued.contains('$'), "{queued}");
        let stored = engine.0.store.queued(&sid).unwrap().unwrap();
        assert!(!stored.contains("ghp_"), "{stored}");
    }

    #[tokio::test]
    async fn ordinary_send_drops_uploads_when_admission_refuses_or_cannot_write() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let sid = rt.st.lock().info.id.clone();
        let uploads = engine.0.paths.uploads_dir();
        let send = || Request::Send {
            session_id: sid.clone(),
            content: vec![ContentPart::text("Hello")],
            delivery: Delivery::FollowUp,
            voice: None,
            client_id: None,
            attachments: vec![upload("new.txt", "text/plain", "bmV3")],
        };
        let mut events = engine.subscribe();
        rt.st.lock().rewinding = true;
        assert!(engine.handle(send(), None).await.is_err());
        rt.st.lock().rewinding = false;
        let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
        db.execute_batch("CREATE TRIGGER refuse_send BEFORE INSERT ON session_queues BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;").unwrap();
        assert!(engine.handle(send(), None).await.is_err());
        assert!(rt.st.lock().followups.is_empty());
        assert!(!rt.st.lock().running);
        assert!(std::fs::read_dir(&uploads).map_or(true, |mut d| d.next().is_none()));
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, Event::FileShared { .. }));
        }
        db.execute_batch("DROP TRIGGER refuse_send").unwrap();
        rt.st.lock().running = true;
        engine.handle(send(), None).await.unwrap();
        assert_eq!(
            std::fs::read(uploads.join(sid).join("new.txt")).unwrap(),
            b"new"
        );
        assert!(
            std::iter::from_fn(|| events.try_recv().ok())
                .any(|e| matches!(e, Event::FileShared { .. }))
        );
    }

    #[tokio::test]
    async fn acknowledged_queue_edits_survive_restart() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        rt.st.lock().cancel = Some(CancellationToken::new());
        for (text, delivery) in [
            ("follow", Delivery::FollowUp),
            ("steer", Delivery::Steer),
            ("next", Delivery::Steer),
        ] {
            engine
                .0
                .send(
                    &id,
                    vec![ContentPart::text(text)],
                    delivery,
                    Vec::new(),
                    false,
                    None,
                )
                .unwrap();
        }
        engine
            .handle(
                Request::EditQueued {
                    session_id: id.clone(),
                    index: 2,
                    text: "edited".into(),
                    attachments: None,
                },
                None,
            )
            .await
            .unwrap();
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = restarted.0.rt(&id).unwrap();
        assert_eq!(
            restored.st.lock().next_turn_stops,
            rt.st.lock().next_turn_stops
        );
        assert_eq!(
            queued_messages(&restored.st.lock())
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            ["steer", "next", "edited"]
        );
        restarted
            .handle(
                Request::Dequeue {
                    session_id: id.clone(),
                    index: 1,
                    id: None,
                },
                None,
            )
            .await
            .unwrap();
        let twice = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        assert_eq!(
            queued_messages(&twice.0.rt(&id).unwrap().st.lock())
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            ["steer", "edited"]
        );
    }

    #[tokio::test]
    async fn send_id_survives_queue_and_history_reopen() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        let req = serde_json::from_value(serde_json::json!({
            "method": "send", "params": {"session_id": id, "client_id": "abc123", "delivery": "steer", "content": [ContentPart::text("Read this note")]}
        })).unwrap();
        engine.handle(req, None).await.unwrap();
        let reopen = || Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false });
        let restarted = reopen().await.unwrap();
        let rt = restarted.0.rt(&id).unwrap();
        assert_eq!(
            queued_messages(&rt.st.lock())[0].client_id.as_deref(),
            Some("abc123")
        );
        let pending = rt.st.lock().take_one(Queue::Steer).unwrap();
        let entry = restarted.0.append_waiting(&rt, pending).unwrap();
        assert_eq!(entry.client_id.as_deref(), Some("abc123"));
        let reopened = reopen().await.unwrap();
        let page = reopened.0.store.entries_page(&id, None, 10).unwrap();
        assert_eq!(page.entries[0].client_id.as_deref(), Some("abc123"));
    }

    #[tokio::test]
    async fn a_message_sent_again_is_taken_once() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        let send = |engine: Engine, client_id: &str| {
            let req = serde_json::from_value(serde_json::json!({
                "method": "send", "params": {"session_id": id, "client_id": client_id, "delivery": "steer",
                    "content": [ContentPart::text("Water the marigolds")],
                    "attachments": [{"name": "beds.txt", "mime": "text/plain", "data": "YmVkcw=="}]}
            }))
            .unwrap();
            async move { engine.handle(req, None).await.unwrap() }
        };
        let waiting = |rt: &Rt| {
            queued_messages(&rt.st.lock())
                .into_iter()
                .map(|q| q.client_id.unwrap())
                .collect::<Vec<_>>()
        };
        let uploads = || {
            std::fs::read_dir(engine.0.paths.uploads_dir().join(&id))
                .unwrap()
                .count()
        };
        // Its answer was lost while it waits: the second copy leaves nothing behind.
        assert_eq!(send(engine.clone(), "a1").await, Value::Null);
        assert_eq!(send(engine.clone(), "a1").await, Value::Null);
        assert_eq!((waiting(&rt), uploads()), (vec!["a1".into()], 1));
        // The same words under another id are another message.
        send(engine.clone(), "b2").await;
        assert_eq!(waiting(&rt), ["a1", "b2"]);
        // Read meanwhile, or taken back on another device.
        let read = rt.st.lock().take_one(Queue::Steer).unwrap();
        engine.0.append_waiting(&rt, read).unwrap();
        rt.st.lock().steer.clear();
        engine.0.persist_queue(&rt.st.lock()).unwrap();
        for again in ["a1", "b2"] {
            send(engine.clone(), again).await;
        }
        assert!(waiting(&rt).is_empty());
        // The server started again in between.
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let rt = restarted.0.rt(&id).unwrap();
        rt.st.lock().running = true;
        for again in ["a1", "b2", "c3"] {
            send(restarted.clone(), again).await;
        }
        assert_eq!(waiting(&rt), ["c3"]);
        assert_eq!(restarted.0.store.entries(&id, 0).unwrap().len(), 1);
        // Only so many are kept.
        for n in 0..RECENT_IDS {
            rt.st.lock().record_id(Some(&format!("{n:x}")));
        }
        assert_eq!(rt.st.lock().recent_ids.len(), RECENT_IDS);
        assert!(!rt.st.lock().has_taken(Some(&"c3".to_string())));
    }

    #[tokio::test]
    async fn a_refused_message_can_be_sent_again() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let send = || {
            let req = serde_json::from_value(serde_json::json!({
                "method": "send", "params": {"session_id": id, "client_id": "a1", "delivery": "steer",
                    "content": [ContentPart::text("Water the marigolds")]}
            }))
            .unwrap();
            engine.handle(req, None)
        };
        rt.st.lock().running = true;
        rt.st.lock().rewinding = true;
        assert!(send().await.is_err());
        rt.st.lock().rewinding = false;
        send().await.unwrap();
        assert_eq!(queued_messages(&rt.st.lock()).len(), 1);
    }

    #[tokio::test]
    async fn queued_payload_modes_order_and_selection_survive_restart() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        {
            let mut st = rt.st.lock();
            for (q, text) in [
                (Queue::FollowUp, "first"),
                (Queue::FollowUp, "second"),
                (Queue::Steer, "steer"),
                (Queue::Now, "now"),
            ] {
                st.queue(q).push(Waiting::user(
                    vec![ContentPart::text(text)],
                    StopMarks::default(),
                ));
            }
            engine.0.persist_queue(&st).unwrap();
            // Selected, but not committed to history: a crash must replay it.
            st.take_one(Queue::FollowUp).unwrap();
            engine.0.persist_queue(&st).unwrap();
        }
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = restarted.0.rt(&id).unwrap();
        let messages = queued_messages(&restored.st.lock());
        assert_eq!(
            messages.iter().map(|w| w.text.as_str()).collect::<Vec<_>>(),
            ["now", "steer", "first", "second"]
        );
        assert!(messages[0].interrupt && messages[1].steer);
        let first = restored.st.lock().take_one(Queue::FollowUp).unwrap();
        restarted.0.append_waiting(&restored, first).unwrap();
        let twice = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = twice.0.rt(&id).unwrap();
        assert_eq!(
            queued_messages(&restored.st.lock())
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>(),
            ["now", "steer", "second"]
        );
        let entries = twice.0.store.entries(&id, 0).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(
            matches!(&entries[0].body, EntryBody::User { content, .. } if plain_text(content) == "first")
        );
    }

    #[tokio::test]
    async fn queue_write_failure_is_not_acknowledged_and_private_queue_is_memory_only() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.running = true;
        engine.0.store.delete_session(&st.info.id).unwrap();
        assert!(
            engine
                .0
                .update_queue(&mut st, |st| {
                    st.followups.push(Waiting::user(
                        vec![ContentPart::text("rejected")],
                        StopMarks::default(),
                    ));
                    Ok(())
                })
                .is_err()
        );
        assert!(st.followups.is_empty());
        st.info.private = true;
        engine
            .0
            .update_queue(&mut st, |st| {
                st.followups.push(Waiting::user(
                    vec![ContentPart::text("memory only")],
                    StopMarks::default(),
                ));
                Ok(())
            })
            .unwrap();
        assert!(engine.0.store.queued(&st.info.id).unwrap().is_none());
    }

    #[tokio::test]
    async fn every_queue_and_delivering_item_persists_admission_marks() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks {
            here: 7,
            machines: [
                ("local-node".to_string(), 9),
                ("remote-node".to_string(), 2),
            ]
            .into(),
        };
        let id = {
            let mut st = rt.st.lock();
            st.turn_stops = marks.clone();
            for (q, text) in [
                (Queue::Now, "now"),
                (Queue::Steer, "steer"),
                (Queue::FollowUp, "follow"),
            ] {
                st.queue(q)
                    .push(Waiting::user(vec![ContentPart::text(text)], marks.clone()));
            }
            st.take_one(Queue::FollowUp).unwrap();
            engine.0.persist_queue(&st).unwrap();
            st.info.id.clone()
        };
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = restarted.0.rt(&id).unwrap();
        let st = restored.st.lock();
        for item in st.send_now.iter().chain(&st.steer).chain(&st.followups) {
            assert_eq!(item.stops, marks);
        }
        assert_eq!(queued_messages(&st).len(), 3);
        assert!(
            st.delivering.is_empty(),
            "interrupted delivery restores its original queue and marks"
        );
    }

    #[tokio::test]
    async fn failed_readmission_rolls_back_per_item_marks() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let old = StopMarks {
            here: 3,
            ..Default::default()
        };
        let newer = StopMarks {
            here: 4,
            ..Default::default()
        };
        let mut st = rt.st.lock();
        st.running = true;
        let cancel = CancellationToken::new();
        st.cancel = Some(cancel.clone());
        st.followups.push(Waiting::user(
            vec![ContentPart::text("queued")],
            old.clone(),
        ));
        engine.0.store.delete_session(&st.info.id).unwrap();
        assert!(
            engine
                .0
                .update_queue(&mut st, |st| {
                    let mut w = st.followups.remove(0);
                    w.stops = newer;
                    Ok(admit_message(st, w, Delivery::Steer))
                })
                .is_err()
        );
        assert_eq!(st.followups.len(), 1);
        assert_eq!(st.followups[0].stops, old);
        assert!(st.send_now.is_empty());
        assert!(!cancel.is_cancelled());
    }

    #[tokio::test]
    async fn legacy_queue_items_never_get_current_stop_marks() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let legacy: Waiting = serde_json::from_value(json!({
            "id": "old-item", "content": [ContentPart::text("legacy work")], "author": null
        }))
        .unwrap();
        assert_eq!(legacy.stops, StopMarks::default());
        let marks = StopMarks {
            here: 4,
            ..Default::default()
        };
        let here = HereNow {
            stopped: false,
            file: 4,
            machines: vec![],
        };
        let mut st = rt.st.lock();
        st.turn_stops = marks;
        st.followups.push(legacy);
        assert!(st.take_one(Queue::FollowUp).is_none());
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here)
                .is_empty()
        );
        assert_eq!(st.followups.len(), 1);
        assert!(st.next_turn_stops.is_none());
    }

    #[tokio::test]
    async fn send_keeps_cards_in_place_during_a_round_or_handoff() {
        for handoff in [false, true] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let marks = engine.0.stops_here();
            let (session_id, before) = {
                let mut st = rt.st.lock();
                st.running = true;
                if handoff {
                    st.bot_depth = 1;
                } else {
                    st.info.kind = SessionKind::Channel;
                }
                for text in ["first", "second", "third"] {
                    st.followups
                        .push(Waiting::user(vec![ContentPart::text(text)], marks.clone()));
                }
                (st.info.id.clone(), queued_messages(&st))
            };
            engine
                .handle(
                    Request::SteerQueued {
                        session_id,
                        index: 0,
                        id: None,
                    },
                    None,
                )
                .await
                .unwrap();
            assert_eq!(queued_messages(&rt.st.lock()), before);
        }
    }

    /// A card from before a Stop goes into the turn that runs now, alone, and
    /// stops nothing.
    #[tokio::test]
    async fn an_old_card_is_readmitted_alone_into_the_turn_that_runs() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let old = engine.0.stops_here();
        let id = {
            let mut st = rt.st.lock();
            st.running = true;
            st.cancel = Some(CancellationToken::new());
            st.send_now.push(Waiting::user(
                vec![ContentPart::text("selected old now")],
                old.clone(),
            ));
            st.followups.push(Waiting::user(
                vec![ContentPart::text("other old work")],
                old.clone(),
            ));
            st.info.id.clone()
        };
        crate::node::StopLatch::stop(&engine.0.paths, 0).unwrap();
        crate::node::StopLatch::set(&engine.0.paths, false, 0).unwrap();
        let fresh = engine.0.stops_here();
        engine
            .handle(
                Request::InterruptQueued {
                    session_id: id,
                    index: 0,
                    id: None,
                },
                None,
            )
            .await
            .unwrap();
        let st = rt.st.lock();
        assert!(st.send_now.is_empty());
        assert_eq!(st.steer.len(), 1);
        assert_eq!(st.steer[0].stops, fresh);
        assert_eq!(st.followups.len(), 1);
        assert_eq!(st.followups[0].stops, old);
        assert!(!st.cancel.as_ref().unwrap().is_cancelled());
    }
}
