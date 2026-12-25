//! Search has its own WAL reader. Neither ranking nor a backlog belongs on
//! the connection serving chat history.

use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::thread;
use std::time::{Duration, Instant};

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
            "SELECT id, octet_length(text) FROM entries WHERE id > ?1 ORDER BY id LIMIT 32",
        )?;
        let mut rows = stmt.query([first])?;
        while let Some(row) = rows.next()? {
            bytes += row.get::<_, usize>(1)?;
            if bytes > 32 * 1024 && last != first {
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
    if more {
        tx.execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('automerge',0)")?;
    }
    tx.execute(
        "INSERT INTO entries_fts(rowid, text) SELECT id, text FROM entries WHERE id > ?1 AND id <= ?2",
        params![first, last],
    )?;
    tx.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'fts_upto'",
        [last.to_string()],
    )?;
    if more {
        tx.execute_batch(
            "INSERT INTO entries_fts(entries_fts,rank) VALUES ('merge',12);
             INSERT INTO entries_fts(entries_fts,rank) VALUES ('automerge',4);",
        )?;
    }
    tx.commit()?;
    Ok(more)
}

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
/// How long it waits for its turn: a step of cleaning an old index, or one of
/// emptying the log, may take that long on a slow disk.
const WAITS: Duration = Duration::from_secs(4);

/// Whether every word taken out of the index before `replace_entry` removed
/// them for good is gone from its pages (`meta` "fts_clean").
fn clean(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM meta WHERE key = 'fts_clean')",
        [],
        |r| r.get(0),
    )
}

/// One step of writing the whole index anew, which leaves such words behind
/// (once for each database, a few pages at a time). `begun`: not the first
/// step. True while there is more to do.
fn clean_step(conn: &Connection, begun: &mut bool) -> rusqlite::Result<bool> {
    if clean(conn)? {
        return Ok(false);
    }
    // FTS5's own way: a number below zero starts it, others go on with it,
    // until a step changes next to nothing.
    let before = conn.total_changes();
    conn.execute(
        "INSERT INTO entries_fts(entries_fts,rank) VALUES ('merge',?1)",
        [if *begun { CLEAN_PAGES } else { -CLEAN_PAGES }],
    )?;
    *begun = true;
    let more = conn.total_changes() - before >= 2;
    if !more {
        conn.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('fts_clean', '1')",
            [],
        )?;
    }
    Ok(more)
}

/// The next piece of work on the index: when the one after it is due (`None`:
/// that was all). New messages don't wait for `due`, the cleaning does.
/// Merging copies words to new pages: the old ones are overwritten, or a
/// password taken out later would still stand on them.
fn work(conn: &Connection, begun: &mut bool, due: Instant) -> rusqlite::Result<Option<Instant>> {
    let start = Instant::now();
    conn.execute_batch("PRAGMA secure_delete = ON")?;
    let next = index_batch(conn).and_then(|more| {
        if more {
            return Ok(Some(Instant::now() + NEXT_BATCH));
        }
        if start < due {
            return Ok(Some(due));
        }
        // Nobody waits for the cleaning: a slow disk is left alone longer.
        let more = clean_step(conn, begun)?;
        let rest = (start.elapsed() * 20).clamp(CLEAN_REST, MOST_REST);
        Ok(more.then(|| Instant::now() + rest))
    });
    conn.execute_batch("PRAGMA secure_delete = FAST")?;
    next
}

