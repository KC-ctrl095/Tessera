//! Which chats a start of the server has something to do for (`sessions.awake`:
//! 1, or 0 for one at rest), and those of which nobody knows, because an older
//! Tessera wrote them last (NULL). `engine/settle.rs` says what is to be done.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::OpenFlags;
use tessera_proto::SessionKind;

use super::*;

/// So many of the chats used last a start settles before the server opens: they
/// are what is looked at first, and what a stop has cut off is among them.
pub(crate) const USED_LAST: usize = 300;

/// A chat nobody knows of is NULL there, for whatever an older Tessera writes
/// (it leaves the summary to a trigger, see `sessions_listed_update`). The index
/// holds only those a start looks at.
pub(super) const SCHEMA: &str = "
CREATE TRIGGER IF NOT EXISTS sessions_awake_update AFTER UPDATE OF info ON sessions
 WHEN NEW.summary IS OLD.summary AND NEW.awake IS NOT NULL BEGIN
  UPDATE sessions SET awake=NULL WHERE id=NEW.id;
END;
CREATE INDEX IF NOT EXISTS sessions_awake ON sessions(awake,id) WHERE awake IS NOT 0;";

/// Those that are not at rest (`?1`: 1, or NULL for those nobody knows of).
pub(super) const AWAKE: &str = "SELECT id FROM sessions WHERE awake IS NOT 0 AND awake IS ?1";

/// The rows themselves are gone through, as they lie in the file, and no index:
/// on a cold disk one after the other takes less than back and forth.
pub(super) const UNKNOWN: &str = "SELECT id, coalesce(summary, info) FROM sessions NOT INDEXED WHERE awake IS NULL ORDER BY rowid";

/// A queue with something in it. (What was sent lately stands behind that.)
const QUEUED: &str = r#"SELECT session_id FROM session_queues
    WHERE instr(data, '{"now":[],"steer":[],"followups":[],"delivering":[]') != 1"#;

/// What a start has to settle.
#[derive(Default)]
pub(crate) struct ToSettle {
    /// Before the server opens, in their order.
    pub now: Vec<String>,
    /// Behind the open port: a person's own chats first, then the newest.
    pub later: Vec<String>,
    /// Chats with a message that waits (they are among `now`).
    pub queued: HashSet<String>,
}

/// A chat that was settled, for the database.
pub(crate) struct Settled {
    pub id: String,
    /// What stood in `awake` when it was read.
    pub known: Option<bool>,
    pub awake: bool,
    /// What changed.
    pub info: Option<SessionInfo>,
    pub state: Option<String>,
}

impl Settled {
    /// It was deleted meanwhile.
    pub fn gone(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            known: None,
            awake: false,
            info: None,
            state: None,
        }
    }
}

type Settle = Box<dyn Fn(&str) -> Result<()> + Send + Sync>;

/// The chats this start hasn't settled yet, and who does it.
#[derive(Default)]
pub(crate) struct Unsettled {
    any: AtomicBool,
    ids: Mutex<HashSet<String>>,
    settle: OnceLock<Settle>,
}

impl Unsettled {
    pub fn any(&self) -> bool {
        self.any.load(Ordering::Acquire)
    }

    pub fn has(&self, id: &str) -> bool {
        self.any() && self.ids.lock().contains(id)
    }

    pub fn are(&self, chats: impl Iterator<Item = String>) {
        let mut ids = self.ids.lock();
        *ids = chats.collect();
        self.any.store(!ids.is_empty(), Ordering::Release);
    }

    pub fn is_settled(&self, id: &str) {
        let mut ids = self.ids.lock();
        ids.remove(id);
        if ids.is_empty() {
            *ids = HashSet::new();
            self.any.store(false, Ordering::Release);
        }
    }

    pub fn settled_by(&self, settle: impl Fn(&str) -> Result<()> + Send + Sync + 'static) {
        let _ = self.settle.set(Box::new(settle));
    }

