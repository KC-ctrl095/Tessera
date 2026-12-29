//! Search has its own WAL reader. Neither ranking nor a backlog belongs on
//! the connection serving chat history.

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::Weak;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::MutexGuard;
use rusqlite::{ErrorCode, OpenFlags};
use tessera_proto::{FileHit, NoteHit, SharedFile};

use super::*;

pub(super) fn indexed_through(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'fts_upto'",
        [],
        |r| r.get(0),
    )
}

/// The index goes that far now. (What stands behind the number stays: `to_list`.)
pub(super) fn indexed_now(conn: &Connection, id: i64) -> rusqlite::Result<usize> {
    conn.execute(
        "UPDATE meta SET value = ?1 || ltrim(value, '0123456789') WHERE key = 'fts_upto'",
        [id.to_string()],
    )
}

/// Whether `said` and `old_pictures` hold all that is in the index (`to_list`).
fn listed(conn: &Connection) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT value LIKE '% listed' FROM meta WHERE key = 'fts_upto'")?
        .query_row([], |r| r.get(0))
}

/// Behind which message `list_older` goes on (`None`: all are listed). That
/// stands behind the number of the index's mark: "1000 to 512", and in the end
/// "1000 listed". An older Tessera reads over it, and writes the number alone
/// when it changed anything. Then all is looked at again, and the index is
/// written anew (`clean_step`): the older one gives a number a second time when
/// the newest message was taken back, and the first copy, which the index only
/// marked as gone, would be found again when a password is taken out of the second.
fn to_list(conn: &Connection) -> rusqlite::Result<Option<i64>> {
    let mark: String =
        conn.query_row("SELECT value FROM meta WHERE key = 'fts_upto'", [], |r| {
            r.get(0)
        })?;
    if let Some((_, place)) = mark.split_once(' ') {
        return Ok(place.strip_prefix("to ").and_then(|id| id.parse().ok()));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "UPDATE meta SET value = value || ' to 0' WHERE key = 'fts_upto' AND value NOT LIKE '% %';
         DELETE FROM meta WHERE key IN ('fts_clean', 'fts_cleaning');",
    )?;
    tx.commit()?;
    Ok(Some(0))
}

/// The two lists, and which messages (`e`) belong there: what people and agents
/// said, and the person's with a picture the index has no word for. (A picture
/// stands in front of its words. So these are asked first, and it is read once:
/// `AND` would read it for both.)
fn lists() -> [(&'static str, String); 2] {
    let old_picture =
        format!("iif(e.kind = 'user', iif(instr(e.text, '[Attached image') = 0, {PICTURE}, 0), 0)");
    [
        ("said", "e.kind IN ('user','assistant')".into()),
        ("old_pictures", old_picture),
    ]
}

fn pending(conn: &Connection) -> rusqlite::Result<bool> {
    remaining(conn, indexed_through(conn)?)
}

fn remaining(conn: &Connection, last: i64) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM entries WHERE id > ?1)",
        [last],
        |r| r.get(0),
    )
}

/// Limit each transaction by rows and text (always take one whole entry).
/// Read the durable mark inside the write transaction. Another Store may
/// have advanced it, or lowered it after a rewind and rowid reuse.
fn index_batch(conn: &Connection) -> rusqlite::Result<bool> {
    // Don't wait for another process to write. A busy snapshot simply
    // retries in a later batch with a fresh mark.
    let tx = conn.unchecked_transaction()?;
    let first = indexed_through(&tx)?;
    let mut last = first;
    let mut bytes = 0;
    {
        let mut stmt = tx.prepare_cached(
            "SELECT id, octet_length(text) FROM entries WHERE id > ?1 ORDER BY id LIMIT 64",
        )?;
        let mut rows = stmt.query([first])?;
        while let Some(row) = rows.next()? {
            bytes += row.get::<_, usize>(1)?;
            if bytes > 64 * 1024 && last != first {
                break;
            }
            last = row.get(0)?;
        }
    }
    if last == first {
        return Ok(false);
    }
    let more = remaining(&tx, last)?;
    // FTS5's automatic merge can do hundreds of pages at commit even
    // for a tiny insert. During catch-up spread that work across batches
    // and restore SQLite's default before committing the transaction.
    let backlog = more && remaining(&tx, last + 1000)?;
    if backlog {
        tx.execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('automerge',0)")?;
    }
    tx.execute(
        "INSERT INTO entries_fts(rowid, text) SELECT id, text FROM entries WHERE id > ?1 AND id <= ?2",
        params![first, last],
    )?;
    for (table, which) in lists() {
        tx.execute(
            &format!(
                "INSERT OR IGNORE INTO {table}(id)
                 SELECT e.id FROM entries e WHERE e.id > ?1 AND e.id <= ?2 AND {which}"
            ),
            params![first, last],
        )?;
    }
    indexed_now(&tx, last)?;
    if backlog {
        tx.execute_batch(
            "INSERT INTO entries_fts(entries_fts,rank) VALUES ('merge',12);
             INSERT INTO entries_fts(entries_fts,rank) VALUES ('automerge',4);",
        )?;
    }
    tx.commit()?;
    Ok(more)
}

/// New messages go into the index together, after this time or as soon as there
/// is this much text of them: one alone costs as much as twenty. Nobody notices:
/// whoever searches has those that wait taken in first (`take_in`).
const TOGETHER: Duration = Duration::from_secs(10);
const ENOUGH: usize = 128 * 1024;
/// Between two batches of new messages.
const NEXT_BATCH: Duration = Duration::from_millis(2);
/// Between two steps of cleaning.
const CLEAN_REST: Duration = Duration::from_millis(500);
const MOST_REST: Duration = Duration::from_secs(5);
/// Index pages a step of cleaning writes: every step also writes a page for
/// each part of the index, so that small ones would write far more in all.
const CLEAN_PAGES: i64 = 64;

/// How long a search may look, once it is its turn.
const LOOKS: Duration = Duration::from_millis(1250);
/// How much later its answer may come. A look ends between two messages, and on
/// a slow disk each may be a place of its own: whoever stops waiting together
/// with the look never gets what it found.
const LATE: Duration = Duration::from_secs(2);
/// With as many chats as are shown, a person's search counts on for this long.
const COUNTS: Duration = Duration::from_millis(400);
/// What commands printed is looked through for so long at least, where nobody
/// said the words: finding that out may have taken all the time there was.
const PRINTED: Duration = Duration::from_millis(600);
/// How long it waits for its turn: a step of cleaning an old index, or one of
/// emptying the log, may take that long on a slow disk.
const WAITS: Duration = Duration::from_secs(4);
/// How long of that for the chats, to have their newest messages taken in.
pub(super) const WRITER: Duration = Duration::from_secs(1);
/// How long the worker reads on after an answer that was cut off.
const READS_ON: Duration = Duration::from_secs(3);
/// How long a step of listing older messages reads.
const LISTS: Duration = Duration::from_millis(250);

/// Whether this stands in `meta`: "fts_clean", every word taken out of the index
/// before `replace_entry` removed them for good is gone from its pages, or
/// "fts_cleaning", that has begun (`clean_step`).
pub(super) fn is_set(conn: &Connection, key: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM meta WHERE key = ?1)",
        [key],
        |r| r.get(0),
    )
}

/// One step of writing the whole index anew, which leaves such words behind
/// (once for each database, a few pages at a time). The next start goes on with
/// it: begun anew each time, it would never be through on a computer that is
/// switched off often. True while there is more to do.
fn clean_step(conn: &Connection) -> rusqlite::Result<bool> {
    if is_set(conn, "fts_clean")? {
        return Ok(false);
    }
    let begun = is_set(conn, "fts_cleaning")?;
    let tx = conn.unchecked_transaction()?;
    // FTS5's own way: a number below zero starts it, others go on with it,
    // until a step changes next to nothing. (It wants four parts to put
    // together. Where new messages lie in two or three while as many old ones
    // are not through, a step would change nothing either: two are enough here.)
    tx.execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('usermerge',2)")?;
    let before = tx.total_changes();
    tx.execute(
        "INSERT INTO entries_fts(entries_fts,rank) VALUES ('merge',?1)",
        [if begun { CLEAN_PAGES } else { -CLEAN_PAGES }],
    )?;
    let more = tx.total_changes() - before >= 2;
    tx.execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('usermerge',4)")?;
    tx.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES (?1, '1')",
        [if more { "fts_cleaning" } else { "fts_clean" }],
    )?;
    tx.commit()?;
    Ok(more)
}

/// The next piece of work on the index: whether all new messages are in it, and
/// when the piece after it is due (`None`: that was all). New messages don't
/// wait for `due`, the cleaning does. Merging copies words to new pages: the old
/// ones are overwritten, or a password taken out later would still stand on them.
fn work(conn: &Connection, due: Instant) -> rusqlite::Result<(bool, Option<Instant>)> {
    let start = Instant::now();
    conn.execute_batch("PRAGMA secure_delete = ON")?;
    let next = index_batch(conn).and_then(|more| {
        if more {
            return Ok((false, Some(Instant::now() + NEXT_BATCH)));
        }
        if start < due {
            return Ok((true, Some(due)));
        }
        // Nobody waits for the cleaning: a slow disk is left alone longer.
        let more = clean_step(conn)?;
        let rest = (start.elapsed() * 20).clamp(CLEAN_REST, MOST_REST);
        Ok((true, more.then(|| Instant::now() + rest)))
    });
    conn.execute_batch("PRAGMA secure_delete = FAST")?;
    next
}

/// Takes in the messages that wait, for somebody who searches: a moment's
/// work, and what is left of a long backlog goes on behind them.
fn take_in(writer: &Mutex<Connection>, waiting: &AtomicUsize) {
    let taken = waiting.load(Ordering::Acquire);
    // (Chats may be writing, which takes its time on a slow disk.)
    let mut until = Instant::now() + WRITER;
    let mut begun = false;
    while taken > 0 && Instant::now() < until {
        let Some(conn) = writer.try_lock_until(until) else {
            return;
        };
        if !std::mem::replace(&mut begun, true) {
            until = Instant::now() + Duration::from_millis(100);
        }
        match work(&conn, until) {
            Ok((false, _)) => continue,
            Ok((true, _)) => {
                waiting.fetch_sub(taken, Ordering::AcqRel);
            }
            Err(e) => tracing::warn!("could not update the search index: {e}"),
        }
        return;
    }
}