#[derive(Default)]
pub(crate) struct Results {
    pub hits: Vec<(SearchHit, u64)>,
    pub catching_up: bool,
    pub cut_short: bool,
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

enum Request {
    Index,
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
    index_queued: Arc<AtomicBool>,
    /// The log is still to be emptied (`empty_log_later`).
    log_waits: Arc<AtomicBool>,
    pub(super) snapshot: Option<Arc<Mutex<Connection>>>,
}

impl Reader {
    pub(super) fn open(writer: &Arc<Mutex<Connection>>) -> Result<Self> {
        let db = writer.lock();
        let mut more = pending(&db)? || !clean(&db)?;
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
        drop(db);
        let reader = Arc::downgrade(snapshot.as_ref().unwrap_or(writer));
        let writer = Arc::downgrade(writer);
        // Keep one worker per store, with a bounded queue. Process a search
        // between batches so its snapshot never pins a growing bulk-write
        // WAL. Sleeping and ranking never hold the chat connection.
        let (requests, queue) = mpsc::sync_channel(2);
        let index_queued = Arc::new(AtomicBool::new(false));
        let queued = index_queued.clone();
        let log_waits = Arc::new(AtomicBool::new(false));
        let log = log_waits.clone();
        thread::Builder::new()
            .name("history-search".into())
            .spawn(move || {
                let (mut batches, mut begun, mut due) = (0u32, false, Instant::now());
                // Somebody else was writing: the messages are tried again at once.
                let mut behind = false;
                loop {
                    let request = if more {
                        let wait = if behind {
                            NEXT_BATCH
                        } else {
                            due.saturating_duration_since(Instant::now())
                        };
                        match queue.recv_timeout(wait) {
                            Ok(req) => Some(req),
                            Err(mpsc::RecvTimeoutError::Timeout) => None,
                            Err(_) => break,
                        }
                    } else {
                        let Ok(req) = queue.recv() else { break };
                        Some(req)
                    };
                    match request {
                        Some(Request::Search(mut query, reply)) => {
                            let Some(reader) = reader.upgrade() else {
                                break;
                            };
                            let conn = reader.lock();
                            let _ = reply.send(None);
                            query.deadline = Instant::now() + LOOKS;
                            let result = query.run(&conn);
                            conn.progress_handler(0, None::<fn() -> bool>);
                            more |= log.load(Ordering::Acquire)
                                || result.as_ref().is_ok_and(|r| r.catching_up);
                            let _ = reply.send(Some(result));
                            continue;
                        }
                        Some(Request::Index) => queued.store(false, Ordering::Release),
                        None => (),
                    }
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
                    more = match work(backfill.as_ref().unwrap_or(&conn), &mut begun, due) {
                        Ok(next) => {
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
            index_queued,
            log_waits,
            snapshot,
        })
    }

    /// Somebody was in the way of `log_emptied`: again as soon as they are done.
    pub(super) fn empty_log_later(&self) {
        self.log_waits.store(true, Ordering::Release);
        self.index_later();
    }

    pub(super) fn index_later(&self) {
        if !self.index_queued.swap(true, Ordering::AcqRel)
            && self.requests.try_send(Request::Index).is_err()
        {
            // A full queue includes a search which also checks the mark.
            self.index_queued.store(false, Ordering::Release);
        }
    }

    fn search(&self, query: Query) -> Result<Results> {
        let turn = Instant::now() + WAITS;
        let (reply, result) = mpsc::sync_channel(2);
        let mut request = Request::Search(query, reply);
        loop {
            match self.requests.try_send(request) {
                Ok(()) => break,
                Err(TrySendError::Full(back)) if Instant::now() < turn => {
                    request = back;
                    thread::sleep(Duration::from_millis(10));
                }
                Err(TrySendError::Full(_)) => return Ok(Results::timeout()),
                Err(TrySendError::Disconnected(_)) => {
                    return Err(anyhow!("History search stopped"));
                }
            }
        }
        // Bound the caller too, even inside a single slow FTS operation
        // or disk read where SQLite cannot yet run its progress handler.
        let mut until = turn;
        loop {
            match result.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(None) => until = Instant::now() + LOOKS,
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
        let found = self.search.search(Query {
            words,
            session: None,
            since: 0,
            limit,
            chats: true,
            deadline: Instant::now() + LOOKS,
        })?;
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
        // What was written with files, by where these are.
        let with_words = match words.is_empty() {
            true => HashMap::new(),
            false => self.said_with_files(&words)?,
        };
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
        // A picture sent with a message stands in it, not in a file.
        if kind.is_none() || is_kind("image/png") {
            out.extend(self.sent_pictures(&words, limit)?);
            out.sort_by_key(|hit| std::cmp::Reverse(hit.file.created_at));
            out.truncate(limit);
        }
        Ok(out)
    }

    /// The pictures in the person's messages that have the words, the newest first.
    fn sent_pictures(&self, words: &[&str], limit: usize) -> Result<Vec<FileHit>> {
        let most = if words.is_empty() { limit } else { 200 };
        let asked = self::words(&words.join(" "));
        let holds = r#"instr(e.body, '"type":"image"') > 0"#;
        let mut out = Vec::new();
        for (chat, entry, said) in self.messages_with(words, holds, most)? {
            let hits = pictures_in(&chat, &entry).into_iter();
            out.extend(hits.filter(|hit| said | held(&asked, &hit.file.name) == all(&asked)));
        }
        for hit in &mut out {
            let chat = hit.file.session_id.as_deref().unwrap_or_default();
            hit.session_title = self.session_title(chat)?.map_or_else(String::new, |t| t.0);
        }
        Ok(out)
    }

    /// The person's messages that brought files, where these and their names
    /// hold the words: each file's place, the message and what it says.
    fn said_with_files(&self, words: &[&str]) -> Result<HashMap<String, (u64, String)>> {
        let asked = self::words(&words.join(" "));
        let mut out = HashMap::new();
        for (_, entry, said) in
            self.messages_with(words, "instr(e.text, ' · saved at ') > 0", 200)?
        {
            let Some((words, files)) = with_files(&entry) else {
                continue;
            };
            for (name, path) in files {
                if said | held(&asked, &name) == all(&asked) && said != 0 {
                    out.entry(path).or_insert((entry.seq, words.clone()));
                }
            }
        }
        Ok(out)
    }

    /// The person's newest messages with the words (none: with a picture)
    /// and with what `holds` asks for: the chat, the message, and which of
    /// the words are theirs and not only in the note about a file.
    fn messages_with(
        &self,
        words: &[&str],
        holds: &str,
        most: usize,
    ) -> Result<Vec<(String, Entry, Held)>> {
        let asked = self::words(&words.join(" "));
        let asks = match words {
            [] => vec![Ask::plain("\"attached image\"".into())],
            _ if asked.is_empty() => Vec::new(),
            _ => every(&asked),
        };
        let mut out = Vec::new();
        // Not on the connection that serves the chats, and never for long.
        let conn = self.search.snapshot.as_ref().unwrap_or(&self.conn).lock();
        for Ask { fts, told } in asks {
            let most_time = if told.is_empty() {
                Duration::from_millis(500)
            } else {
                OTHER_SPELLING
            };
            let until = Instant::now() + most_time;
            conn.progress_handler(1000, Some(move || Instant::now() >= until));
            let mut stmt = conn.prepare_cached(&format!(
                "SELECT e.session_id, e.seq, e.ts, e.body, highlight(entries_fts, 0, char(1), char(2))
                 FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid
                 WHERE entries_fts MATCH ?1 AND e.kind = 'user' AND {holds}{told}
                 ORDER BY entries_fts.rowid DESC LIMIT ?2"
            ))?;
            let mut rows = stmt.query(params![fts, most as i64])?;
            while let Ok(Some(row)) = rows.next() {
                let body = row.get_ref(3)?.as_str()?;
                let Ok(entry) = decode_entry(row.get(1)?, row.get(2)?, body) else {
                    continue;
                };
                let (text, marks) = unmark(row.get_ref(4)?.as_str()?);
                let said = sentence(&text, &marks, &entry.body, &asked).map_or(0, |(_, held)| held);
                out.push((row.get(0)?, entry, said));
            }
        }
        conn.progress_handler(0, None::<fn() -> bool>);
        Ok(out)
    }

    /// The message a file came with, and what that says.
    fn came_with(&self, chat: &str, path: &str) -> Result<Option<(u64, String)>> {
        let conn = self.conn.lock();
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
            // Its note stands behind it. With a place there, it is a file too.
            let note = content.get(nth + 1..nth + 2).unwrap_or_default();
            if crate::engine::files_of(note).any(|(_, path)| std::path::Path::new(path).is_file()) {
                return None;
            }
            let name = note.first().and_then(crate::engine::name_of);
            Some(FileHit {
                file: SharedFile {
                    id: format!("sent:{chat}:{}:{nth}", entry.seq),
                    name: name.unwrap_or("Photo").to_string(),
                    mime: mime.clone(),
                    size: (data.len() / 4 * 3) as u64,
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

/// Which picture of which message an id from `pictures_in` stands for.
pub(crate) fn sent_picture(id: &str) -> Option<(&str, u64, usize)> {
    let mut parts = id.strip_prefix("sent:")?.split(':');
    let (chat, seq, nth) = (parts.next()?, parts.next()?, parts.next()?);
    let place = (chat, seq.parse().ok()?, nth.parse().ok()?);
    parts.next().is_none().then_some(place)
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
    /// None: a harness helper's page, nowhere to go to.
    list: Vec<Option<Chat>>,
    at: HashMap<String, usize>,
    /// How many messages have each word.
    often: [usize; MOST_WORDS],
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

/// What a person's search looks for in one go.
struct Look<'a> {
    words: &'a [Word],
    /// Only messages with all the words.
    every: bool,
    /// Only what people and agents wrote. Otherwise only commands' output and helpers.
    said: bool,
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
        let mut ask = every(&self.words).swap_remove(0);
        let rank_until = self.deadline - Duration::from_millis(250);
        self.collect(&tx, &ask, rank_until, true, &mut out)?;
        if out.hits.is_empty() && !out.cut_short && self.words.len() > 1 {
            ask = any_of(&self.words);
            self.collect(&tx, &ask, rank_until, true, &mut out)?;
        }
        // ORDER BY may not have yielded even one row. Spend the last
        // fraction of the same budget on recent matches without ranking.
        if out.cut_short && out.hits.is_empty() {
            self.collect(&tx, &ask, self.deadline, false, &mut out)?;
        }
        Ok(out)
    }

    fn collect(
        &self,
        conn: &Connection,
        ask: &Ask,
        until: Instant,
        rank: bool,
        out: &mut Results,
    ) -> Result<()> {
        if Instant::now() >= until {
            out.cut_short = true;
            return Ok(());
        }
        conn.progress_handler(1000, Some(move || Instant::now() >= until));
        let order = if rank {
            "bm25(entries_fts)"
        } else {
            "entries_fts.rowid DESC"
        };
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT e.session_id, e.seq, snippet(entries_fts, 0, '«', '»', '…', 24), s.info, e.ts
             FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sessions s ON s.id = e.session_id
             WHERE entries_fts MATCH ?1 AND (?2 IS NULL OR e.session_id = ?2) AND e.ts >= ?4
               AND coalesce(json_extract(s.info, '$.internal'), 0) = 0
             ORDER BY {order} LIMIT ?3"
        ))?;
        let mut rows = stmt.query(params![ask.fts, self.session, self.limit, self.since])?;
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
        Ok(())
    }

    /// The chats where all the words were said: in one message, else in several and the name. Then those where a
    /// command printed them or a helper wrote them. Where nothing has them all: what has some, which each says.
    fn chats(&self, conn: &Connection, out: &mut Results) -> Result<()> {
        let told = Cell::new(OTHER_SPELLING);
        let mut found = self.with_all(conn, true, &told)?;
        if found.is_empty() {
            let mut some = self.with_some(conn, &told)?;
            if some.iter().any(|c| c.held == all(&self.words)) {
                some.retain(|c| c.held == all(&self.words));
                found = some;
            } else {
                found = self.with_all(conn, false, &told)?;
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

    fn with_all(&self, conn: &Connection, said: bool, told: &Cell<Duration>) -> Result<Vec<Chat>> {
        let look = Look {
            words: &self.words,
            every: true,
            said,
            most: MESSAGES,
            from: i64::MAX,
            told,
        };
        let mut found = Chats::default();
        for ask in every(&self.words) {
            self.look(conn, &ask, &look, &mut found)?;
        }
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
        conn.progress_handler(1000, Some(move || Instant::now() >= until));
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
            true => self.deadline,
            false if had == 0 => self.deadline.min(start + look.told.get()),
            false => self
                .deadline
                .min(start + look.told.get().min(OTHER_SPELLING / 3)),
        };
        if start >= until {
            found.cut_short |= typed;
            return Ok(());
        }
        conn.progress_handler(1000, Some(move || Instant::now() >= until));
        let what = if look.said {
            "e.kind IN ('user','assistant') AND s.list_kind != 'subagent'"
        } else {
            "(e.kind = 'tool_result' OR s.list_kind = 'subagent' AND e.kind = 'assistant')"
        };
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT e.session_id, e.seq, e.ts, e.body, highlight(entries_fts, 0, char(1), char(2)), s.info, e.id
             FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sessions s ON s.id = e.session_id
             WHERE entries_fts MATCH ?1 AND entries_fts.rowid <= ?2 AND {what}{}
             ORDER BY entries_fts.rowid DESC",
            ask.told
        ))?;
        let mut rows = stmt.query(params![ask.fts, look.from])?;
        for n in 0.. {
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
                    let info: SessionInfo = serde_json::from_str(row.get_ref(5)?.as_str()?)?;
                    // A harness helper's page is nowhere to go to.
                    found.list.push((!info.internal).then(|| Chat {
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
            let entry = decode_entry(seq, ts, row.get_ref(3)?.as_str()?)?;
            if tessera_proto::is_protocol_entry(&entry) {
                continue;
            }
            let (text, marks) = unmark(row.get_ref(4)?.as_str()?);
            let Some((snippet, here)) = sentence(&text, &marks, &entry.body, look.words) else {
                continue;
            };
            // One of the words may be only in what a tool was called with. And data a tool gave the agent is nothing to
            // read.
            if look.every && here != all(look.words) || !look.said && !readable(&snippet) {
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

/// More words than signs, and no field of an object.
fn readable(line: &str) -> bool {
    let line = line.replace(['«', '»'], "");
    let signs = line.chars().filter(|c| !c.is_alphanumeric() && *c != ' ');
    !line.contains("\":") && signs.count() * 4 < line.chars().count()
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
