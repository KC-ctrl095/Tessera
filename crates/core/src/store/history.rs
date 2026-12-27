//! Bounded display pages and the model-visible region of very long histories.
use tessera_proto::AssistantPart;

use super::*;

/// Display entries in ascending order, with an exclusive cursor for older rows.
pub struct HistoryPage {
    pub entries: Vec<Entry>,
    pub before: Option<u64>,
    pub revision: u64,
}

const PAGE_BYTES: usize = 512 * 1024;
/// So much is read at most for a page that only says where its pictures are.
const PAGE_READS: usize = 8 << 20;

/// So much is read at a time of a long history that is gone through.
const SLICE: usize = 1 << 20;

/// A slice of the messages of these kinds, from `start` up to but without
/// `end`, and where the next one begins. (One that is damaged is told of.)
#[allow(clippy::type_complexity)]
fn read_slice(
    conn: &Connection,
    id: &str,
    kinds: [&str; 2],
    start: i64,
    end: i64,
) -> Result<(Vec<Result<Entry>>, Option<i64>)> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, ts, body FROM entries
         WHERE session_id = ?1 AND kind IN (?2, ?3) AND seq >= ?4 AND seq < ?5 ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![id, kinds[0], kinds[1], start, end])?;
    let (mut slice, mut bytes) = (Vec::new(), 0);
    while let Some(row) = rows.next()? {
        let (seq, ts, body) = (row.get(0)?, row.get::<_, i64>(1)?, row.get_ref(2)?);
        if bytes > SLICE {
            return Ok((slice, Some(seq)));
        }
        bytes += body.as_bytes().map_or(0, <[u8]>::len);
        let text = body.as_str().map_err(Into::into);
        slice.push(text.and_then(|t| decode_entry(seq as u64, ts as u64, t)));
    }
    Ok((slice, None))
}

/// Messages as they are stored, pictures included, up to but without `end`.
fn read_between(conn: &Connection, id: &str, start: i64, end: i64) -> Result<Vec<Entry>> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![id, start, end])?;
    let mut entries = Vec::new();
    while let Some(row) = rows.next()? {
        entries.push(decode_entry(
            row.get::<_, i64>(0)? as u64,
            row.get::<_, i64>(1)? as u64,
            row.get_ref(2)?.as_str()?,
        )?);
    }
    Ok(entries)
}

