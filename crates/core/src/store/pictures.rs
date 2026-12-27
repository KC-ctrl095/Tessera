//! Big pictures stay in the database. A chat that looked at a hundred
//! screenshots holds 200 MB of them, which its turns, the history cache and
//! every reader of the history would carry around; what they get says where
//! each picture is, and whoever sends or saves one reads it then.
use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::OnceLock;

use rusqlite::OpenFlags;
use tessera_proto::picture::{Picture, Stored};

use super::*;
use crate::tools::images;

/// Reads them on a connection of its own: a request on its way out never
/// waits for whoever writes. It may wait for whoever looks at a chat, which is
/// read here too ([`Store::beside`]).
pub(super) struct Pictures {
    path: PathBuf,
    conn: Mutex<Option<Connection>>,
    /// Messages read whole for one of their pictures.
    #[cfg(test)]
    pub(super) whole: std::sync::atomic::AtomicUsize,
}

/// The picture that is the `nth` part of one message.
struct Row {
    from: Arc<Pictures>,
    session: Arc<str>,
    seq: u64,
    ts: u64,
    nth: usize,
    length: usize,
    bytes: usize,
    /// Where its base64 begins in the stored message, known once it was read.
    at: OnceLock<usize>,
}

/// The pictures a message carries, each with its place among the parts.
fn of(body: &mut EntryBody) -> impl Iterator<Item = (usize, &mut Picture)> {
    let content = match body {
        EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. } => {
            content.as_mut_slice()
        }
        _ => &mut [],
    };
    let parts = content.iter_mut().enumerate();
    parts.filter_map(|(nth, p)| match p {
        ContentPart::Image { data, .. } => Some((nth, data)),
        ContentPart::Text { .. } => None,
    })
}

/// Whether a message carries pictures that stay in the database.
pub(super) fn any(body: &EntryBody) -> bool {
    match body {
        EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. } => content
            .iter()
            .any(|p| matches!(p, ContentPart::Image { data, .. } if data.len() >= images::BIG)),
        _ => false,
    }
}

/// What a message weighs without its pictures.
pub(super) fn words(entry: &Entry) -> usize {
    let mut entry = entry.clone();
    of(&mut entry.body).for_each(|(_, data)| *data = "".into());
    crate::util::json_len(&entry)
}

/// A message with its pictures in it, wherever they were: it is about to be
/// stored, and the chat they came with may be deleted.
pub(super) fn here(mut body: EntryBody) -> Result<EntryBody> {
    for (_, data) in of(&mut body) {
        *data = data.here()?;
    }
    Ok(body)
}

/// For a device that asks for the pictures it shows: `entry` says of its big
/// ones where they are. How many bytes it doesn't carry then.
pub(crate) fn tell(session: &str, entry: &mut Entry) -> usize {
    let (seq, ts, mut told) = (entry.seq, entry.ts, 0);
    for (nth, data) in of(&mut entry.body) {
        let length = data.len();
        if length < images::BIG {
            continue;
        }
        let mut sides = data.size(images::size_base64);
        if data.turned(images::turned_base64) {
            sides = sides.map(|(width, height)| (height, width));
        }
        *data = Picture::told(tessera_proto::PictureRef {
            id: search::sent_id(session, seq, Some(ts), nth),
            size: data.bytes() as u64,
            width: sides.map(|s| s.0),
            height: sides.map(|s| s.1),
        });
        told += length;
    }
    told
}

/// `take` gets the base64 of the `nth` part of a message, if that is a
/// picture (`ts`: and it is still the message of that time), and where that
/// begins in the stored message, if it stands there just so.
pub(super) fn text_of<T>(
    conn: &Connection,
    (session, seq, nth): (&str, u64, usize),
    ts: Option<u64>,
    take: impl FnOnce(&str, Option<usize>) -> T,
) -> Result<Option<T>> {
    #[derive(Deserialize)]
    struct Body<'a> {
        #[serde(borrow, default)]
        content: Vec<Part<'a>>,
    }
    #[derive(Deserialize)]
    struct Part<'a> {
        #[serde(borrow, rename = "type")]
        kind: Cow<'a, str>,
        #[serde(borrow, default)]
        data: Cow<'a, str>,
    }
    let mut stmt = conn.prepare_cached(
        "SELECT body FROM entries WHERE session_id = ?1 AND seq = ?2 AND ts = ifnull(?3, ts)",
    )?;
    let mut rows = stmt.query(params![session, seq as i64, ts.map(|ts| ts as i64)])?;
    let Some(found) = rows.next()? else {
        return Ok(None);
    };
    let found = found.get_ref(0)?.as_str()?;
    let body: Body = serde_json::from_str(found)?;
    let part = body.content.get(nth).filter(|p| p.kind == "image");
    Ok(part.map(|p| {
        let at = match &p.data {
            Cow::Borrowed(text) => Some(text.as_ptr() as usize - found.as_ptr() as usize),
            Cow::Owned(_) => None,
        };
        take(&p.data, at)
    }))
}