/// Lists what is in the index from an older Tessera (`to_list`): what people and
/// agents said, and messages whose picture has no word there, as it was before
/// 0.3.0 for one without a note. The messages stay as they are: a password in
/// words the index was told a second time would stay there when it is taken out.
/// Looked for on a connection of its own (`old`) so that no chat waits, a few at
/// a time or as many as it gets to within `step`: who takes a password out waits
/// for whoever reads (`log_emptied`).
fn list_older(
    old: &Connection,
    writer: &Weak<Mutex<Connection>>,
    step: Duration,
) -> rusqlite::Result<()> {
    const AT_ONCE: usize = 256;
    old.busy_timeout(BUSY)?;
    old.pragma_update(None, "cache_size", -256)?;
    let which = lists().map(|(_, which)| which).join(", ");
    let mut look = old.prepare(&format!(
        "SELECT e.id, {which} FROM entries e WHERE e.id > ?1 ORDER BY e.id"
    ))?;
    // (None: the store is closed.)
    while let Some(conn) = writer.upgrade() {
        let Some(from) = to_list(&conn.lock())? else {
            break;
        };
        drop(conn);
        let start = Instant::now();
        let (mut seen, mut listed) = (0, [Vec::new(), Vec::new()]);
        let mut place = String::from("listed");
        let mut rows = look.query([from])?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            for (i, ids) in listed.iter_mut().enumerate() {
                if row.get(i + 1)? {
                    ids.push(id);
                }
            }
            seen += 1;
            if seen == AT_ONCE || start.elapsed() >= step {
                place = format!("to {id}");
                break;
            }
        }
        drop(rows);
        if let Some(conn) = writer.upgrade() {
            let conn = conn.lock();
            let tx = conn.unchecked_transaction()?;
            // (An older Tessera that wrote meanwhile took the place away: then
            // what was read may be something else by now.)
            let stands = tx.execute(
                "UPDATE meta SET value = CAST(value AS INTEGER) || ' ' || ?1
                 WHERE key = 'fts_upto' AND value LIKE '% to ' || ?2",
                params![place, from],
            )?;
            for ((table, _), ids) in lists().iter().zip(listed) {
                if stands > 0 {
                    // (One may be gone since.)
                    tx.execute(
                        &format!(
                            "INSERT OR IGNORE INTO {table}(id)
                             SELECT id FROM entries WHERE id IN (SELECT value FROM json_each(?1))"
                        ),
                        [format!("{ids:?}")],
                    )?;
                }
            }
            tx.commit()?;
        }
        if place != "listed" {
            // Nobody waits for it: a slow disk is left alone longer.
            thread::sleep((start.elapsed() * 20).clamp(CLEAN_REST / 4, MOST_REST));
        }
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Results {
    pub hits: Vec<(SearchHit, u64)>,
    pub catching_up: bool,
    pub cut_short: bool,
    /// What it took, in steps of SQLite's machine.
    #[cfg(test)]
    steps: i32,
}

impl Results {
    fn timeout() -> Self {
        Self {
            cut_short: true,
            ..Self::default()
        }
    }
}

struct Query {
    words: Vec<Word>,
    session: Option<String>,
    since: i64,
    limit: u32,
    /// A person looks for a chat: one hit for each (`find_chats`).
    chats: bool,
    deadline: Instant,
}

// A slow disk, for the tests: how long a look stands still whenever it is
// asked whether its time is up.
#[cfg(test)]
thread_local!(static SLOW: Cell<Duration> = const { Cell::new(Duration::ZERO) });

enum Request {
    /// There is a first new message, enough of them, or a log to be emptied.
    Index,
    /// All new messages now, for somebody who looks into the index themselves.
    TakeIn(SyncSender<()>),
    /// It is told when it is its turn (`None`), then what was found.
    Search(Query, SyncSender<Option<Result<Results>>>),
}

/// Empties the write-ahead log, which still holds what was overwritten. False:
/// somebody reads it, or writes it back, right now.
pub(super) fn log_emptied(conn: &Connection) -> bool {
    let busy = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0));
    busy == Ok(0_i64)
}

pub(super) struct Reader {
    requests: SyncSender<Request>,
    /// How many wait for the worker or its connection: it reads on only while
    /// nobody does (`Query::read_on`).
    pub(super) wanted: Arc<AtomicUsize>,
    index_queued: Arc<AtomicBool>,
    /// How much text of new messages waits for the index.
    waiting: Arc<AtomicUsize>,
    /// The log is still to be emptied (`empty_log_later`).
    log_waits: Arc<AtomicBool>,
    snapshot: Option<Arc<Mutex<Connection>>>,
    /// What looking for files took, in steps of SQLite's machine.
    #[cfg(test)]
    pub(super) looked: std::sync::atomic::AtomicI32,
    /// How many messages were read on.
    #[cfg(test)]
    pub(super) read_on: Arc<AtomicUsize>,
    /// A slow disk (`SLOW`), in microseconds.
    #[cfg(test)]
    pub(super) slow: Arc<AtomicUsize>,
}

/// The store closes: nobody waits for what is still read.
impl Drop for Reader {
    fn drop(&mut self) {
        self.wanted.fetch_add(1, Ordering::AcqRel);
    }
}

impl Reader {
    pub(super) fn open(writer: &Arc<Mutex<Connection>>) -> Result<Self> {
        let db = writer.lock();
        let to_list = to_list(&db)?;
        let mut more = pending(&db)? || !is_set(&db, "fts_clean")?;
        // Only the in-memory test store has no file to open a second time.
        let path = db.path().filter(|s| !s.is_empty());
        let snapshot = if let Some(path) = path {
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.busy_timeout(Duration::from_millis(20))?;
            let journal: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
            anyhow::ensure!(journal == "wal", "History search needs a WAL database");
            Some(Arc::new(Mutex::new(conn)))
        } else {
            None
        };
        // While draining an old backlog, checkpoint the WAL outside the
        // chat mutex. Only this temporary handle opts out of automatic
        // checkpoints. Normal writes keep their existing durability policy.
        let mut backfill = if let Some(path) = path.filter(|_| more) {
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            conn.busy_timeout(Duration::ZERO)?;
            conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0;")?;
            Some(conn)
        } else {
            None
        };
        if let Some(path) = path.filter(|_| to_list.is_some()) {
            let old = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let writer = Arc::downgrade(writer);
            thread::Builder::new()
                .name("history-older".into())
                .spawn(move || {
                    if let Err(e) = list_older(&old, &writer, LISTS) {
                        tracing::warn!("could not list the older messages: {e}");
                    }
                })?;
        }
        drop(db);
        let reader = Arc::downgrade(snapshot.as_ref().unwrap_or(writer));
        let writer = Arc::downgrade(writer);
        // Keep one worker per store, with a bounded queue. Process a search
        // between batches so its snapshot never pins a growing bulk-write
        // WAL. Sleeping and ranking never hold the chat connection.
        let (requests, queue) = mpsc::sync_channel(2);
        let index_queued = Arc::new(AtomicBool::new(false));
        let queued = index_queued.clone();
        let waiting = Arc::new(AtomicUsize::new(0));
        let waits = waiting.clone();
        let log_waits = Arc::new(AtomicBool::new(false));
        let log = log_waits.clone();
        let wanted = Arc::new(AtomicUsize::new(0));
        let others = wanted.clone();
        let beside = snapshot.is_some();
        #[cfg(test)]
        let read_on = Arc::new(AtomicUsize::new(0));
        #[cfg(test)]
        let messages = read_on.clone();
        #[cfg(test)]
        let slow = Arc::new(AtomicUsize::new(0));
        #[cfg(test)]
        let slowed = slow.clone();
        thread::Builder::new()
            .name("history-search".into())
            .spawn(move || {
                let (mut batches, mut due) = (0u32, Instant::now());
                // Somebody else was writing: the messages are tried again at once.
                let mut behind = false;
                // When the new messages that wait are taken in.
                let mut together: Option<Instant> = None;
                // What was asked last, if its answer was cut off.
                let mut cut_off: Option<Query> = None;
                loop {
                    // Whatever waits has its time, also what a search didn't get
                    // to and what woke nobody.
                    together = (waits.load(Ordering::Acquire) > 0)
                        .then(|| together.unwrap_or_else(|| Instant::now() + TOGETHER));
                    let next = match (more, together) {
                        (true, _) if behind => Some(Instant::now() + NEXT_BATCH),
                        (true, new) => Some(new.map_or(due, |new| new.min(due))),
                        (false, new) => new,
                    };
                    if let Some(query) = cut_off.take()
                        && others.load(Ordering::Acquire) == 0
                        && let Some(reader) = reader.upgrade()
                    {
                        let conn = reader.lock();
                        let _read = query.read_on(&conn, &others);
                        let _ = conn.progress_handler(0, None::<fn() -> bool>);
                        #[cfg(test)]
                        messages.fetch_add(_read, Ordering::AcqRel);
                    }
                    let request = if let Some(at) = next {
                        match queue.recv_timeout(at.saturating_duration_since(Instant::now())) {
                            Ok(req) => Some(req),
                            Err(mpsc::RecvTimeoutError::Timeout) => None,
                            Err(_) => break,
                        }
                    } else {
                        let Ok(req) = queue.recv() else { break };
                        Some(req)
                    };
                    if let Some(Request::Search(..) | Request::TakeIn(_)) = &request {
                        others.fetch_sub(1, Ordering::AcqRel);
                        let Some(writer) = writer.upgrade() else {
                            break;
                        };
                        take_in(&writer, &waits);
                    }
                    match request {
                        Some(Request::Search(mut query, reply)) => {
                            let Some(reader) = reader.upgrade() else {
                                break;
                            };
                            let conn = reader.lock();
                            let _ = reply.send(None);
                            query.deadline = Instant::now() + LOOKS;
                            #[cfg(test)]
                            SLOW.set(Duration::from_micros(slowed.load(Ordering::Acquire) as u64));
                            let result = query.run(&conn);
                            let _ = conn.progress_handler(0, None::<fn() -> bool>);
                            more |= log.load(Ordering::Acquire)
                                || result.as_ref().is_ok_and(|r| r.catching_up);
                            let cut_short = result.as_ref().is_ok_and(|r| r.cut_short);
                            let _ = reply.send(Some(result));
                            cut_off = Some(query).filter(|q| q.chats && cut_short && beside);
                            continue;
                        }
                        Some(Request::TakeIn(reply)) => {
                            more |= log.load(Ordering::Acquire);
                            let _ = reply.send(());
                            continue;
                        }
                        Some(Request::Index) => {
                            queued.store(false, Ordering::Release);
                            if !log.load(Ordering::Acquire)
                                && waits.load(Ordering::Acquire) < ENOUGH
                            {
                                continue;
                            }
                        }
                        None => (),
                    }
                    together = None;
                    let taken = waits.load(Ordering::Acquire);
                    let Some(writer) = writer.upgrade() else {
                        break;
                    };
                    // Give foreground writes priority. Don't let a busy chat
                    // connection hold up a search already waiting behind us.
                    let Some(conn) = writer.try_lock_for(Duration::from_millis(2)) else {
                        (more, behind) = (true, true);
                        continue;
                    };
                    behind = false;
                    more = match work(backfill.as_ref().unwrap_or(&conn), due) {
                        Ok((all_in, next)) => {
                            if all_in {
                                waits.fetch_sub(taken, Ordering::AcqRel);
                            }
                            // The index is written anew: what only the old one
                            // had leaves the disk before anybody is told so.
                            if next.is_none() && backfill.is_some() {
                                log.store(true, Ordering::Release);
                            }
                            due = next.unwrap_or(due);
                            next.is_some()
                        }
                        Err(e) if e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => {
                            behind = true;
                            true
                        }
                        Err(e) => {
                            tracing::warn!("could not update the search index: {e}");
                            false
                        }
                    };
                    // None of ours reads or writes now. For anybody else no chat waits.
                    if log.load(Ordering::Acquire) {
                        let _ = conn.busy_timeout(Duration::ZERO);
                        if log_emptied(&conn) {
                            log.store(false, Ordering::Release);
                        } else if !more {
                            (more, due) = (true, Instant::now() + CLEAN_REST);
                        }
                        let _ = conn.busy_timeout(BUSY);
                    }
                    drop(conn);
                    if let Some(db) = &backfill {
                        batches += 1;
                        // Keep the WAL small so a foreground append does
                        // not trip SQLite's own thousand-page checkpoint.
                        if !more || batches.is_multiple_of(4) {
                            let _ = db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
                        }
                        if !more {
                            backfill = None;
                        }
                    }
                }
            })?;
        Ok(Self {
            requests,
            wanted,
            index_queued,
            waiting,
            log_waits,
            snapshot,
            #[cfg(test)]
            looked: Default::default(),
            #[cfg(test)]
            read_on,
            #[cfg(test)]
            slow,
        })
    }