    /// Nobody reads a chat before that.
    pub(super) fn first(&self, id: &str) -> Result<()> {
        match self.settle.get() {
            Some(settle) if self.has(id) => settle(id),
            _ => Ok(()),
        }
    }
}

/// Reads what is settled next on a connection of its own, so that it is in the
/// system's memory when the chats' connection asks for it.
pub(crate) struct ReadsAhead(Connection);

impl ReadsAhead {
    /// How many of these it got to within `step`.
    pub fn read(&mut self, ids: &[String], step: Duration) -> usize {
        let began = Instant::now();
        let mut read = 0;
        for id in ids {
            let size = self.0.prepare_cached(
                "SELECT length(CAST(s.info AS BLOB) || CAST(t.internal AS BLOB))
                 FROM sessions s JOIN session_state t ON t.id = s.id WHERE s.id = ?1",
            );
            // (What it can't read the chats' connection says.)
            let _ = size.and_then(|mut q| q.query_row([id], |r| r.get::<_, i64>(0)));
            read += 1;
            if began.elapsed() >= step {
                break;
            }
        }
        read
    }
}

impl Store {
    /// A connection that only reads, beside the one the chats use. (None: the
    /// database is in memory.)
    fn a_reader(&self) -> Option<Connection> {
        let path = {
            let conn = self.conn.lock();
            conn.path().filter(|p| !p.is_empty())?.to_owned()
        };
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        conn.busy_timeout(BUSY).ok()?;
        conn.pragma_update(None, "cache_size", -256).ok()?;
        Some(conn)
    }

    pub(crate) fn reads_ahead(&self) -> Option<ReadsAhead> {
        self.a_reader().map(ReadsAhead)
    }

    /// What a start looks at: only chats that were in the middle of something,
    /// that nobody knows of, or that are `planned`.
    pub(crate) fn to_settle(&self, planned: &HashSet<String>) -> Result<ToSettle> {
        store_call!(self.to_settle(planned));
        let conn = self.conn.lock();
        let ids = |sql: &str, params: &[&dyn rusqlite::ToSql]| {
            conn.prepare(sql)?
                .query_map(params, |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<HashSet<_>>>()
        };
        let queued = ids(QUEUED, &[])?;
        let mut now = ids(AWAKE, &[&1])?;
        now.extend(queued.iter().chain(planned).cloned());
        let unknown = ids(&format!("{AWAKE} LIMIT 1"), &[&rusqlite::types::Null])?;
        let mut later = Vec::new();
        if !unknown.is_empty() {
            let mut stmt = conn.prepare(UNKNOWN)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                // (One that can't be read is told of when somebody asks for it.)
                let info = serde_json::from_str::<SessionInfo>(row.get_ref(1)?.as_str()?).ok();
                let told = info.as_ref().is_some_and(crate::engine::names_a_password);
                // Who asked a bot stands in its room, not in what the lists know.
                // (A task's name stands in each of its runs, and those may be
                // thousands: they are only the first of the others.)
                let first = info.as_ref().is_some_and(|i| {
                    i.kind == SessionKind::Channel
                        || crate::engine::at_work(i)
                        || (told && i.kind != SessionKind::Job)
                });
                if first {
                    now.insert(id);
                } else if !now.contains(&id) {
                    let own = told || info.as_ref().is_some_and(|i| i.kind == SessionKind::Chat);
                    later.push((info.map_or(0, |i| i.updated_at), own, id));
                }
            }
            later.sort_unstable_by(|a, b| b.cmp(a));
            now.extend(later.drain(..later.len().min(USED_LAST)).map(|(.., id)| id));
            later.sort_by_key(|(_, own, _)| !own);
        }
        let mut now: Vec<_> = now.into_iter().collect();
        now.sort_unstable();
        Ok(ToSettle {
            now,
            later: later.into_iter().map(|(.., id)| id).collect(),
            queued,
        })
    }

