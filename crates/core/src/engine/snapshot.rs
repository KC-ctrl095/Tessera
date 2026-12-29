//! Bound rendered snapshots, without deleting or rewriting durable history.
use super::*;
use std::io;

const STUB: &str = "This message is too large to show here; it is kept in full on the server.";

#[derive(Default)]
struct Size(usize);
impl io::Write for Size {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn size(value: &impl serde::Serialize) -> Result<usize, ApiError> {
    let mut size = Size::default();
    serde_json::to_writer(&mut size, value).map_err(internal)?;
    Ok(size.0)
}

/// The same for a message. Its pictures say how long they are: a stored one is
/// read when it is sent, not to find that out.
fn entry_size(entry: &Entry) -> Result<usize, ApiError> {
    let picture = |p: &ContentPart| matches!(p, ContentPart::Image { .. });
    if !matches!(&entry.body, EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. }
        if content.iter().any(picture))
    {
        return size(entry);
    }
    let mut words = entry.clone();
    let mut pictures = 0;
    if let EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. } = &mut words.body
    {
        for part in content {
            if let ContentPart::Image { data, .. } = part {
                pictures += data.len();
                *data = "".into();
            }
        }
    }
    Ok(size(&words)? + pictures)
}

fn snapshot_size(snapshot: &mut SessionSnapshot) -> Result<usize, ApiError> {
    let entries = std::mem::take(&mut snapshot.entries);
    let mut total = size(snapshot)?;
    for entry in &entries {
        total = total.saturating_add(entry_size(entry)? + 1);
    }
    snapshot.entries = entries;
    Ok(total)
}

/// Check the transformed entry before it is queued or appended. Moving its
/// content through the entry avoids another copy, and maximal metadata widths
/// conservatively cover the sequence/timestamp assigned at append time.
pub(super) fn checked_private_content(
    content: Vec<ContentPart>,
) -> Result<Vec<ContentPart>, ApiError> {
    let entry = Entry {
        client_id: None,
        seq: u64::MAX,
        ts: u64::MAX,
        body: EntryBody::User {
            content,
            author: None,
        },
    };
    if size(&entry)? > MAX_SERIALIZED_RESPONSE_BYTES - RESPONSE_ENVELOPE_BYTES {
        return Err(bad(
            "These files are too large to include in a private chat message; send fewer or smaller files.",
        ));
    }
    let EntryBody::User { content, .. } = entry.body else {
        unreachable!()
    };
    Ok(content)
}

pub(super) fn bounded(snapshot: SessionSnapshot) -> Result<SessionSnapshot, ApiError> {
    // Leave 1 MiB for the ServerMessage envelope. One maximum admitted
    // content entry still fits; several cannot be bundled without a stub.
    bounded_at(snapshot, MAX_SERIALIZED_RESPONSE_BYTES - 1024 * 1024)
}