    /// The connection that reads beside the chats. (None: the test store in
    /// memory has no other.)
    pub(super) fn snapshot(&self) -> Option<MutexGuard<'_, Connection>> {
        let reader = self.snapshot.as_ref()?;
        self.wanted.fetch_add(1, Ordering::AcqRel);
        let conn = reader.lock();
        self.wanted.fetch_sub(1, Ordering::AcqRel);
        Some(conn)
    }

    /// Somebody was in the way of `log_emptied`: again as soon as they are done.
    pub(super) fn empty_log_later(&self) {
        self.log_waits.store(true, Ordering::Release);
        self.wake();
    }

    /// A message with this much text is new.
    pub(super) fn index_later(&self, text: usize) {
        let text = text.max(1);
        let waiting = self.waiting.fetch_add(text, Ordering::AcqRel);
        // The worker sleeps through those in between.
        if waiting == 0 || (waiting < ENOUGH && waiting + text >= ENOUGH) {
            self.wake();
        }
    }

    fn wake(&self) {
        if !self.index_queued.swap(true, Ordering::AcqRel)
            && self.requests.try_send(Request::Index).is_err()
        {
            // A full queue includes a search, which takes the messages in.
            self.index_queued.store(false, Ordering::Release);
        }
    }

    /// The new messages are in the index now, for whoever asks it without the
    /// worker. (Or that took too long. It goes on with them.)
    pub(super) fn take_in(&self) -> Result<()> {
        if self.waiting.load(Ordering::Acquire) > 0 {
            let (reply, done) = mpsc::sync_channel(1);
            if self.send(Request::TakeIn(reply), Instant::now() + WAITS)? {
                let _ = done.recv_timeout(LOOKS);
            }
        }
        Ok(())
    }

    /// False: too many others wait already.
    fn send(&self, mut request: Request, until: Instant) -> Result<bool> {
        self.wanted.fetch_add(1, Ordering::AcqRel);
        let sent = loop {
            match self.requests.try_send(request) {
                // (The worker takes it off again.)
                Ok(()) => return Ok(true),
                Err(TrySendError::Full(back)) if Instant::now() < until => {
                    request = back;
                    thread::sleep(Duration::from_millis(10));
                }
                Err(TrySendError::Full(_)) => break Ok(false),
                Err(TrySendError::Disconnected(_)) => break Err(anyhow!("History search stopped")),
            }
        };
        self.wanted.fetch_sub(1, Ordering::AcqRel);
        sent
    }

    fn search(&self, query: Query) -> Result<Results> {
        let turn = Instant::now() + WAITS;
        let (reply, result) = mpsc::sync_channel(2);
        if !self.send(Request::Search(query, reply), turn)? {
            return Ok(Results::timeout());
        }
        // Bound the caller too, even inside a single slow FTS operation
        // or disk read where SQLite cannot yet run its progress handler.
        let mut until = turn;
        loop {
            match result.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(None) => until = Instant::now() + LOOKS + LATE,
                Ok(Some(result)) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => return Ok(Results::timeout()),
                Err(e) => return Err(e.into()),
            }
        }
    }
}

impl Store {
    pub(crate) fn recall_search(
        &self,
        query: &str,
        session: Option<&str>,
        since: Option<u64>,
        limit: u32,
    ) -> Result<Results> {
        store_call!(self.recall_search(query, session, since, limit));
        let words = words(query);
        if words.is_empty() || session.is_some_and(|s| self.is_private(s)) {
            return Ok(Results::default());
        }
        self.search.search(Query {
            words,
            session: session.map(str::to_owned),
            since: since.unwrap_or(0) as i64,
            limit,
            chats: false,
            deadline: Instant::now() + LOOKS,
        })
    }

    /// The apps' search: the chats where somebody said the words, the newest
    /// first, one hit for each. What a command printed counts only when
    /// nobody said them, what a tool was called with never.
    pub fn find_chats(&self, query: &str, limit: u32) -> Result<Vec<SearchHit>> {
        store_call!(self.find_chats(query, limit));
        let words = words(query);
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let deadline = Instant::now() + LOOKS;
        let found = self.search.search(Query {
            words,
            session: None,
            since: 0,
            limit,
            chats: true,
            deadline,
        })?;
        // Its time was up before the first one: that isn't "nothing there". (Two thousand that only have the words in what
        // a tool was called with are looked at in time, and then there is nothing.)
        anyhow::ensure!(
            !found.cut_short || !found.hits.is_empty() || Instant::now() < deadline,
            "The messages couldn't be searched in time. Try again."
        );
        Ok(found.hits.into_iter().map(|(hit, _)| hit).collect())
    }

    /// The pictures, videos and other files of the chats, the newest first: by
    /// their names and by what was written with them. A word for a kind of
    /// them ("photos", "files") finds the newest of that kind.
    pub fn find_shared(&self, query: &str, limit: usize) -> Result<Vec<FileHit>> {
        store_call!(self.find_shared(query, limit));
        let query = query.to_lowercase();
        let asked = query.split_whitespace();
        let (kinds, words): (Vec<&str>, Vec<&str>) = asked.partition(|w| kind_of(w).is_some());
        let kind = kinds.first().and_then(|w| kind_of(w));
        if kind.is_none() && words.iter().all(|w| w.chars().count() < 2) {
            return Ok(Vec::new());
        }
        let is_kind = |mime: &str| kind.unwrap_or_default().iter().any(|k| mime.starts_with(k));
        // A picture sent with a message stands in it, not in a file.
        let pictures = kind.is_none() || is_kind("image/png");
        let brought = self.brought_with(&words, pictures, limit)?;
        // What was written with files, by where these are.
        let with_words = said_with_files(&words, &brought);
        let named = words.iter().take(MOST_WORDS);
        let named: Vec<Word> = named.filter_map(|w| Word::new(w, false)).collect();
        let mut out = Vec::new();
        for (file, _) in self.shared_files(None, None)? {
            if out.len() >= limit {
                break;
            }
            let Some(chat) = file.session_id.clone() else {
                continue;
            };
            let by_name = held(&named, &file.name) == all(&named);
            if kind.is_some() && !is_kind(&file.mime)
                || !by_name && !with_words.contains_key(&file.path)
                || !std::path::Path::new(&file.path).is_file()
            {
                continue;
            }
            let (seq, said) = match with_words.get(&file.path) {
                Some(known) => known.clone(),
                None => self.came_with(&chat, &file.path)?.unwrap_or_default(),
            };
            let title = self.session_title(&chat)?;
            out.push(FileHit {
                session_title: title.map(|(title, _)| title).unwrap_or_default(),
                seq: Some(seq).filter(|seq| *seq > 0),
                said,
                file,
            });
        }
        if pictures {
            out.extend(self.sent_pictures(&words, &brought)?);
            out.sort_by_key(|hit| std::cmp::Reverse(hit.file.created_at));
            out.truncate(limit);
        }
        Ok(out)
    }

    /// The pictures in these messages that have the words.
    fn sent_pictures(&self, words: &[&str], brought: &[Brought]) -> Result<Vec<FileHit>> {
        let asked = self::words(&words.join(" "));
        let mut out = Vec::new();
        for it in brought.iter().filter(|it| it.picture) {
            let hits = pictures_in(&it.chat, &it.entry).into_iter();
            out.extend(hits.filter(|hit| it.said | held(&asked, &hit.file.name) == all(&asked)));
        }
        for hit in &mut out {
            let chat = hit.file.session_id.as_deref().unwrap_or_default();
            hit.session_title = self.session_title(chat)?.map_or_else(String::new, |t| t.0);
        }
        Ok(out)
    }

    /// The person's newest messages with the words that brought files and,
    /// with `pictures`, those that brought these. No words: `limit` of the
    /// newest with pictures. The index knows which messages brought
    /// something: one in hundreds of those that have a word.
    fn brought_with(&self, words: &[&str], pictures: bool, limit: usize) -> Result<Vec<Brought>> {
        let asked = self::words(&words.join(" "));
        let (asks, files, pictures) = match words {
            [] => (
                vec![Ask::plain(String::new())],
                0,
                if pictures { limit } else { 0 },
            ),
            _ if asked.is_empty() => return Ok(Vec::new()),
            _ => (every(&asked), 200, if pictures { 200 } else { 0 }),
        };
        let mut out = Vec::new();
        if files + pictures == 0 {
            return Ok(out);
        }
        self.search.take_in()?;
        // Not on the connection that serves the chats, and never for long.
        let conn = self.search.snapshot().unwrap_or_else(|| self.conn.lock());
        let known = listed(&conn)?;
        let older = "SELECT EXISTS(SELECT 1 FROM old_pictures)";
        let older: bool = conn.query_row(older, [], |r| r.get(0))?;
        for Ask { fts, told } in asks {
            let most_time = if told.is_empty() {
                Duration::from_millis(500)
            } else {
                OTHER_SPELLING
            };
            let until = Instant::now() + most_time;
            conn.progress_handler(1000, Some(move || Instant::now() >= until))?;
            // Only what brought something is read. (All that has the words
            // while older pictures are still looked for.)
            let (fts, only) = match known {
                true if older => (fts, format!(" AND +entries_fts.rowid IN ({BROUGHT_IDS})")),
                true => (format!("({fts}) AND {BROUGHT}"), String::new()),
                false => (fts, String::new()),
            };
            let (found, id) = match words {
                [] => (
                    format!("'' FROM entries e WHERE e.id IN ({BROUGHT_IDS})"),
                    "e.id",
                ),
                _ => (
                    format!(
                        "highlight(entries_fts, 0, char(1), char(2))
                         FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid
                         WHERE entries_fts MATCH ?1{only}"
                    ),
                    "entries_fts.rowid",
                ),
            };
            let mut stmt = conn.prepare_cached(&format!(
                "SELECT e.session_id, e.seq, e.ts, e.body, {FILE}, {PICTURE}, {found}
                 AND e.kind = 'user' AND (?2 AND {FILE} OR ?3 AND {PICTURE}){told} ORDER BY {id} DESC"
            ))?;
            let (mut files, mut pictures) = (files, pictures);
            let mut rows = stmt.query(params![fts, files > 0, pictures > 0])?;
            while files + pictures > 0
                && let Ok(Some(row)) = rows.next()
            {
                let file = files > 0 && row.get(4)?;
                let picture = pictures > 0 && row.get(5)?;
                if !file && !picture {
                    continue;
                }
                files -= usize::from(file);
                pictures -= usize::from(picture);
                let body = row.get_ref(3)?.as_str()?;
                let Ok(entry) = decode_entry(row.get(1)?, row.get(2)?, body) else {
                    continue;
                };
                let (text, marks) = unmark(row.get_ref(6)?.as_str()?);
                let said = sentence(&text, &marks, &entry.body, &asked).map_or(0, |(_, held)| held);
                out.push(Brought {
                    chat: row.get(0)?,
                    entry,
                    said,
                    file,
                    picture,
                });
            }
            #[cfg(test)]
            {
                drop(rows);
                let steps = stmt.get_status(rusqlite::StatementStatus::VmStep);
                self.search.looked.fetch_add(steps, Ordering::Relaxed);
            }
        }
        conn.progress_handler(0, None::<fn() -> bool>)?;
        Ok(out)
    }

