//! Bounded display pages and the model-visible region of very long histories.
use super::*;

/// Display entries in ascending order, with an exclusive cursor for older rows.
pub struct HistoryPage {
    pub entries: Vec<Entry>,
    pub before: Option<u64>,
    pub revision: u64,
}

const PAGE_BYTES: usize = 512 * 1024;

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
    /// Read only the requested tail. Large individual entries stay whole, and
    /// at least one row is consumed so an exclusive cursor always advances.
    pub fn entries_page(&self, id: &str, before: Option<u64>, limit: u32) -> Result<HistoryPage> {
        store_call!(self.entries_page(id, before, limit));
        let limit = limit.clamp(1, 200) as usize;
        if let Some(p) = self.private.lock().get(id) {
            let end = p
                .entries
                .partition_point(|e| before.is_none_or(|before| e.seq < before));
            let mut start = end;
            let mut bytes = 0;
            while start > 0 && end - start < limit {
                let size = crate::util::json_len(&p.entries[start - 1].body);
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
        let conn = self.conn.lock();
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
        let (mut start, mut count, mut bytes, mut more) = (end, 0, 0, false);
        while let Some(row) = rows.next()? {
            bytes += row.get::<_, i64>(1)? as usize;
            if count == limit || count > 0 && bytes > PAGE_BYTES {
                more = true;
                break;
            }
            start = row.get(0)?;
            count += 1;
        }
        Ok(HistoryPage {
            entries: read_between(&tx, id, start, end)?,
            before: more.then_some(start as u64),
            revision,
        })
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
            .insert_context(id, all.clone(), bytes, from > 1);
        Ok(all)
    }
}