fn bounded_at(mut snapshot: SessionSnapshot, budget: usize) -> Result<SessionSnapshot, ApiError> {
    let mut total = snapshot_size(&mut snapshot)?;
    if total <= budget {
        return Ok(snapshot);
    }
    // Bound transient/duplicate display state before touching durable entries,
    // so a delivering message copied in the queue cannot displace its history.
    for queued in &mut snapshot.queued {
        if total <= budget {
            break;
        }
        let old = size(queued)?;
        if old <= 4096 {
            continue;
        }
        queued.text = STUB.into();
        total = total.saturating_sub(old).saturating_add(size(queued)?);
    }
    if total > budget
        && let Some(streaming) = snapshot.streaming.take()
    {
        total = total.saturating_sub(size(&streaming)?);
    }
    // Oldest large bodies become explicit display stubs first, so the latest
    // entry remains complete. Identity/sequence/timestamps are preserved.
    for entry in &mut snapshot.entries {
        if total <= budget {
            break;
        }
        let old = entry_size(entry)?;
        if old <= 4096 {
            continue;
        }
        entry.body = EntryBody::Notice {
            level: NoticeLevel::Info,
            text: STUB.into(),
            learned: vec![],
        };
        total = total.saturating_sub(old).saturating_add(size(entry)?);
    }
    if total > budget {
        // Extremely long histories may exceed the budget even as small
        // entries/stubs. Keep a tail, never mutate persisted history.
        let mut drop_prefix = 0;
        for entry in &snapshot.entries {
            if total <= budget {
                break;
            }
            total = total.saturating_sub(entry_size(entry)? + 1);
            drop_prefix += 1;
        }
        snapshot.entries.drain(..drop_prefix);
    }
    // Unusually huge approval/session metadata gets a plain API error rather
    // than a message which disconnects the client. Stored history remains
    // intact even when a body cannot currently be fetched separately.
    if snapshot_size(&mut snapshot)? > budget {
        return Err(bad("session metadata is too large to show here"));
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn paged_snapshots_preserve_legacy_reads_and_exclusive_cursors() {
        let (engine, _dir, rt) = test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        for n in 0..305 {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text(format!("entry {n}"))],
                        author: None,
                    },
                )
                .unwrap();
        }
        let request: Request = serde_json::from_value(
            serde_json::json!({"method":"get_session_page","params":{"session_id":id}}),
        )
        .unwrap();
        let page: SessionSnapshot =
            serde_json::from_value(engine.handle(request, None).await.unwrap()).unwrap();
        assert_eq!(page.entries.first().unwrap().seq, 186);
        assert_eq!(page.entries.last().unwrap().seq, 305);
        assert_eq!(page.history_before, Some(186));
        let older: SessionSnapshot = serde_json::from_value(
            engine
                .handle(
                    Request::GetSessionPage {
                        session_id: id.clone(),
                        before_seq: page.history_before,
                        limit: Some(200),
                    },
                    None,
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(older.entries.first().unwrap().seq, 1);
        assert_eq!(older.entries.last().unwrap().seq, 185);
        assert_eq!(older.history_before, None);
        let full = engine.0.snapshot(&id, 0).unwrap();
        assert_eq!(full.entries.len(), 305);
        assert!(full.history_before.is_none());
        let incremental = engine.0.snapshot(&id, 300).unwrap();
        assert_eq!(incremental.entries.len(), 5);
        assert!(incremental.history_before.is_none());
        engine
            .0
            .append(
                &rt,
                EntryBody::User {
                    content: vec![ContentPart::text("[Completion check] fixture")],
                    author: Some("harness".into()),
                },
            )
            .unwrap();
        let hidden = engine
            .0
            .snapshot_with_page(&id, 0, Some((None, 1)), false)
            .unwrap();
        assert!(hidden.entries.is_empty());
        assert_eq!(hidden.history_before, Some(306));
        let older = engine
            .0
            .snapshot_with_page(&id, 0, Some((hidden.history_before, 1)), false)
            .unwrap();
        assert_eq!(older.entries[0].seq, 305);
        let mut legacy = serde_json::to_value(full).unwrap();
        legacy.as_object_mut().unwrap().remove("history_before");
        assert!(
            serde_json::from_value::<SessionSnapshot>(legacy)
                .unwrap()
                .history_before
                .is_none()
        );
    }
    /// What was said while the page was being read is in it, and the turn that
    /// says it didn't have to wait.
    #[tokio::test]
    async fn a_page_is_read_before_the_chat_is_held() {
        let (engine, _dir, rt) = test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let say = |text: &str| EntryBody::User {
            content: vec![ContentPart::text(text)],
            author: None,
        };
        let me = &engine.0;
        me.append(&rt, say("first")).unwrap();
        std::thread::scope(|threads| {
            let reads = me.store.hold_reads();
            let page = threads.spawn(|| me.snapshot_with_page(&id, 0, Some((None, 120)), true));
            for _ in 0..50 {
                std::thread::sleep(std::time::Duration::from_millis(10));
                assert!(rt.st.try_lock().is_some(), "the chat waits for the page");
            }
            // (The page is read, and stops at the chat.)
            let at_work = rt.st.lock();
            drop(reads);
            std::thread::sleep(std::time::Duration::from_millis(200));
            me.store.append(&id, say("second")).unwrap();
            drop(at_work);
            let page = page.join().unwrap().unwrap();
            assert_eq!(page.entries.len(), 2);
        });
    }
    /// The terminal and an app that comes back ask for everything at once:
    /// what is over the limit is left out without a look at its pictures.
    #[tokio::test]
    async fn pictures_are_not_read_to_see_how_long_an_answer_gets() {
        struct Elsewhere;
        impl tessera_proto::picture::Stored for Elsewhere {
            fn length(&self) -> usize {
                1 << 20
            }
            fn read(&self) -> Option<String> {
                panic!("read before it is sent")
            }
        }
        let (engine, _dir, rt) = test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let mut snapshot = engine.0.snapshot(&id, 0).unwrap();
        let empty = size(&snapshot).unwrap();
        let entry = |seq| Entry {
            client_id: None,
            seq,
            ts: 1,
            body: EntryBody::User {
                content: vec![
                    ContentPart::text("look"),
                    ContentPart::Image {
                        mime: "image/png".into(),
                        data: tessera_proto::picture::Picture::from("").stored(Elsewhere),
                    },
                ],
                author: None,
            },
        };
        snapshot.entries = (1..=4).map(entry).collect();
        let all = snapshot_size(&mut snapshot).unwrap() - empty;
        assert!((4 << 20..(4 << 20) + 1000).contains(&all), "{all}");
        let bounded = bounded_at(snapshot, empty + (3 << 20)).unwrap();
        let left_out = |e: &Entry| matches!(e.body, EntryBody::Notice { .. });
        assert_eq!(
            bounded.entries.iter().map(left_out).collect::<Vec<_>>(),
            [true, true, false, false]
        );
    }
    #[tokio::test]
    async fn duplicate_queued_display_does_not_displace_the_latest_complete_entry() {
        let (engine, _dir, rt) = test_support::engine().await;
        for _ in 0..2 {
            engine
                .0
                .append(
                    &rt,
                    EntryBody::User {
                        content: vec![ContentPart::text("x".repeat(8192))],
                        author: None,
                    },
                )
                .unwrap();
        }
        let id = rt.st.lock().info.id.clone();
        let mut snapshot = engine.0.snapshot(&id, 0).unwrap();
        snapshot.queued.push(QueuedMessage {
            client_id: None,
            text: "x".repeat(8192),
            steer: false,
            interrupt: false,
            attachments: 0,
            edit_id: None,
        });
        let before = snapshot.entries.len();
        let budget = size(&snapshot).unwrap() - 2 * 8192 + 1024;
        let bounded = bounded_at(snapshot, budget).unwrap();
        assert!(size(&bounded).unwrap() <= budget);
        assert_eq!(bounded.entries.len(), before);
        assert!(
            matches!(&bounded.entries[0].body, EntryBody::Notice { text, .. } if text.contains("too large to show here"))
        );
        assert!(
            matches!(&bounded.entries[1].body, EntryBody::User { content, .. } if matches!(&content[0], ContentPart::Text { text } if text.len() == 8192))
        );
        assert!(bounded.queued[0].text.contains("too large to show here"));
        assert!(
            engine
                .store()
                .entries(&id, 0)
                .unwrap()
                .iter()
                .all(|entry| matches!(entry.body, EntryBody::User { .. }))
        );
    }
}