    /// The message a file came with, and what that says.
    fn came_with(&self, chat: &str, path: &str) -> Result<Option<(u64, String)>> {
        // (All of a long chat may have to be read: not where the chats wait.)
        let conn = self.search.snapshot().unwrap_or_else(|| self.conn.lock());
        let mut stmt = conn.prepare_cached(
            "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND kind = 'user' AND instr(text, ?2) > 0
             ORDER BY seq LIMIT 1",
        )?;
        let mut rows = stmt.query([chat, path])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let entry = decode_entry(row.get(0)?, row.get(1)?, row.get_ref(2)?.as_str()?)?;
        Ok(with_files(&entry).map(|(said, _)| (entry.seq, said)))
    }

    /// The notes with all the words in them or their names, the last changed first.
    pub fn find_notes(&self, query: &str) -> Result<Vec<NoteHit>> {
        let words = words(query);
        if words.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self
            .notes()?
            .into_iter()
            .filter(|n| {
                let mut words = words.iter();
                words.all(|w| w.re.is_match(&n.title) || w.re.is_match(&n.content))
            })
            .filter_map(|n| {
                let marks = marks_of(&words, &n.content);
                let near = |i: usize| {
                    let end = marks[i].start + 160;
                    let near = marks[i..].iter().take_while(|m| m.end <= end);
                    near.fold(0, |held, m| held | begins(&words, &n.content, m))
                        .count_ones()
                };
                // (Its name alone is found by the app.)
                let first = (0..marks.len()).max_by_key(|&i| (near(i), std::cmp::Reverse(i)))?;
                Some(NoteHit {
                    snippet: cut(&n.content, 0..n.content.len(), &marks, first),
                    id: n.id,
                })
            })
            .collect())
    }
}

/// The word the index has of every message that brought something: the
/// server's note about a file or a picture begins with it, and a picture
/// without one has it too (`searchable_text`), but for the oldest
/// (`old_pictures`). (One word: two would be marked as one, and hide the second
/// where a person says them.)
const BROUGHT: &str = "\"attached\"";
/// The same messages with the oldest, by their ids.
const BROUGHT_IDS: &str = "SELECT rowid FROM entries_fts WHERE entries_fts MATCH '\"attached\"' UNION ALL SELECT id FROM old_pictures";
/// How the message itself tells.
const FILE: &str = "instr(e.text, ' · saved at ') > 0";
const PICTURE: &str = r#"instr(e.body, '"type":"image"') > 0"#;

/// A message that brought files or pictures.
struct Brought {
    chat: String,
    entry: Entry,
    /// Which of the words are the person's and not only in the note about a file.
    said: Held,
    file: bool,
    picture: bool,
}

/// What came with files that hold the words, they or their names: each file's
/// place, the message and what it says.
fn said_with_files(words: &[&str], brought: &[Brought]) -> HashMap<String, (u64, String)> {
    let asked = self::words(&words.join(" "));
    let mut out = HashMap::new();
    for it in brought.iter().filter(|it| it.file && it.said != 0) {
        let Some((words, files)) = with_files(&it.entry) else {
            continue;
        };
        for (name, path) in files {
            if it.said | held(&asked, &name) == all(&asked) {
                out.entry(path).or_insert((it.entry.seq, words.clone()));
            }
        }
    }
    out
}

/// The kinds of files a word stands for, as their types begin. None: it is
/// no such word.
fn kind_of(word: &str) -> Option<&'static [&'static str]> {
    const KINDS: [(&[&str], &[&str]); 4] = [
        (
            &["photos", "pictures", "images", "screenshots"],
            &["image/"],
        ),
        (&["videos", "movies", "clips"], &["video/"]),
        (&["recordings", "audio"], &["audio/"]),
        (&["files", "documents", "attachments"], &[""]),
    ];
    let known = |names: &[&str]| names.iter().any(|n| word.len() > 3 && n.starts_with(word));
    KINDS
        .iter()
        .find(|(names, _)| known(names))
        .map(|(_, kinds)| *kinds)
}

/// The words of a message on one line, and the files that came with it: what they are called and where they are.
fn with_files(entry: &Entry) -> Option<(String, Vec<(String, String)>)> {
    let EntryBody::User { content, .. } = &entry.body else {
        return None;
    };
    let said: Vec<&str> = content.iter().filter_map(crate::engine::words_of).collect();
    let files =
        crate::engine::files_of(content).map(|(name, path)| (name.to_string(), path.to_string()));
    Some((
        crate::util::plain_preview(&said.join("\n"), "", 140),
        files.collect(),
    ))
}

/// The pictures that stand in a message of the person's.
fn pictures_in(chat: &str, entry: &Entry) -> Vec<FileHit> {
    let EntryBody::User {
        content,
        author: None,
    } = &entry.body
    else {
        return Vec::new();
    };
    let said = with_files(entry).map(|(said, _)| said).unwrap_or_default();
    let parts = content.iter().enumerate();
    parts
        .filter_map(|(nth, part)| {
            let ContentPart::Image { mime, data } = part else {
                return None;
            };
            // Its note stands behind it, or that of a file which came along.
            // With a place there, it is a file too.
            let note = content.get(nth + 1..nth + 2).filter(|note| {
                matches!(&note[0], ContentPart::Text { text } if text.starts_with("[Attached image: "))
            });
            let note = note.unwrap_or_default();
            if crate::engine::files_of(note).any(|(_, path)| std::path::Path::new(path).is_file()) {
                return None;
            }
            let name = note.first().and_then(crate::engine::name_of);
            Some(FileHit {
                file: SharedFile {
                    id: sent_id(chat, entry.seq, None, nth),
                    name: name.unwrap_or("Photo").to_string(),
                    mime: mime.clone(),
                    size: data.bytes() as u64,
                    created_at: entry.ts,
                    session_id: Some(chat.to_string()),
                    source: "upload".into(),
                    ..Default::default()
                },
                said: said.clone(),
                session_title: String::new(),
                seq: Some(entry.seq),
            })
        })
        .collect()
}

/// The id of a picture in a message, for `read_shared_file`. With the time of
/// the message it is good for that one only: after a rewind another one can
/// have its number.
pub(super) fn sent_id(chat: &str, seq: u64, ts: Option<u64>, nth: usize) -> String {
    let at = ts.map(|ts| format!(".{ts}")).unwrap_or_default();
    format!("sent:{chat}:{seq}{at}:{nth}")
}

/// Which picture of which message an id from `sent_id` stands for.
pub(crate) fn sent_picture(id: &str) -> Option<(&str, u64, usize)> {
    let mut parts = id.strip_prefix("sent:")?.split(':');
    let (chat, seq, nth) = (parts.next()?, parts.next()?, parts.next()?);
    let seq = seq.split_once('.').map_or(seq, |(seq, _)| seq);
    let place = (chat, seq.parse().ok()?, nth.parse().ok()?);
    parts.next().is_none().then_some(place)
}

/// The time of that message, where the id has it.
pub(crate) fn sent_at(id: &str) -> Option<&str> {
    Some(id.split(':').nth(2)?.split_once('.')?.1)
}