    /// Together, each as it was read or not at all: another program may have
    /// come to one first.
    pub(crate) fn put_settled(&self, chats: &[Settled]) -> Result<()> {
        store_call!(self.put_settled(chats));
        let new = |c: &&Settled| c.known != Some(c.awake) || c.info.is_some() || c.state.is_some();
        if !chats.iter().any(|c| new(&c)) {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for chat in chats.iter().filter(new) {
            if let Some(info) = &chat.info {
                let mut info = info.clone();
                forget_live(&mut info);
                let (whole, summary) = whole_and_summary(info)?;
                tx.prepare_cached(
                    "UPDATE sessions SET info = ?2, summary = ?3 WHERE id = ?1 AND awake IS ?4",
                )?
                .execute(params![chat.id, whole, summary, chat.known])?;
            }
            if let Some(state) = &chat.state {
                tx.prepare_cached(
                    "UPDATE session_state SET internal = ?2 WHERE id = ?1
                     AND EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND awake IS ?3)",
                )?
                .execute(params![
                    chat.id,
                    fitted(state.clone(), 0),
                    chat.known
                ])?;
            }
            // (Last: this is what the two before ask for.)
            tx.prepare_cached("UPDATE sessions SET awake = ?2 WHERE id = ?1 AND awake IS ?3")?
                .execute(params![chat.id, chat.awake, chat.known])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// The chats at rest, for a start that looks whether they are.
    #[cfg(debug_assertions)]
    pub(crate) fn resting(&self) -> Result<Vec<(SessionInfo, SessionInternal)>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT s.info, t.internal, t.revision FROM sessions s
             JOIN session_state t ON t.id = s.id WHERE s.awake = 0",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.map(|row| read_chat(row?)).collect()
    }

    pub(crate) fn no_chats(&self) -> Result<bool> {
        let any = "SELECT EXISTS(SELECT 1 FROM sessions)";
        Ok(!self
            .conn
            .lock()
            .query_row(any, [], |r| r.get::<_, bool>(0))?)
    }

    /// The folders of chats that have a Claude Code conversation, those used
    /// last first, each told once. Read beside the chats, a few at a time: it
    /// takes the whole state of every chat there is.
    pub(crate) fn claude_code_folders(
        &self,
        mut tell: impl FnMut(&str) -> Result<()>,
    ) -> Result<()> {
        const AT_ONCE: usize = 64;
        let beside = self.a_reader();
        let (mut before, mut told) = (i64::MAX, HashSet::new());
        loop {
            let began = Instant::now();
            let rows = {
                let conn = beside.is_none().then(|| self.conn.lock());
                let conn = beside.as_ref().or(conn.as_deref()).expect("one of the two");
                // (Looking for the word takes a tenth of reading all of it.)
                let mut q = conn.prepare_cached(
                    "SELECT s.rowid, CASE WHEN instr(t.internal, '\"claude_code') = 0 THEN NULL
                         WHEN json_valid(t.internal) AND json_valid(s.info)
                          AND (json_extract(t.internal, '$.claude_code') IS NOT NULL
                               OR json_extract(t.internal, '$.claude_code_bots') IS NOT NULL)
                         THEN json_extract(s.info, '$.cwd') END
                     FROM sessions s JOIN session_state t ON t.id = s.id
                     WHERE s.rowid < ?1 ORDER BY s.rowid DESC LIMIT ?2",
                )?;
                q.query_map(params![before, AT_ONCE as i64], |r| {
                    Ok((r.get(0)?, r.get::<_, Option<String>>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<(i64, _)>>>()?
            };
            let Some((last, _)) = rows.last() else {
                return Ok(());
            };
            before = *last;
            for folder in rows.iter().filter_map(|(_, folder)| folder.as_ref()) {
                if told.insert(folder.clone()) {
                    tell(folder)?;
                }
            }
            if beside.is_some() {
                std::thread::sleep(began.elapsed() / 4);
            }
        }
    }
}