impl Pictures {
    /// `None` for a database in memory: there is no file to read again.
    pub(super) fn of(conn: &Connection) -> Option<Arc<Self>> {
        let path = conn.path().filter(|p| !p.is_empty())?.into();
        Some(Arc::new(Self {
            path,
            conn: Mutex::new(None),
            #[cfg(test)]
            whole: Default::default(),
        }))
    }

    /// Leave the big pictures of a stored message where they are: how many
    /// bytes that keeps out of memory.
    pub(super) fn leave(self: &Arc<Self>, session: &Arc<str>, entry: &mut Entry) -> usize {
        let mut left = 0;
        for (nth, data) in of(&mut entry.body) {
            let length = data.len();
            if length < images::BIG {
                continue;
            }
            // Every request asks for it, to know what the picture costs.
            data.size(images::size_base64);
            data.turned(images::turned_base64);
            *data = data.stored(Row {
                from: self.clone(),
                session: session.clone(),
                seq: entry.seq,
                ts: entry.ts,
                nth,
                length,
                bytes: data.bytes(),
                at: OnceLock::new(),
            });
            left += length;
        }
        left
    }

    fn read(&self, row: &Row) -> Result<Option<String>> {
        store_call!(self.read(row));
        self.with(|conn| {
            // (The first request that sends it finds it, all the others know.)
            if let Some(at) = row.at.get()
                && let Ok(text) = again(conn, row, *at)
            {
                return Ok(Some(text));
            }
            #[cfg(test)]
            self.whole
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let place = (&*row.session, row.seq, row.nth);
            text_of(conn, place, Some(row.ts), |text, at| {
                if let Some(at) = at {
                    let _ = row.at.set(at);
                }
                text.to_string()
            })
        })
    }

    pub(super) fn with<T>(&self, read: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let mut conn = self.conn.lock();
        if conn.is_none() {
            let new = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            new.busy_timeout(std::time::Duration::from_secs(5))?;
            // Nothing here is read twice in a row.
            new.pragma_update(None, "cache_size", -256)?;
            *conn = Some(new);
        }
        read(conn.as_ref().expect("opened above"))
    }

    /// Nothing is read from here on, until this goes.
    pub(super) fn hold(&self) -> parking_lot::MutexGuard<'_, Option<Connection>> {
        self.conn.lock()
    }
}

/// A picture straight from where it was found in its message, without the rest
/// of it. An error: it doesn't stand there any more.
fn again(conn: &Connection, row: &Row, at: usize) -> Result<String> {
    // (One state of the database: the number of a row that went is used again.)
    let now = conn.unchecked_transaction()?;
    let id = now
        .prepare_cached("SELECT id FROM entries WHERE session_id = ?1 AND seq = ?2 AND ts = ?3")?
        .query_row(params![&*row.session, row.seq as i64, row.ts as i64], |r| {
            r.get(0)
        })?;
    let body = now.blob_open("main", "entries", "body", id, true)?;
    let (mut text, mut ends) = (vec![0; row.length], [[0]; 2]);
    body.read_at_exact(&mut ends[0], at - 1)?;
    body.read_at_exact(&mut text, at)?;
    body.read_at_exact(&mut ends[1], at + row.length)?;
    // (No way out in the middle, so that many letters are compared at once. The
    // right text is looked through to its end anyway.)
    let quote = b'"';
    let quoted = text.iter().fold(false, |any, sign| any | (*sign == quote));
    anyhow::ensure!(
        ends == [[quote]; 2] && !quoted,
        "not one whole text of the message"
    );
    Ok(String::from_utf8(text)?)
}

impl Stored for Row {
    fn length(&self) -> usize {
        self.length
    }

    fn bytes(&self) -> usize {
        self.bytes
    }

    fn read(&self) -> Option<String> {
        self.from.read(self).unwrap_or_else(|e| {
            tracing::warn!("could not read a picture of the history: {e}");
            None
        })
    }
}