/// What German writes in two ways.
const GERMAN: [(&str, &str); 4] = [("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("ß", "ss")];

/// One of the words that were typed.
#[derive(Clone)]
struct Word {
    /// In small letters as it was typed, then as German writes it too: "für" and "fuer", "straße" and "strasse".
    ways: Vec<String>,
    /// So many of them the index can tell from other words. It keeps ü as u: for the "für" in "fuer" it finds
    /// "further" too.
    sure: usize,
    /// Not what begins with it.
    whole: bool,
    /// How much it counts (`worth`).
    weight: Held,
    /// Finds it in a text, however it is written there.
    re: regex::Regex,
}

impl Word {
    fn new(typed: &str, whole: bool) -> Option<Self> {
        let mut typed = typed.to_lowercase();
        // An accent may be a sign of its own, behind its letter.
        for (two, one) in [("a\u{308}", "ä"), ("o\u{308}", "ö"), ("u\u{308}", "ü")] {
            typed = typed.replace(two, one);
        }
        // (Nobody types more. Something long that was pasted is found by how it begins.)
        let typed: String = typed.chars().filter(|c| !accent(*c)).take(64).collect();
        let (mut ways, told): (Vec<_>, Vec<_>) =
            ways(&typed).into_iter().partition(|(_, sure)| *sure);
        let sure = ways.len();
        ways.extend(told.into_iter().filter(|(way, _)| way.chars().count() > 1));
        let edge = if whole { r"\b" } else { "" };
        Some(Self {
            ways: ways.into_iter().map(|(way, _)| way).collect(),
            sure,
            whole,
            weight: 1,
            re: regex::Regex::new(&format!("(?i){edge}{}{edge}", spelled(&typed))).ok()?,
        })
    }

    /// For the index: the ways it can tell, or all of them.
    fn term(&self, sure: bool) -> String {
        let ways = &self.ways[..if sure { self.sure } else { self.ways.len() }];
        let end = if self.whole { "" } else { "*" };
        let ways: Vec<String> = ways.iter().map(|way| format!("\"{way}\"{end}")).collect();
        format!("({})", ways.join(" OR "))
    }

    fn digit(&self) -> bool {
        digit(&self.ways[0])
    }
}

fn accent(c: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&c)
}

fn digit(word: &str) -> bool {
    word.len() == 1 && word.as_bytes()[0].is_ascii_digit()
}

/// The query's words.
fn words(query: &str) -> Vec<Word> {
    let words: Vec<&str> = query
        .split(|c: char| !c.is_alphanumeric() && !"_-.".contains(c) && !accent(c))
        .map(|w| w.trim_matches(['_', '-', '.']))
        .filter(|w| w.len() > 1 || digit(w))
        .take(MOST_WORDS)
        .collect();
    if words.iter().all(|w| digit(w)) {
        return Vec::new();
    }
    // A digit beside a word says which one is meant ("week 5"): not every number that begins with it.
    words
        .into_iter()
        .filter_map(|w| Word::new(w, digit(w)))
        .collect()
}

/// How `word` may be written, as it was typed first, and whether the index can tell that from other words.
fn ways(word: &str) -> Vec<(String, bool)> {
    let mut out = vec![(String::new(), true)];
    let mut rest = word;
    while let Some(c) = rest.chars().next() {
        let pair = GERMAN.iter().find_map(|&(short, long)| match rest {
            _ if rest.starts_with(short) => Some((short, long, true)),
            _ if rest.starts_with(long) => Some((long, short, short == "ß")),
            _ => None,
        });
        // (No word has more than four of them.)
        let pair = pair.filter(|_| out.len() < 16);
        let (typed, other, told) = pair.unwrap_or((&rest[..c.len_utf8()], "", true));
        let more: Vec<_> = (out.iter().filter(|_| !other.is_empty()))
            .map(|(way, sure)| (format!("{way}{other}"), *sure && told))
            .collect();
        out.iter_mut().for_each(|(way, _)| way.push_str(typed));
        out.extend(more);
        rest = &rest[typed.len()..];
    }
    out
}

/// The same as a pattern: every letter also with an accent, or without the one that was typed.
fn spelled(word: &str) -> String {
    /// Every letter the index keeps as the plain one in front.
    const ACCENTS: [&str; 25] = [
        "aàáâãäåāăąǎǟǻȁȃȧḁạảấầẩẫậắằẳẵặ",
        "bḃḅḇ",
        "cçćĉċčḉ",
        "dďḋḍḏḑḓ",
        "eèéêëēĕėęěȅȇȩḕḗḙḛḝẹẻẽếềểễệ",
        "fḟ",
        "gĝğġģǧǵḡ",
        "hĥȟḣḥḧḩḫẖ",
        "iİìíîïĩīĭįǐȉȋḭḯỉị",
        "jĵǰ",
        "kķǩḱḳḵ",
        "lĺļľḷḹḻḽ",
        "mḿṁṃ",
        "nñńņňǹṅṇṉṋ",
        "oòóôõöōŏőơǒǫǭȍȏȫȭȯȱṍṏṑṓọỏốồổỗộớờởỡợ",
        "pṕṗ",
        "rŕŗřȑȓṙṛṝṟ",
        "sśŝşšșṡṣṥṧṩẛ",
        "tţťțṫṭṯṱẗ",
        "uùúûüũūŭůűųưǔǖǘǚǜȕȗṳṵṷṹṻụủứừửữự",
        "vṽṿ",
        "wŵẁẃẅẇẉẘ",
        "xẋẍ",
        "yýÿŷȳẏẙỳỵỷỹ",
        "zźżžẑẓẕ",
    ];
    let mut out = String::new();
    let mut rest = word;
    while let Some(c) = rest.chars().next() {
        let pair = GERMAN
            .iter()
            .find(|(short, long)| rest.starts_with(short) || rest.starts_with(long));
        let letter = match ACCENTS.iter().find(|letters| letters.contains(c)) {
            Some(letters) => format!("[{letters}][\u{300}-\u{36f}]*"),
            // The index takes signs between two parts of a word for the same.
            None if "-_.".contains(c) => r"[^\p{L}\p{N}]+".into(),
            None => regex::escape(c.encode_utf8(&mut [0; 4])),
        };
        let (typed, letter) = match pair {
            Some((short, long)) if rest.starts_with(long) => (
                long.len(),
                format!("(?:{long}|{short}|{}\u{308})", &long[..1]),
            ),
            Some((short, long)) => (short.len(), format!("(?:{long}|{letter})")),
            None => (c.len_utf8(), letter),
        };
        out.push_str(&letter);
        rest = &rest[typed..];
    }
    out
}

/// Nobody types more of them.
const MOST_WORDS: usize = 12;
/// A bit for each of the words.
type Held = u16;

fn all(words: &[Word]) -> Held {
    (1 << words.len()) - 1
}

fn bits(words: &[Word], is: impl Fn(&Word) -> bool) -> Held {
    let held = words.iter().enumerate().filter(|(_, w)| is(w));
    held.fold(0, |held, (i, _)| held | 1 << i)
}

/// How much these of the words say.
fn worth(words: &[Word], held: Held) -> Held {
    let held = words.iter().enumerate().filter(|(i, _)| held >> i & 1 == 1);
    held.map(|(_, w)| w.weight).sum()
}

/// The words that stand in `text`.
fn held(words: &[Word], text: &str) -> Held {
    bits(words, |w| w.re.is_match(text))
}

/// The words that stand where `text` was marked. (The index ends a word before some signs that belong to it, like
/// the last vowel of a Hindi one.)
fn begins(words: &[Word], text: &str, mark: &std::ops::Range<usize>) -> Held {
    let end = crate::util::floor_char(text, mark.end + 8);
    bits(words, |w| {
        w.re.find(&text[mark.start..end])
            .is_some_and(|m| m.start() == 0)
    })
}

/// Without the digits whose word isn't there too: the 5 of "week 5" says nothing where there is no week.
fn lone_digits_away(words: &[Word], held: Held) -> Held {
    let has = |i: usize| held >> i & 1 == 1;
    let lone = |i: usize| words[i].digit() && !has(if i == 0 { 1 } else { i - 1 });
    let kept = (0..words.len()).filter(|&i| has(i) && !lone(i));
    kept.fold(0, |held, i| held | 1 << i)
}

/// Where the words stand in `text`, one after the other.
fn marks_of(words: &[Word], text: &str) -> Vec<std::ops::Range<usize>> {
    let found = words.iter().flat_map(|w| w.re.find_iter(text));
    let mut found: Vec<_> = found.map(|m| m.range()).collect();
    found.sort_by_key(|m| (m.start, std::cmp::Reverse(m.end)));
    let mut end = 0;
    found.retain(|m| {
        m.start >= end && {
            end = m.end;
            true
        }
    });
    found
}

/// A question to the index.
#[derive(Clone)]
struct Ask {
    fts: String,
    /// What the text itself must say where the index can't: more SQL.
    told: String,
}

impl Ask {
    fn plain(fts: String) -> Self {
        Self {
            fts,
            told: String::new(),
        }
    }
}

fn terms(words: &[Word], sure: bool, between: &str) -> String {
    let terms: Vec<String> = words.iter().map(|w| w.term(sure)).collect();
    terms.join(between)
}

/// How to ask for texts with the words: what the index can tell, then the rest, which it has many a wrong one of.
fn asks(words: &[Word], between: &str) -> Vec<Ask> {
    let (sure, any) = (terms(words, true, between), terms(words, false, between));
    let mut out = vec![Ask::plain(sure.clone())];
    if any != sure {
        // SQLite knows no capital Ü: as it is, as a name, all in capitals.
        let told = words
            .iter()
            .flat_map(|w| &w.ways[w.sure..])
            .flat_map(|way| {
                let first = way.chars().next().map_or(0, char::len_utf8);
                let name = way[..first].to_uppercase() + &way[first..];
                [way.clone(), name, way.to_uppercase()]
            });
        let told = told.map(|way| format!("instr(e.text, '{}')", way.replace('\'', "''")));
        let told: Vec<String> = told.collect();
        out.push(Ask {
            fts: format!("({any}) NOT ({sure})"),
            told: format!(" AND ({})", told.join(" OR ")),
        });
    }
    out
}

/// All of the words.
fn every(words: &[Word]) -> Vec<Ask> {
    asks(words, " AND ")
}

/// Any of the words, where no text has them all. A digit alone says nothing.
fn any_of(words: &[Word]) -> Ask {
    let words: Vec<Word> = words.iter().filter(|w| !w.digit()).cloned().collect();
    Ask::plain(terms(&words, true, " OR "))
}

/// The chats a person's search found so far.
#[derive(Default)]
struct Chats {
    /// None: nowhere to go to (a harness helper's page, or one that can't be read).
    list: Vec<Option<Chat>>,
    at: HashMap<String, usize>,
    /// How many messages have each word.
    often: [usize; MOST_WORDS],
    /// How many of the chats have the words.
    with: usize,
    /// There is more than could be looked at.
    cut_short: bool,
    /// The first message that was too many. The rest is older.
    rest: Option<i64>,
}

struct Chat {
    hit: SearchHit,
    /// The words in its best message, and those in any of them or in its name.
    best: Held,
    held: Held,
}

impl Chats {
    /// The newest first.
    fn sorted(self) -> Vec<Chat> {
        let chats = self.list.into_iter().flatten().filter(|c| c.best != 0);
        let mut chats: Vec<Chat> = chats.collect();
        chats.sort_by_key(|c| std::cmp::Reverse(c.hit.ts));
        if self.cut_short {
            chats.iter_mut().for_each(|c| c.hit.count = None);
        }
        chats
    }
}

/// A person's search counts no more messages than this.
const MESSAGES: usize = 2000;
/// And takes no longer than this over a spelling the index can't tell.
const OTHER_SPELLING: Duration = Duration::from_millis(150);
/// Only what people and agents said: the rest isn't read to be left out (`listed`).
const SAID: &str = " AND +entries_fts.rowid IN said";

/// What a person's search looks for in one go.
struct Look<'a> {
    words: &'a [Word],
    /// Only messages with all the words.
    every: bool,
    /// Only what people and agents wrote. Otherwise only commands' output and helpers.
    said: bool,
    /// Of an output also the lines with more signs than words.
    signs: bool,
    /// Not more messages than this.
    most: usize,
    /// Only this message and older ones.
    from: i64,
    /// How long all of a search may still look for what a word is only told from by reading: "für" for "fuer".
    told: &'a Cell<Duration>,
}

