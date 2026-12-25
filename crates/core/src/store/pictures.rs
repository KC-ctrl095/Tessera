//! Big pictures stay in the database. A chat that looked at a hundred
//! screenshots holds 200 MB of them, which its turns, the history cache and
//! every reader of the history would carry around; what they get says where
//! each picture is, and whoever sends or saves one reads it then.
use std::borrow::Cow;
use std::path::PathBuf;

use rusqlite::OpenFlags;
use tessera_proto::picture::{Picture, Stored};

use super::*;
use crate::tools::images;

/// Reads them on a connection of its own: a request on its way out never
/// waits for whoever writes.
pub(super) struct Pictures {
    path: PathBuf,
    conn: Mutex<Option<Connection>>,
}

/// The `nth` picture of one message.
struct Row {
    from: Arc<Pictures>,
    session: Arc<str>,
    seq: u64,
    ts: u64,
    nth: usize,
    length: usize,
}

/// The pictures a message carries, in their order.
fn of(body: &mut EntryBody) -> impl Iterator<Item = &mut Picture> {
    let content = match body {
        EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. } => {
            content.as_mut_slice()
        }
        _ => &mut [],
    };
    content.iter_mut().filter_map(|p| match p {
        ContentPart::Image { data, .. } => Some(data),
        ContentPart::Text { .. } => None,
    })
}

/// A message with its pictures in it, wherever they were: it is about to be
/// stored, and the chat they came with may be deleted.
pub(super) fn here(mut body: EntryBody) -> Result<EntryBody> {
    for data in of(&mut body) {
        *data = data.here()?;
    }
    Ok(body)
}

impl Pictures {
    /// `None` for a database in memory: there is no file to read again.
    pub(super) fn of(conn: &Connection) -> Option<Arc<Self>> {
        let path = conn.path().filter(|p| !p.is_empty())?.into();
        Some(Arc::new(Self {
            path,
            conn: Mutex::new(None),
        }))
    }

    /// Leave the big pictures of a stored message where they are: how many
    /// bytes that keeps out of memory.
    pub(super) fn leave(self: &Arc<Self>, session: &Arc<str>, entry: &mut Entry) -> usize {
        let mut left = 0;
        for (nth, data) in of(&mut entry.body).enumerate() {
            let length = data.len();
            if length < images::BIG {
                continue;
            }
            // Every request asks for it, to know what the picture costs.
            data.size(images::size_base64);
            *data = data.stored(Row {
                from: self.clone(),
                session: session.clone(),
                seq: entry.seq,
                ts: entry.ts,
                nth,
                length,
            });
            left += length;
        }
        left
    }

    fn read(&self, row: &Row) -> Result<Option<String>> {
        store_call!(self.read(row));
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
        let mut conn = self.conn.lock();
        if conn.is_none() {
            let new = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            new.busy_timeout(std::time::Duration::from_secs(5))?;
            // Nothing here is read twice in a row.
            new.pragma_update(None, "cache_size", -256)?;
            *conn = Some(new);
        }
        let conn = conn.as_ref().expect("opened above");
        let mut stmt = conn.prepare_cached(
            "SELECT body FROM entries WHERE session_id = ?1 AND seq = ?2 AND ts = ?3",
        )?;
        let mut rows = stmt.query(params![&*row.session, row.seq as i64, row.ts as i64])?;
        let Some(found) = rows.next()? else {
            return Ok(None);
        };
        let body: Body = serde_json::from_str(found.get_ref(0)?.as_str()?)?;
        Ok(body
            .content
            .into_iter()
            .filter(|p| p.kind == "image")
            .nth(row.nth)
            .map(|p| p.data.into_owned()))
    }
}

impl Stored for Row {
    fn length(&self) -> usize {
        self.length
    }

    fn read(&self) -> Option<String> {
        self.from.read(self).unwrap_or_else(|e| {
            tracing::warn!("could not read a picture of the history: {e}");
            None
        })
    }
}