/// One page as it is stored (`apart`: see [`Store::entries_page_for`]).
fn read_page(
    conn: &Connection,
    id: &str,
    before: Option<u64>,
    limit: usize,
    apart: bool,
) -> Result<HistoryPage> {
    // The revision and rows must describe one database view, including
    // when another process rewinds this chat while a page is being read.
    let tx = conn.unchecked_transaction()?;
    let revision = tx
        .query_row(
            "SELECT revision FROM session_history_revisions WHERE session_id = ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let end = before.unwrap_or(u64::MAX).min(i64::MAX as u64) as i64;
    // Their lengths come first: the one that no longer fits is often a
    // picture of megabytes, and it's the next page that shows it.
    let mut stmt = tx.prepare_cached(
        "SELECT seq, octet_length(body) FROM entries WHERE session_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
    )?;
    let mut rows = stmt.query(params![id, end, limit + 1])?;
    let most = if apart { PAGE_READS } else { PAGE_BYTES };
    let (mut start, mut count, mut bytes, mut more) = (end, 0, 0, false);
    while let Some(row) = rows.next()? {
        bytes += row.get::<_, i64>(1)? as usize;
        if count == limit || count > 0 && bytes > most {
            more = true;
            break;
        }
        start = row.get(0)?;
        count += 1;
    }
    if !apart {
        return Ok(HistoryPage {
            entries: read_between(&tx, id, start, end)?,
            before: more.then_some(start as u64),
            revision,
        });
    }
    // The newest first: the page is full when their words fill it.
    let mut stmt = tx.prepare_cached(
        "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq DESC",
    )?;
    let mut rows = stmt.query(params![id, start, end])?;
    let (mut entries, mut bytes) = (Vec::with_capacity(count), 0);
    while let Some(row) = rows.next()? {
        let body = row.get_ref(2)?.as_str()?;
        let (seq, ts) = (row.get::<_, i64>(0)?, row.get::<_, i64>(1)?);
        let mut entry = decode_entry(seq as u64, ts as u64, body)?;
        bytes += body.len() - pictures::tell(id, &mut entry).min(body.len());
        if !entries.is_empty() && bytes > PAGE_BYTES {
            more = true;
            break;
        }
        entries.push(entry);
    }
    entries.reverse();
    Ok(HistoryPage {
        before: entries.first().filter(|_| more).map(|e| e.seq),
        entries,
        revision,
    })
}

impl Store {
    /// Keep the selection tied to the surviving transcript, including after a
    /// rewind or fork. A list or a refusal did not use a machine.
    pub(crate) fn last_machine(&self, id: &str, require_unique: bool) -> Result<Option<String>> {
        store_call!(self.last_machine(id, require_unique));
        let conn = self.conn.lock();
        let mut q = conn.prepare_cached(
            "SELECT json_extract(body, '$.details.machine_id') FROM entries
             WHERE session_id = ?1 AND kind = 'tool_result'
               AND json_extract(body, '$.tool') IN ('machines', 'desktop')
               AND json_type(body, '$.details.machine_id') = 'text'
               AND COALESCE(json_extract(body, '$.details.refused'), 0) = 0
             ORDER BY seq DESC",
        )?;
        let mut ids = q.query_map([id], |row| row.get::<_, String>(0))?;
        let last = ids.next().transpose()?;
        if require_unique {
            for other in ids {
                if Some(other?) != last {
                    return Ok(None);
                }
            }
        }
        Ok(last)
    }

    /// The result of a call. `Some(None)`: it is still on its way. `None`: this
    /// chat never made that call. Who asks has a command that just ended, so
    /// the step is mostly a few messages back.
    pub(crate) fn result_of(&self, id: &str, call: &str) -> Result<Option<Option<Entry>>> {
        store_call!(self.result_of(id, call));
        #[cfg(test)]
        self.request_reads
            .results
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let called =
            |p: &AssistantPart| matches!(p, AssistantPart::ToolCall { id, .. } if id == call);
        // The reply with the call, or its result, which always comes later.
        let its = |e: &Entry| match &e.body {
            EntryBody::ToolResult { call_id, .. } => call_id == call,
            EntryBody::Assistant { content, .. } => content.iter().any(called),
            _ => false,
        };
        let result = |e: &Entry| matches!(e.body, EntryBody::ToolResult { .. }).then(|| e.clone());
        let among = |all: &[Entry]| all.iter().rfind(|e| its(e)).map(result);
        if let Some(p) = self.private.lock().get(id) {
            return Ok(among(&p.entries));
        }
        let conn = self.conn.lock();
        let version = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let mut cache = self.histories.lock();
        cache.check(version);
        if let Some(all) = cache.get(id) {
            return Ok(among(&all));
        }
        // (Only what follows its last checkpoint. It doesn't count as asked.)
        let found = cache.read(id).and_then(|c| among(&c.entries));
        drop(cache);
        if found.is_some() {
            return Ok(found);
        }
        let first = |sql: &str, after: u64| -> Result<Option<Entry>> {
            let mut stmt = conn.prepare_cached(sql)?;
            let mut rows = stmt.query(params![id, after as i64, serde_json::to_string(call)?])?;
            while let Some(row) = rows.next()? {
                let (seq, ts) = (row.get::<_, i64>(0)?, row.get::<_, i64>(1)?);
                let entry = decode_entry(seq as u64, ts as u64, row.get_ref(2)?.as_str()?)?;
                if its(&entry) {
                    return Ok(Some(entry));
                }
            }
            Ok(None)
        };
        // Its result stands right behind the reply. With that one found first,
        // the pictures and long outputs since then stay unread.
        let Some(reply) = first(
            "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq > ?2
             AND kind = 'assistant' AND instr(body, ?3) ORDER BY seq DESC",
            0,
        )?
        else {
            return Ok(None);
        };
        first(
            "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq > ?2
             AND kind = 'tool_result' AND instr(body, ?3) ORDER BY seq",
            reply.seq,
        )
        .map(Some)
    }

    /// What `add` makes of a chat's messages of these kinds up to `before`, one
    /// after the other (it is told of one that can't be read, too). What came of
    /// the calls, by far the most of a long chat, isn't read for that.
    pub(crate) fn gather<T: Default>(
        &self,
        id: &str,
        kinds: [&str; 2],
        before: u64,
        add: impl Fn(&mut T, Result<&Entry>) -> Result<()>,
    ) -> Result<T> {
        store_call!(self.gather(id, kinds, before, add));
        let among = |all: &[Entry]| {
            let mut found = T::default();
            for e in all.iter().take_while(|e| e.seq < before) {
                if kinds.contains(&kind_name(&e.body)) {
                    add(&mut found, Ok(e))?;
                }
            }
            Ok(found)
        };
        if let Some(p) = self.private.lock().get(id) {
            return among(&p.entries);
        }
        let conn = self.conn.lock();
        let version = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let mut cache = self.histories.lock();
        cache.check(version);
        let all = cache.get(id);
        drop((cache, conn));
        if let Some(all) = all {
            return among(&all);
        }
        let end = before.min(i64::MAX as u64) as i64;
        let (mut found, mut start) = (T::default(), Some(0));
        while let Some(from) = start {
            // (Others get their turn between two slices.)
            let (slice, next) = self.beside(|conn| read_slice(conn, id, kinds, from, end))?;
            for entry in slice {
                match entry {
                    Ok(entry) => add(&mut found, Ok(&entry))?,
                    Err(e) => add(&mut found, Err(e))?,
                }
            }
            start = next;
        }
        Ok(found)
    }

    /// The ids of all calls a chat ever made.
    pub(crate) fn call_ids(&self, id: &str) -> Result<std::collections::HashSet<String>> {
        let add = |ids: &mut std::collections::HashSet<String>, e: Result<&Entry>| {
            if let EntryBody::Assistant { content, .. } = &e?.body {
                ids.extend(content.iter().filter_map(|p| match p {
                    AssistantPart::ToolCall { id, .. } => Some(id.clone()),
                    _ => None,
                }));
            }
            Ok(())
        };
        self.gather(id, ["assistant"; 2], u64::MAX, add)
    }

    /// The newest result since `since` (ms) that holds `words` and is the
    /// `wanted` one. Read from the end, and no further back than that. (Not one
    /// with pictures or a huge output, which nobody waits for here.)
    pub(crate) fn late_result(
        &self,
        id: &str,
        since: u64,
        words: &str,
        wanted: impl Fn(&EntryBody) -> bool,
    ) -> Result<Option<Entry>> {
        store_call!(self.late_result(id, since, words, wanted));
        if let Some(p) = self.private.lock().get(id) {
            let mut late = p.entries.iter().rev().take_while(|e| e.ts >= since);
            return Ok(late.find(|e| wanted(&e.body)).cloned());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT seq, ts, CASE WHEN kind = 'tool_result' AND octet_length(body) < 262144
             THEN body ELSE '' END FROM entries WHERE session_id = ?1 ORDER BY seq DESC",
        )?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            let (seq, ts) = (row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64);
            if ts < since {
                break;
            }
            let body = row.get_ref(2)?.as_str()?;
            if body.contains(words) {
                let entry = decode_entry(seq, ts, body)?;
                if wanted(&entry.body) {
                    return Ok(Some(entry));
                }
            }
        }
        Ok(None)
    }

    /// Read only the requested tail. Large individual entries stay whole, and
    /// at least one row is consumed so an exclusive cursor always advances.
    pub fn entries_page(&self, id: &str, before: Option<u64>, limit: u32) -> Result<HistoryPage> {
        self.entries_page_for(id, before, limit, false)
    }

    /// `apart`: for a device that asks for the pictures it shows. They are
    /// told of, and a page isn't full because of them.
    pub(crate) fn entries_page_for(
        &self,
        id: &str,
        before: Option<u64>,
        limit: u32,
        apart: bool,
    ) -> Result<HistoryPage> {
        store_call!(self.entries_page_for(id, before, limit, apart));
        let limit = limit.clamp(1, 200) as usize;
        if let Some(p) = self.private.lock().get(id) {
            let end = p
                .entries
                .partition_point(|e| before.is_none_or(|before| e.seq < before));
            let mut start = end;
            let mut bytes = 0;
            while start > 0 && end - start < limit {
                let entry = &p.entries[start - 1];
                let size = if apart {
                    let mut entry = entry.clone();
                    pictures::tell(id, &mut entry);
                    crate::util::json_len(&entry.body)
                } else {
                    crate::util::json_len(&entry.body)
                };
                if start < end && bytes + size > PAGE_BYTES {
                    break;
                }
                bytes += size;
                start -= 1;
            }
            return Ok(HistoryPage {
                entries: p.entries[start..end].to_vec(),
                before: (start > 0).then(|| p.entries[start].seq),
                revision: p.history_revision,
            });
        }
        self.beside(|conn| read_page(conn, id, before, limit, apart))
    }

    /// Read something long: on the pictures' connection, so that no other chat
    /// waits for the megabytes that one is read for. (Only a request that sends
    /// pictures waits, for `PAGE_READS` at most.)
    fn beside<T>(&self, read: impl Fn(&Connection) -> Result<T>) -> Result<T> {
        match self.pictures.as_ref().map(|p| p.with(&read)) {
            Some(Ok(found)) => Ok(found),
            // A database in memory, or the file can't be opened a second time.
            _ => read(&self.conn.lock()),
        }
    }

    /// `take` gets the base64 of the picture an id from `sent_id` stands for.
    pub(crate) fn sent_text<T>(
        &self,
        place: (&str, u64, usize),
        ts: Option<u64>,
        take: impl Fn(&str) -> T,
    ) -> Result<Option<T>> {
        store_call!(self.sent_text(place, ts, take));
        let (id, seq, nth) = place;
        if let Some(p) = self.private.lock().get(id) {
            let entry = p.entries.iter().find(|e| e.seq == seq);
            let entry = entry.filter(|e| ts.is_none_or(|ts| e.ts == ts));
            let Some(EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. }) =
                entry.map(|e| &e.body)
            else {
                return Ok(None);
            };
            return match content.get(nth) {
                Some(ContentPart::Image { data, .. }) => Ok(Some(take(&data.text()?))),
                _ => Ok(None),
            };
        }
        self.beside(|conn| pictures::text_of(conn, place, ts, |text, _| take(text)))
    }

    /// The two connections a chat is read from, for a test that keeps them busy.
    #[cfg(test)]
    pub(crate) fn hold_reads(&self) -> impl Sized + '_ {
        (self.conn.lock(), self.pictures.as_ref().map(|p| p.hold()))
    }

    /// The history after `after_seq` for an answer that holds at most `most`
    /// bytes. What isn't in memory is read for this answer alone and brings
    /// its pictures along: put away first, each would be read twice in a row.
    pub(crate) fn entries_to_send(
        &self,
        id: &str,
        after_seq: u64,
        most: usize,
    ) -> Result<Vec<Entry>> {
        store_call!(self.entries_to_send(id, after_seq, most));
        let private = self.private.lock().contains_key(id);
        if !private && self.histories.lock().get(id).is_none() {
            let conn = self.conn.lock();
            let start = after_seq.saturating_add(1).min(i64::MAX as u64) as i64;
            let bytes: i64 = conn
                .prepare_cached(
                    "SELECT COALESCE(SUM(octet_length(body)), 0) FROM entries
                     WHERE session_id = ?1 AND seq >= ?2",
                )?
                .query_row(params![id, start], |r| r.get(0))?;
            if bytes as usize <= most {
                return read_between(&conn, id, start, i64::MAX);
            }
        }
        self.entries(id, after_seq)
    }

    /// The end of a history, from the message on that began the turn `seq`
    /// belongs to (all of it for 0).
    pub(crate) fn entries_from_turn(&self, id: &str, seq: u64) -> Result<Vec<Entry>> {
        store_call!(self.entries_from_turn(id, seq));
        let began = if seq == 0 {
            0
        } else if let Some(p) = self.private.lock().get(id) {
            let mut before = p.entries.iter().rev().skip_while(|e| e.seq > seq);
            before
                .find(|e| matches!(e.body, EntryBody::User { .. }))
                .map_or(0, |e| e.seq)
        } else {
            self.conn
                .lock()
                .prepare_cached(
                    "SELECT seq FROM entries WHERE session_id = ?1 AND seq <= ?2 AND kind = 'user'
                     ORDER BY seq DESC LIMIT 1",
                )?
                .query_row(params![id, seq as i64], |r| r.get::<_, i64>(0))
                .optional()?
                .unwrap_or(0) as u64
        };
        self.entries(id, began.saturating_sub(1))
    }

    /// About how many bytes of [`context_history`](Self::context_history) a
    /// model reads, without loading it: stored sizes only, each entry
    /// counted up to what one can take in a request (a picture or an
    /// oversized body is mostly not text).
    pub(crate) fn context_bytes(&self, id: &str) -> Result<u64> {
        store_call!(self.context_bytes(id));
        const MOST: i64 = 40_000;
        if self.private.lock().contains_key(id) {
            let mut bytes = 0;
            for e in self.context_history(id)?.iter() {
                if !matches!(e.body, EntryBody::Notice { .. }) {
                    bytes += (serde_json::to_vec(&e.body)?.len() as u64).min(MOST as u64);
                }
            }
            return Ok(bytes);
        }
        let conn = self.conn.lock();
        let from: i64 = conn
            .prepare_cached(
                "SELECT MIN(seq, json_extract(body, '$.first_kept_seq')) FROM entries
                 WHERE session_id = ?1 AND kind = 'compaction'
                   AND COALESCE(json_extract(body, '$.external'), 0) = 0
                 ORDER BY seq DESC LIMIT 1",
            )?
            .query_row([id], |r| r.get(0))
            .optional()?
            .unwrap_or(0);
        let bytes: i64 = conn
            .prepare_cached(
                "SELECT COALESCE(SUM(MIN(octet_length(body), ?3)), 0) FROM entries
                 WHERE session_id = ?1 AND seq >= ?2 AND kind != 'notice'",
            )?
            .query_row(params![id, from, MOST], |r| r.get(0))?;
        Ok(bytes as u64)
    }

    /// Model preparation and compaction need the latest checkpoint and its
    /// verbatim region, not the raw history that checkpoint already folded.
    /// Keep this smaller region in the existing cache, under the same budget.
    /// Recall, forks and display APIs still read the complete durable history.
    pub fn context_history(&self, id: &str) -> Result<std::sync::Arc<Vec<Entry>>> {
        store_call!(self.context_history(id));
        if let Some(p) = self.private.lock().get(id) {
            let from = crate::context::last_compaction(&p.entries)
                .map_or(0, |(seq, _, first)| first.min(seq));
            let start = p.entries.partition_point(|e| e.seq < from);
            return Ok(std::sync::Arc::new(p.entries[start..].to_vec()));
        }
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        let version: i64 = tx
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        #[cfg(test)]
        self.request_reads
            .version_probes
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut cache = self.histories.lock();
        cache.check(version);
        if let Some(all) = cache.get_context(id) {
            return Ok(all);
        }
        drop(cache);
        let checkpoint: Option<(u64, String)> = tx.query_row(
            "SELECT seq, body FROM entries WHERE session_id = ?1 AND kind = 'compaction' AND COALESCE(json_extract(body, '$.external'), 0) = 0 ORDER BY seq DESC LIMIT 1",
            [id], |r|Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        let from = match checkpoint {
            Some((seq, body)) => match serde_json::from_str::<EntryBody>(&body)? {
                EntryBody::Compaction { first_kept_seq, .. } => first_kept_seq.min(seq),
                _ => 0,
            },
            None => 0,
        };
        let (entries, bytes) = self.read_entries(&tx, id, from.saturating_sub(1))?;
        #[cfg(test)]
        self.request_reads
            .history_loads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let all = std::sync::Arc::new(entries);
        self.histories
            .lock()
            .keep(id, all.clone(), bytes, Some(from > 1));
        Ok(all)
    }
}