impl Query {
    fn run(&self, conn: &Connection) -> Result<Results> {
        if Instant::now() >= self.deadline {
            return Ok(Results::timeout());
        }
        let tx = conn.unchecked_transaction()?;
        let mut out = Results {
            catching_up: pending(&tx)?,
            ..Results::default()
        };
        if self.chats {
            self.chats(&tx, &mut out)?;
            return Ok(out);
        }
        // One chat was written in one time, and the index goes by that: what
        // others said before and after it isn't looked at at all. (Asked by
        // `seq`, which grows with the ids, and before there is a time limit:
        // an answer that is cut off here would be an error.)
        let ids = match &self.session {
            Some(id) => tx.query_row(
                "SELECT coalesce((SELECT id FROM entries WHERE session_id = ?1 ORDER BY seq LIMIT 1), 0),
                        coalesce((SELECT id FROM entries WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1), -1)",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?,
            None => (0, i64::MAX),
        };
        let mut ask = every(&self.words).swap_remove(0);
        let rank_until = self.deadline - Duration::from_millis(250);
        self.collect(&tx, &ask, ids, rank_until, true, &mut out)?;
        if out.hits.is_empty() && !out.cut_short && self.words.len() > 1 {
            ask = any_of(&self.words);
            self.collect(&tx, &ask, ids, rank_until, true, &mut out)?;
        }
        // ORDER BY may not have yielded even one row. Spend the last
        // fraction of the same budget on recent matches without ranking.
        if out.cut_short && out.hits.is_empty() {
            self.collect(&tx, &ask, ids, self.deadline, false, &mut out)?;
        }
        Ok(out)
    }

    /// Reads the messages an answer that was cut off didn't come to, so that
    /// the next letter that is typed finds them in memory: it asks for some of
    /// the same. Only while nobody waits. How many there were.
    fn read_on(&self, conn: &Connection, wanted: &Arc<AtomicUsize>) -> usize {
        let (until, wanted) = (Instant::now() + READS_ON, wanted.clone());
        // (Asked every few messages: each may be a place of its own on a slow disk.)
        let stop = move || wanted.load(Ordering::Acquire) > 0 || Instant::now() >= until;
        let read = || -> rusqlite::Result<usize> {
            conn.progress_handler(100, Some(stop))?;
            let only = if listed(conn)? { SAID } else { "" };
            let mut stmt = conn.prepare_cached(&format!(
                "SELECT length(e.body) + length(e.text) FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid
                 WHERE entries_fts MATCH ?1{only} AND e.kind IN ('user','assistant') ORDER BY entries_fts.rowid DESC"
            ))?;
            let mut rows = stmt.query([&every(&self.words)[0].fts])?;
            let mut messages = 0;
            while let Ok(Some(_)) = rows.next() {
                messages += 1;
            }
            Ok(messages)
        };
        read().unwrap_or_default()
    }

    fn collect(
        &self,
        conn: &Connection,
        ask: &Ask,
        (first, last): (i64, i64),
        until: Instant,
        rank: bool,
        out: &mut Results,
    ) -> Result<()> {
        if Instant::now() >= until {
            out.cut_short = true;
            return Ok(());
        }
        conn.progress_handler(1000, Some(move || Instant::now() >= until))?;
        let order = if rank {
            "bm25(entries_fts)"
        } else {
            "entries_fts.rowid DESC"
        };
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT e.session_id, e.seq, snippet(entries_fts, 0, '«', '»', '…', 24), s.info, e.ts
             FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sessions s ON s.id = e.session_id
             WHERE entries_fts MATCH ?1 AND entries_fts.rowid BETWEEN ?5 AND ?6
               AND (?2 IS NULL OR e.session_id = ?2) AND e.ts >= ?4
               AND coalesce(json_extract(s.info, '$.internal'), 0) = 0
             ORDER BY {order} LIMIT ?3"
        ))?;
        let limits = params![ask.fts, self.session, self.limit, self.since, first, last];
        let mut rows = stmt.query(limits)?;
        loop {
            let row = match rows.next() {
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(e) if e.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) => {
                    out.cut_short = true;
                    break;
                }
                Err(e) => return Err(e.into()),
            };
            let title = serde_json::from_str::<SessionInfo>(row.get_ref(3)?.as_str()?)
                .map(|i| i.title)
                .unwrap_or_default();
            out.hits.push((
                SearchHit {
                    session_id: row.get(0)?,
                    session_title: title,
                    seq: row.get(1)?,
                    snippet: row.get(2)?,
                    ..Default::default()
                },
                row.get(4)?,
            ));
        }
        #[cfg(test)]
        {
            drop(rows);
            out.steps += stmt.get_status(rusqlite::StatementStatus::VmStep);
        }
        Ok(())
    }

    /// The chats where all the words were said: in one message, else in several and the name. Then those where a
    /// command printed them or a helper wrote them. Where nothing has them all: what has some, which each says.
    fn chats(&self, conn: &Connection, out: &mut Results) -> Result<()> {
        let told = Cell::new(OTHER_SPELLING);
        let mut found = self.with_all(conn, (true, false), &told, &mut out.cut_short)?;
        if found.is_empty() {
            let mut some = self.with_some(conn, &told)?;
            if some.iter().any(|c| c.held == all(&self.words)) {
                some.retain(|c| c.held == all(&self.words));
                found = some;
            } else {
                found = self.with_all(conn, (false, false), &told, &mut false)?;
                if found.is_empty() {
                    // "AssertionError [ERR_ASSERTION]: '3/9' == '3/8'": nothing to read, but there it stands.
                    found = self.with_all(conn, (false, true), &told, &mut false)?;
                }
                if found.is_empty() {
                    some.iter_mut().for_each(|c| c.hit.partial = true);
                    found = some;
                }
            }
        }
        found.truncate(self.limit as usize);
        out.hits = found.into_iter().map(|c| (c.hit, 0)).collect();
        Ok(())
    }

    fn with_all(
        &self,
        conn: &Connection,
        (said, signs): (bool, bool),
        told: &Cell<Duration>,
        cut_short: &mut bool,
    ) -> Result<Vec<Chat>> {
        let look = Look {
            words: &self.words,
            every: true,
            said,
            signs,
            most: MESSAGES,
            from: i64::MAX,
            told,
        };
        let mut found = Chats::default();
        for ask in every(&self.words) {
            self.look(conn, &ask, &look, &mut found)?;
        }
        *cut_short = found.cut_short;
        Ok(found.sorted())
    }

    /// Those with the rarest of the words first, then the next: "what did we say about the compost" is about the
    /// compost. A short word is only itself here, or "so" would be in everything that says "some".
    fn with_some(&self, conn: &Connection, told: &Cell<Duration>) -> Result<Vec<Chat>> {
        let short = |word: &str| {
            // (Not where writing has no spaces between words.)
            word.chars().count() <= 3 && word.chars().all(|c| c < '\u{2e80}')
        };
        let words = self.words.iter().map(|w| &w.ways[0]);
        let mut words: Vec<Word> = words.filter_map(|w| Word::new(w, short(w))).collect();
        let mut found = Chats::default();
        if words.len() < 2 {
            return Ok(Vec::new());
        }
        self.weigh(conn, &mut words)?;
        let mut look = Look {
            words: &words,
            every: false,
            said: true,
            signs: false,
            most: MESSAGES / 2,
            from: i64::MAX,
            told,
        };
        // The newest messages with any of them. Many with a frequent word hide a rare one: what few of them had is looked
        // for once more, further back. (All words are in the question so that all are marked.)
        let asks = asks(&words, " OR ");
        for _ in 0..2 {
            let few = words.iter().zip(found.often);
            let few = few.filter(|(w, often)| !w.digit() && *often < self.limit as usize);
            let few: Vec<String> = few.map(|(w, _)| w.term(true)).collect();
            if few.is_empty() {
                break;
            }
            let ask = match few.len() == words.len() {
                true => asks[0].clone(),
                false => Ask::plain(format!("({}) AND ({})", few.join(" OR "), asks[0].fts)),
            };
            self.look(conn, &ask, &look, &mut found)?;
            let Some(rest) = found.rest.take() else { break };
            look.from = rest;
        }
        look.from = i64::MAX;
        for ask in &asks[1..] {
            self.look(conn, ask, &look, &mut found)?;
        }
        let mut found = found.sorted();
        found.sort_by_key(|c| std::cmp::Reverse((worth(&words, c.held), worth(&words, c.best))));
        Ok(found)
    }

    /// The rarer a word, the more it says: more than all the others that are more frequent. A short one says less than any
    /// other: "did" may be rarer than the compost somebody asks about.
    fn weigh(&self, conn: &Connection, words: &mut [Word]) -> Result<()> {
        let until = self.deadline;
        conn.progress_handler(1000, Some(move || Instant::now() >= until))?;
        let mut stmt = conn.prepare_cached(
            "SELECT count(*), min(id) FROM (SELECT rowid AS id FROM entries_fts WHERE entries_fts MATCH ?1
             ORDER BY rowid DESC LIMIT 1000)",
        )?;
        // How many have it, of the frequent ones how far back a thousand go. (Out of time: as if none had.)
        let mut often = |w: &Word| -> (i64, Option<i64>) {
            let row = stmt.query_row([w.term(true)], |r| Ok((r.get(0)?, r.get(1)?)));
            row.unwrap_or_default()
        };
        let mut order: Vec<_> = (0..words.len())
            .map(|i| (words[i].whole, often(&words[i]), i))
            .collect();
        order.sort_by(|a, b| b.cmp(a));
        for (place, (.., i)) in order.into_iter().enumerate() {
            words[i].weight = 1 << place;
        }
        Ok(())
    }

    /// Goes through the messages, the newest first, and puts them together by chat.
    fn look(&self, conn: &Connection, ask: &Ask, look: &Look, found: &mut Chats) -> Result<()> {
        let (start, had) = (Instant::now(), found.list.len());
        let typed = ask.told.is_empty();
        // Many a word only looks like the other spelling ("further"): nobody waits long for that, least of all where
        // there is something.
        let until = match typed {
            true if look.said => self.deadline,
            true => self.deadline.max(start + PRINTED),
            false if had == 0 => self.deadline.min(start + look.told.get()),
            false => self
                .deadline
                .min(start + look.told.get().min(OTHER_SPELLING / 3)),
        };
        if start >= until {
            found.cut_short |= typed;
            return Ok(());
        }
        #[cfg(test)]
        let slow = SLOW.get();
        let is_over = move || {
            #[cfg(test)]
            thread::sleep(slow);
            Instant::now() >= until
        };
        conn.progress_handler(1000, Some(is_over))?;
        let what = if look.said {
            "e.kind IN ('user','assistant') AND s.list_kind != 'subagent'"
        } else {
            "(e.kind = 'tool_result' OR s.list_kind = 'subagent' AND e.kind = 'assistant')"
        };
        let only = if look.said && listed(conn)? { SAID } else { "" };
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT e.session_id, e.seq, e.ts, e.body, highlight(entries_fts, 0, char(1), char(2)), s.info, e.id
             FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sessions s ON s.id = e.session_id
             WHERE entries_fts MATCH ?1 AND entries_fts.rowid <= ?2{only} AND {what}{}
             ORDER BY entries_fts.rowid DESC",
            ask.told
        ))?;
        let mut rows = stmt.query(params![ask.fts, look.from])?;
        for n in 0.. {
            // (The newest ones are there. It would only count what else they have.)
            if look.every && found.with >= self.limit as usize && start.elapsed() >= COUNTS {
                found.cut_short |= typed;
                break;
            }
            let row = match rows.next() {
                Ok(Some(row)) if n == look.most => {
                    found.cut_short |= typed;
                    found.rest = Some(row.get(6)?);
                    break;
                }
                // (The rest is older.)
                Ok(Some(_)) if !typed && found.list.len() - had >= self.limit as usize => break,
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(e) if e.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) => {
                    found.cut_short |= typed;
                    break;
                }
                Err(e) => return Err(e.into()),
            };
            let (seq, ts) = (row.get(1)?, row.get(2)?);
            let id = row.get_ref(0)?.as_str()?;
            let at = match found.at.get(id) {
                Some(at) => *at,
                None => {
                    let info = serde_json::from_str(row.get_ref(5)?.as_str()?).ok();
                    // A harness helper's page is nowhere to go to, nor is a chat that can't be read.
                    let info = info.filter(|info: &SessionInfo| !info.internal);
                    found.list.push(info.map(|info| Chat {
                        held: lone_digits_away(look.words, held(look.words, &info.title)),
                        best: 0,
                        hit: SearchHit {
                            session_id: id.to_owned(),
                            session_title: info.title,
                            archived: info.archived,
                            output: !look.said,
                            ..Default::default()
                        },
                    }));
                    found.at.insert(id.to_owned(), found.list.len() - 1);
                    found.list.len() - 1
                }
            };
            let Some(chat) = &mut found.list[at] else {
                continue;
            };
            let entry = decode_entry(seq, ts, row.get_ref(3)?.as_str()?).ok();
            let Some(entry) = entry.filter(|e| !tessera_proto::is_protocol_entry(e)) else {
                continue;
            };
            let (text, marks) = unmark(row.get_ref(4)?.as_str()?);
            let Some((snippet, here)) = sentence(&text, &marks, &entry.body, look.words) else {
                continue;
            };
            // One of the words may be only in what a tool was called with. And data a tool gave the agent is nothing to
            // read.
            if look.every && here != all(look.words)
                || !look.said && (snippet.contains("\":") || !look.signs && !readable(&snippet))
            {
                continue;
            }
            let here = lone_digits_away(look.words, here);
            for (i, often) in found.often.iter_mut().enumerate() {
                *often += usize::from(here >> i & 1);
            }
            chat.held |= here;
            let (says, best) = (worth(look.words, here), worth(look.words, chat.best));
            if says > best {
                chat.hit.count = Some(0);
            }
            if says >= best {
                chat.hit.count = chat.hit.count.map(|n| n + 1);
            }
            // The newest one, but one with more of the words beats it.
            if says > best || says == best && chat.hit.ts.is_none_or(|had| ts > had) {
                found.with += usize::from(chat.best == 0);
                chat.best = here;
                chat.hit.seq = seq;
                chat.hit.ts = Some(ts);
                chat.hit.snippet = snippet;
            }
        }
        if !typed {
            let left = look.told.get().saturating_sub(start.elapsed());
            look.told.set(left);
        }
        Ok(())
    }
}

/// FTS5's `highlight` with its marks taken out: the text and where they were.
fn unmark(marked: &str) -> (String, Vec<std::ops::Range<usize>>) {
    let (mut text, mut marks) = (String::with_capacity(marked.len()), Vec::new());
    let mut open = 0;
    for piece in marked.split_inclusive(['\u{1}', '\u{2}']) {
        text.push_str(piece.trim_end_matches(['\u{1}', '\u{2}']));
        if piece.ends_with('\u{1}') {
            open = text.len();
        } else if piece.ends_with('\u{2}') {
            marks.push(open..text.len());
        }
    }
    (text, marks)
}

/// The sentence of `body` with the most of the words in it, these in «…»,
/// and which of them the entry holds. None: they are only in
/// what a tool was called with, in a helper's report (its page has it), or in
/// a note the server wrote.
fn sentence(
    text: &str,
    marks: &[std::ops::Range<usize>],
    body: &EntryBody,
    words: &[Word],
) -> Option<(String, Held)> {
    use tessera_proto::AssistantPart;
    let parts: Vec<&str> = match body {
        EntryBody::User { author, content } => match author.as_deref() {
            // A restart, a finished job: nobody's words.
            Some("harness" | "job-wake") => return None,
            Some(a) if a.starts_with("subagent:") => return None,
            // The goal is the person's, under the server's line saying so.
            Some("goal") => vec![text.strip_prefix(crate::engine::GOAL_SET)?],
            // What came with it is found as a file. A goal stands under the
            // server's line saying so.
            _ => content
                .iter()
                .filter_map(crate::engine::words_of)
                .map(|t| t.strip_prefix(crate::engine::GOAL_SET).unwrap_or(t))
                .collect(),
        },
        EntryBody::Assistant { content, .. } => content
            .iter()
            .filter_map(|p| match p {
                AssistantPart::Text { text } => Some(without_drawings(text)),
                _ => None,
            })
            .flatten()
            .collect(),
        // Printed: the tool's name before it is the server's.
        _ => vec![text.split_once(": ").map_or(text, |(_, printed)| printed)],
    };
    // (What the index took for one of them and isn't has none.)
    let marks = marks.iter().map(|m| (m, begins(words, text, m)));
    let marks: Vec<_> = marks.filter(|(_, held)| *held != 0).collect();
    let mut all = 0;
    let best = parts.into_iter().filter_map(|part| {
        let from = text.find(part)?;
        let to = from + part.len();
        let marks = marks.iter().filter(|(m, _)| m.start >= from && m.end <= to);
        let marks: Vec<_> = marks.collect();
        let near = |i: usize| {
            let end = marks[i].0.start + 160;
            let near = marks[i + 1..].iter().take_while(|(m, _)| m.end <= end);
            worth(words, near.fold(marks[i].1, |held, (_, more)| held | more))
        };
        let first = (0..marks.len()).max_by_key(|&i| (near(i), std::cmp::Reverse(i)))?;
        let held = marks.iter().fold(0, |held, (_, more)| held | more);
        all |= held;
        let marks: Vec<_> = marks.iter().map(|(m, _)| (*m).clone()).collect();
        Some((cut(text, from..to, &marks, first), worth(words, held)))
    });
    let (snippet, _) = best.max_by_key(|(_, says)| *says)?;
    Some((snippet, all))
}

/// What an answer says, without what it draws: the code of a chart or a card
/// is for the app (docs/agent/whiteboards.md).
fn without_drawings(text: &str) -> Vec<&str> {
    const DRAWN: [&str; 6] = ["visual", "card", "chart", "diagram", "status", "calc"];
    let (mut out, mut from, mut at, mut drawn) = (Vec::new(), 0, 0, None);
    for line in text.split_inclusive('\n') {
        let fence = line.trim();
        match drawn {
            None if fence
                .get(3..)
                .is_some_and(|kind| DRAWN.contains(&kind.trim()))
                && (fence.starts_with("```") || fence.starts_with("~~~")) =>
            {
                out.push(&text[from..at]);
                drawn = Some(&fence[..3]);
            }
            Some(mark) if fence == mark => {
                drawn = None;
                from = at + line.len();
            }
            _ => {}
        }
        at += line.len();
    }
    if drawn.is_none() {
        out.push(&text[from..]);
    }
    out.retain(|said| !said.trim().is_empty());
    out
}

/// More words than signs.
fn readable(line: &str) -> bool {
    let line = line.replace(['«', '»'], "");
    let signs = line.chars().filter(|c| !c.is_alphanumeric() && *c != ' ');
    signs.count() * 4 < line.chars().count()
}

/// The line of `text[part]` with mark `first`, cut to about two lines of a
/// list that begin where its sentence does, or a few words before the mark.
fn cut(
    text: &str,
    part: std::ops::Range<usize>,
    marks: &[std::ops::Range<usize>],
    first: usize,
) -> String {
    let mark = &marks[first];
    let line = text[part.start..mark.start]
        .rfind('\n')
        .map_or(part.start, |i| part.start + i + 1);
    let before = &text[line..mark.start];
    let sentence = before
        .rfind(['.', '!', '?', ':'])
        .filter(|&i| before[i + 1..].starts_with(' '))
        .map_or(0, |i| i + 1);
    let near = crate::util::floor_char(before, before.len().saturating_sub(40));
    let (from, cut_from) = if before.len() - sentence <= 60 {
        (line + sentence, false)
    } else {
        (line + near + before[near..].find(' ').unwrap_or(0), true)
    };
    let end = text[mark.end..part.end]
        .find('\n')
        .map_or(part.end, |i| mark.end + i);
    let to = crate::util::floor_char(text, end.min(from + 240)).max(mark.end);
    let to = if to < end {
        text[mark.end..to].rfind(' ').map_or(to, |i| mark.end + i)
    } else {
        to
    };
    let mut out = String::from(if cut_from { "…" } else { "" });
    let start = mark.start - text[from..mark.start].trim_start().len();
    let mut at = start;
    // Quotes that were there already would look like the marks.
    let quoted = |s: &str| s.replace(['«', '»'], "\"");
    for m in marks.iter().filter(|m| m.start >= start && m.end <= to) {
        out.push_str(&quoted(&text[at..m.start]));
        out.push('«');
        out.push_str(&text[m.clone()]);
        out.push('»');
        at = m.end;
    }
    out.push_str(&quoted(&text[at..to]));
    if to < end {
        out.push('…');
    }
    out
}

#[test]
fn a_chat_looked_through_alone_costs_the_same_among_many() {
    let look = |others: i64| {
        let store = Store::in_memory().unwrap();
        let db = store.conn.lock();
        // Its messages in two pieces: others wrote before, between and after them.
        let write = |chat: &str, from: i64, count: i64| {
            db.execute(
                "WITH n(i) AS (SELECT ?2 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?2 + ?3)
                 INSERT INTO entries(session_id,seq,ts,kind,body,text)
                 SELECT ?1, i, i, 'user', '{}', 'apple ' || (i % 7) FROM n",
                params![chat, from, count],
            )
            .unwrap();
        };
        db.execute_batch(
            "INSERT INTO sessions(id,info,internal,updated_at) VALUES
                 ('mine','{}','',0), ('other','{}','',0), ('empty','{}','',0);",
        )
        .unwrap();
        write("other", 1, others);
        write("mine", 1, 6);
        write("other", others + 1, 3);
        write("mine", 7, 6);
        write("other", others + 4, others);
        while index_batch(&db).unwrap() {}
        let query = |session: Option<&str>, limit| Query {
            words: words("apple"),
            session: session.map(Into::into),
            since: 2,
            limit,
            chats: false,
            deadline: Instant::now() + LOOKS,
        };
        let mine = query(Some("mine"), 50).run(&db).unwrap();
        // The same, in the same order, as among all.
        let all = query(None, 5_000).run(&db).unwrap().hits.into_iter();
        let among = all.filter(|(hit, _)| hit.session_id == "mine");
        let seqs =
            |hits: Vec<(SearchHit, u64)>| hits.iter().map(|(h, _)| h.seq).collect::<Vec<_>>();
        let (found, among) = (seqs(mine.hits), seqs(among.collect()));
        assert_eq!((found.len(), &found), (11, &among));
        assert!(query(Some("empty"), 50).run(&db).unwrap().hits.is_empty());
        mine.steps
    };
    let (few, many) = (look(20), look(900));
    assert!(
        many < few + 50,
        "{few} steps, among 45 times as many {many}"
    );
}

#[test]
fn late_search_returns_recent_matches_without_widening_the_scope() {
    let store = Store::in_memory().unwrap();
    let db = store.conn.lock();
    db.execute_batch(
        "INSERT INTO sessions(id,info,internal,updated_at) VALUES ('mine','{}','',0),('other','{}','',0);
         INSERT INTO entries(session_id,seq,ts,kind,body,text) VALUES
             ('mine',1,1,'user','{}','apple'), ('mine',2,2,'user','{}','apple'),
             ('other',1,3,'user','{}','apple');",
    ).unwrap();
    assert!(!index_batch(&db).unwrap());
    // Simulate time already spent waiting in the queue. Only the budget
    // for recent hits remains.
    let query = Query {
        words: words("apple"),
        session: Some("mine".into()),
        since: 2,
        limit: 10,
        chats: false,
        deadline: Instant::now() + Duration::from_millis(200),
    };
    let result = query.run(&db).unwrap();
    assert!(result.cut_short && !result.catching_up);
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].0.session_id, "mine");
    assert_eq!(result.hits[0].0.seq, 2);
}

#[test]
fn a_lookup_that_takes_too_long_in_one_long_chat_is_cut_short() {
    let store = Store::in_memory().unwrap();
    let db = store.conn.lock();
    db.execute_batch(
        "INSERT INTO sessions(id,info,internal,updated_at) VALUES ('mine','{}','',0);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000)
         INSERT INTO entries(session_id,seq,ts,kind,body,text)
             SELECT 'mine', i, i, 'user', '{}', iif(i = 7, 'apple', '') FROM n;
         INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');
         UPDATE meta SET value = '400000' WHERE key = 'fts_upto';",
    )
    .unwrap();
    // 250 ms are kept for the second try without an order: the first has 5.
    let query = Query {
        words: words("apple"),
        session: Some("mine".into()),
        since: 0,
        limit: 5,
        chats: false,
        deadline: Instant::now() + Duration::from_millis(255),
    };
    // An error here is what the agent gets to read instead of its matches.
    let result = query.run(&db).unwrap();
    assert!(result.cut_short || result.hits.len() == 1);
}

/// 2,000 messages in one part of the index, as a cleaning leaves them.
#[cfg(test)]
fn cleaned_before() -> Store {
    let store = Store::in_memory().unwrap();
    let db = store.conn.lock();
    db.execute_batch(
        "INSERT INTO sessions(id,info,internal,updated_at) VALUES ('beds','{}','',0);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
         INSERT INTO entries(session_id,seq,ts,kind,body,text)
             SELECT 'beds', i, 1, 'user', '{}', lower(hex(randomblob(500))) FROM n;
         CREATE TEMP TABLE gone(id, text);",
    )
    .unwrap();
    while index_batch(&db).unwrap() {}
    db.execute_batch("INSERT INTO entries_fts(entries_fts) VALUES ('optimize')")
        .unwrap();
    drop(db);
    store
}

/// An older Tessera marks the words of 50 messages as gone, no more, and writes
/// the number alone that says how far the index goes. Then this one starts.
#[cfg(test)]
fn an_older_one_ran(db: &Connection, first: i64) {
    let left_before = left(db);
    db.execute_batch(&format!(
        "INSERT INTO gone SELECT id, text FROM entries WHERE id % 40 = {first} AND id <= 2000;
         INSERT INTO entries_fts(entries_fts, rowid, text)
             SELECT 'delete', id, text FROM entries WHERE id % 40 = {first} AND id <= 2000;
         UPDATE entries SET text = '' WHERE id % 40 = {first} AND id <= 2000;
         UPDATE meta SET value = CAST(value AS INTEGER) WHERE key = 'fts_upto';"
    ))
    .unwrap();
    assert_eq!(left(db), left_before + 50, "or the test proves nothing");
    assert_eq!(to_list(db).unwrap(), Some(0));
}

/// How many of those the pages of the index still have.
#[cfg(test)]
fn left(db: &Connection) -> i64 {
    let left = "SELECT count(*) FROM gone WHERE EXISTS (SELECT 1 FROM entries_fts_data
         WHERE instr(block, CAST(substr(gone.text, -40) AS BLOB)) > 0)";
    db.query_row(left, [], |r| r.get(0)).unwrap()
}

/// Each of the steps may be the last one before the computer is switched off.
/// New messages come in between, each as a part of its own.
#[test]
fn an_index_is_cleaned_in_the_end_however_often_that_is_interrupted() {
    let store = cleaned_before();
    let db = store.conn.lock();
    an_older_one_ran(&db, 0);
    let mut steps = 1;
    while clean_step(&db).unwrap() {
        steps += 1;
        assert!(steps < 40, "it begins again and again");
        if steps % 2 == 0 {
            db.execute_batch(
                "INSERT INTO entries(session_id,seq,ts,kind,body,text)
                 SELECT 'beds', count(*) + 1, 1, 'user', '{}', 'Water the beds' FROM entries",
            )
            .unwrap();
            while index_batch(&db).unwrap() {}
        }
    }
    assert_eq!(left(&db), 0, "after {steps} steps");
}

/// This Tessera, an older one, this one again: what was marked as gone meanwhile
/// is in a part of its own, which a cleaning that went on would leave alone.
#[test]
fn a_cleaning_begins_anew_where_an_older_tessera_wrote_meanwhile() {
    let store = cleaned_before();
    let db = store.conn.lock();
    an_older_one_ran(&db, 0);
    assert!(clean_step(&db).unwrap());
    for (first, before) in [(1, "in the middle of one"), (2, "after one")] {
        an_older_one_ran(&db, first);
        while clean_step(&db).unwrap() {}
        assert_eq!(left(&db), 0, "{before}");
    }
}

/// A step ends when its time is over, and the next one goes on behind the last
/// message it came to. A picture is read once, also where its word is there.
#[test]
fn listing_older_messages_reads_for_a_moment_at_a_time() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let store = Store::open(&path).unwrap();
    let body = format!(r#"{{"type":"image","data":"{}"}}"#, "A".repeat(1_000_000));
    // (Out of the log each page goes through the cache, where it is counted. Out
    // of the database SQLite reads the most of such a body past it.)
    store
        .conn
        .lock()
        .execute_batch(&format!(
            "PRAGMA wal_autocheckpoint = 0;
             INSERT INTO sessions(id,info,internal,updated_at) VALUES ('beds','{{}}','',0);
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4)
             INSERT INTO entries(session_id,seq,ts,kind,body,text)
                 SELECT 'beds', i, 1, 'user', '{body}', iif(i = 3, 'a fence', 'a gate [Attached image]') FROM n;
             UPDATE meta SET value = '4 to 0' WHERE key = 'fts_upto';
             CREATE TEMP TABLE places(place);
             CREATE TEMP TRIGGER went_on AFTER UPDATE ON meta WHEN NEW.key = 'fts_upto'
              BEGIN INSERT INTO places VALUES (NEW.value); END;"
        ))
        .unwrap();
    let old = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    list_older(&old, &Arc::downgrade(&store.conn), Duration::ZERO).unwrap();
    let db = store.conn.lock();
    let ask = |sql: &str| -> String { db.query_row(sql, [], |r| r.get(0)).unwrap() };
    let places = ask("SELECT group_concat(place) FROM places");
    assert_eq!(places, "4 to 1,4 to 2,4 to 3,4 to 4,4 listed");
    let listed =
        ask("SELECT count(*) || ' and ' || (SELECT group_concat(id) FROM old_pictures) FROM said");
    assert_eq!(listed, "4 and 3");
    let looked_at = |from| {
        let (mut pages, mut most) = (0, 0);
        // SAFETY: the connection is open.
        unsafe { rusqlite::ffi::sqlite3_db_status(old.handle(), from, &mut pages, &mut most, 0) };
        pages
    };
    use rusqlite::ffi::{SQLITE_DBSTATUS_CACHE_HIT, SQLITE_DBSTATUS_CACHE_MISS};
    let pages = looked_at(SQLITE_DBSTATUS_CACHE_HIT) + looked_at(SQLITE_DBSTATUS_CACHE_MISS);
    // (250 for each. The one without the word is asked for its picture too.)
    assert!(pages < 1_500, "{pages} pages");
}

#[test]
fn a_log_that_waits_is_emptied_after_whoever_had_messages_taken_in() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("test.db")).unwrap();
    let search = &store.search;
    // Two requests filled the queue, so that nobody could be woken for it.
    search.log_waits.store(true, Ordering::Release);
    search.waiting.fetch_add(1, Ordering::AcqRel);
    search.take_in().unwrap();
    let until = Instant::now() + Duration::from_secs(30);
    while search.log_waits.load(Ordering::Acquire) {
        assert!(Instant::now() < until, "nobody emptied it");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_message_that_woke_nobody_and_that_a_search_missed_is_taken_in_later() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("test.db")).unwrap();
    let conn = store.conn.lock();
    conn.execute_batch(
        "INSERT INTO sessions(id,info,internal,updated_at) VALUES ('beds','{}','',0);
         INSERT INTO entries(session_id,seq,ts,kind,body,text) VALUES ('beds',1,1,'user','{}','fence');",
    )
    .unwrap();
    // Two requests filled the queue, so that nobody could be woken for it.
    store.search.waiting.fetch_add(1, Ordering::AcqRel);
    // A chat goes on writing until the search for files has given up.
    let (reply, gave_up) = mpsc::sync_channel(1);
    let until = Instant::now() + WAITS;
    assert!(store.search.send(Request::TakeIn(reply), until).unwrap());
    gave_up.recv().unwrap();
    assert!(pending(&conn).unwrap());
    drop(conn);
    let until = Instant::now() + Duration::from_secs(60);
    while pending(&store.conn.lock()).unwrap() {
        assert!(Instant::now() < until, "nobody took it in");
        thread::sleep(Duration::from_millis(5));
    }
}

/// A message with a password was edited and sent again with an older Tessera. Both
/// copies have one number, and the index only marked the first as gone. Then this
/// one starts, and the password is taken out before the index is written anew.
#[test]
fn a_password_taken_out_while_the_index_is_written_anew_is_not_found() {
    let store = cleaned_before();
    let db = store.conn.lock();
    db.execute_batch(
        "INSERT INTO entries(session_id,seq,ts,kind,body,text)
             VALUES ('beds', 2001, 1, 'user', '{}', 'the gate opens with quillfeather77');",
    )
    .unwrap();
    while index_batch(&db).unwrap() {}
    // All of it in one part, as an older one's cleaning leaves it. Taken back and
    // sent again, and small parts put together, as its index does by itself.
    db.execute_batch(
        "INSERT INTO entries_fts(entries_fts) VALUES ('optimize');
         INSERT INTO entries_fts(entries_fts, rowid, text)
             SELECT 'delete', id, text FROM entries WHERE seq = 2001;
         INSERT INTO entries_fts(rowid, text) SELECT id, text FROM entries WHERE seq = 2001;
         INSERT INTO entries_fts(entries_fts, rank) VALUES ('usermerge', 2);
         INSERT INTO entries_fts(entries_fts, rank) VALUES ('merge', 1);
         INSERT INTO entries_fts(entries_fts, rank) VALUES ('usermerge', 4);
         UPDATE meta SET value = CAST(value AS INTEGER) WHERE key = 'fts_upto';",
    )
    .unwrap();
    assert_eq!(to_list(&db).unwrap(), Some(0), "an older one was here");
    drop(db);
    let told = Entry {
        client_id: None,
        seq: 2001,
        ts: 1,
        body: EntryBody::User {
            content: vec![ContentPart::text("the gate opens with $GATE")],
            author: None,
        },
    };
    store.replace_entry("beds", &told).unwrap();
    let db = store.conn.lock();
    let found = || -> i64 {
        let sql = "SELECT count(*) FROM entries_fts WHERE entries_fts MATCH 'quillfeather77'";
        db.query_row(sql, [], |r| r.get(0)).unwrap()
    };
    assert_eq!(found(), 0, "right after it was taken out");
    while clean_step(&db).unwrap() {}
    assert_eq!(found(), 0, "when the index was written anew");
    db.execute_batch("INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)")
        .unwrap();
}

/// The end of a reply that was cut short comes in while the index is written anew:
/// no word went away, so that goes on where it was.
#[test]
fn a_message_that_only_grew_does_not_begin_the_index_again() {
    let store = cleaned_before();
    let db = store.conn.lock();
    an_older_one_ran(&db, 7);
    let begun = |db: &Connection| is_set(db, "fts_cleaning").unwrap();
    assert!(clean_step(&db).unwrap() && begun(&db));
    let old: String = db
        .query_row("SELECT text FROM entries WHERE seq = 5", [], |r| r.get(0))
        .unwrap();
    drop(db);
    let says = |text: String| Entry {
        client_id: None,
        seq: 5,
        ts: 1,
        body: EntryBody::User {
            content: vec![ContentPart::text(text)],
            author: None,
        },
    };
    let grown = says(format!("{old} and so on"));
    store.replace_entry("beds", &grown).unwrap();
    assert!(begun(&store.conn.lock()), "it began again");
    // Words that went away: once more.
    store.replace_entry("beds", &says("$GATE".into())).unwrap();
    assert!(!begun(&store.conn.lock()));
}
