//! SQLite persistence. Every history item is written as soon as it exists, so a
//! crash loses at most the in-flight model stream, never completed work.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, anyhow};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use tessera_proto::{
    ChatNeed, ContentPart, DeviceClient, DeviceInfo, Entry, EntryBody, Job, SearchHit, SessionInfo,
    SessionListCursor, SessionListPage, SessionStatus,
};

use crate::util::{new_id, now_ms, sha256_hex};

// Keep the synchronous API used by tools and engine callbacks, but hand
// off a Tokio worker before contending on the database or doing disk I/O.
// Re-entry is one call deep; blocking::run restores its flag even on panic.
macro_rules! store_call {
    ($this:ident.$method:ident($($arg:expr),* $(,)?)) => {
        if crate::blocking::needed() {
            return crate::blocking::run(|| $this.$method($($arg),*));
        }
        let _store_activity = crate::activity::enter(&crate::activity::Label(
            concat!("store:", stringify!($method)),
        ));
    };
    (Self::$method:ident($($arg:expr),* $(,)?)) => {
        if crate::blocking::needed() {
            return crate::blocking::run(|| Self::$method($($arg),*));
        }
        let _store_activity = crate::activity::enter(&crate::activity::Label(
            concat!("store:", stringify!($method)),
        ));
    };
}

/// Notifications for devices and downloadable files.
pub mod notify;
pub use notify::{NewNotification, Recorded, Replace};
mod history;
/// Each run of a scheduled job.
pub mod job_runs;
mod search;
pub(crate) use search::{sent_at, sent_picture};
#[cfg(test)]
mod kept_queries_tests;
#[cfg(test)]
mod stall_tests;
mod unsettled;
pub(crate) use unsettled::{Settled, Unsettled};
mod usage;
pub use history::HistoryPage;
mod pictures;
pub(crate) use pictures::tell as tell_of_pictures;

/// How long the connection the chats use waits for another one.
const BUSY: std::time::Duration = std::time::Duration::from_secs(5);

/// The index trigger becomes batching (once): only rows already indexed
/// (`fts_upto`) are removed from the index when deleted. A new database has
/// nothing to clean up (`search::clean_step`) or to list (`search::to_list`).
const FTS_BATCHED: &str = r#"
DROP TRIGGER IF EXISTS entries_ai;
DROP TRIGGER IF EXISTS entries_ad;
CREATE TRIGGER entries_ad AFTER DELETE ON entries
WHEN old.id <= (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'fts_upto') BEGIN
    INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
INSERT OR REPLACE INTO meta(key, value) VALUES ('fts_upto', (SELECT coalesce(MAX(id), '0 listed') FROM entries));
INSERT INTO meta(key, value) VALUES ('fts_batched', '1');
INSERT OR IGNORE INTO meta(key, value) SELECT 'fts_clean', '1' WHERE NOT EXISTS (SELECT 1 FROM entries);
"#;

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
-- Old rows leave the pages that are written anyway: the first page of a table
-- would keep a copy of its first rows for good.
PRAGMA secure_delete = FAST;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    info        TEXT NOT NULL,
    internal    TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    archived    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS session_history_revisions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_queues (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
    id          INTEGER PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    ts          INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    body        TEXT NOT NULL,
    text        TEXT NOT NULL DEFAULT '',
    UNIQUE (session_id, seq)
);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
    text, content='entries', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);

-- What people and agents said, by the entry's number: whoever looks for that
-- needn't read what commands printed, which is most of it. And the person's
-- messages from before 0.3.0 with a picture the index has no word for. Both hold
-- all of the index if its mark says so (`search::listed`).
CREATE TABLE IF NOT EXISTS said (id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS old_pictures (id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS tool_runs (
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    call_id     TEXT NOT NULL,
    tool        TEXT NOT NULL,
    status      TEXT NOT NULL,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    PRIMARY KEY (session_id, call_id)
);

CREATE TABLE IF NOT EXISTS artifacts (
    id          TEXT PRIMARY KEY,
    session_id  TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    label       TEXT NOT NULL,
    content     BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS file_snapshots (
    id          INTEGER PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    path        TEXT NOT NULL,
    content     BLOB,
    ts          INTEGER,
    after_hash  TEXT
);

CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS boards (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    data        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS boards_session ON boards(session_id);
-- What lists need of a board, without a body of megabytes (`content_ref`).
-- Triggers keep it, so a board an older Tessera wrote is right here too (they
-- delete first: inside an upsert, OR REPLACE would follow the upsert's rule).
CREATE TABLE IF NOT EXISTS board_info (
    id          TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
    session_id  TEXT NOT NULL,
    data        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS board_info_session ON board_info(session_id);
CREATE VIEW IF NOT EXISTS board_heads AS
    SELECT id, session_id, CASE WHEN length(data) > 32768 THEN
        json_set(json_replace(data, '$.content.html', '', '$.content.markdown', '', '$.content.data', ''),
            '$.content_ref', json('true')) ELSE data END AS data
    FROM boards WHERE json_valid(data);
CREATE TRIGGER IF NOT EXISTS board_info_added AFTER INSERT ON boards BEGIN
    DELETE FROM board_info WHERE id = NEW.id;
    INSERT INTO board_info SELECT * FROM board_heads WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS board_info_changed AFTER UPDATE ON boards BEGIN
    DELETE FROM board_info WHERE id = NEW.id;
    INSERT INTO board_info SELECT * FROM board_heads WHERE id = NEW.id;
END;
INSERT OR IGNORE INTO board_info SELECT * FROM board_heads
    WHERE id IN (SELECT id FROM boards EXCEPT SELECT id FROM board_info);

CREATE TABLE IF NOT EXISTS devices (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL,
    last_seen   INTEGER
);

CREATE TABLE IF NOT EXISTS pairing_codes (code TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_pairing_codes (
    code TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    voice_chat TEXT NOT NULL
);

-- The engine's private per-session state (the frozen prompt and the like),
-- apart from `sessions` so the frequent info updates don't rewrite it.
CREATE TABLE IF NOT EXISTS session_state (
    id          TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    internal    TEXT NOT NULL,
    revision    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notes (
    id          TEXT PRIMARY KEY,
    updated_at  INTEGER NOT NULL,
    data        TEXT NOT NULL
);

-- Cover the rename preflight without opening note bodies. An older server's
-- row has no target hint and counts against the scan budget conservatively.
CREATE INDEX IF NOT EXISTS notes_rename_meta ON notes(
    id, json_extract(data, '$.title'), octet_length(data), json_extract(data, '$._link_names')
);

-- Versions of a note kept from before a change (its history).
CREATE TABLE IF NOT EXISTS note_versions (
    note_id     TEXT NOT NULL,
    version     INTEGER NOT NULL,
    size        INTEGER NOT NULL,
    data        TEXT NOT NULL,
    PRIMARY KEY (note_id, version)
);

-- One row per model response; kept when its chat is deleted.
CREATE TABLE IF NOT EXISTS usage (
    ts          INTEGER NOT NULL,
    session_id  TEXT,
    provider    TEXT NOT NULL,
    model       TEXT NOT NULL,
    kind        TEXT NOT NULL,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cost        REAL,
    -- The API-equivalent cost the provider reported itself (Claude Code).
    api_cost    REAL,
    fast        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);

-- A chat's artifacts, looked up when it is deleted.
CREATE INDEX IF NOT EXISTS artifacts_session ON artifacts(session_id);
"#;

/// Usage already in stored chats, recorded once when the `usage` table is
/// new (titles and summaries weren't kept, so only conversation turns).
const USAGE_BACKFILL: &str = r#"
INSERT INTO usage(ts, session_id, provider, model, kind, input, output, cache_read, cache_write, cost)
SELECT e.ts, e.session_id,
       coalesce(json_extract(e.body, '$.model.provider'), ''),
       coalesce(json_extract(e.body, '$.model.model'), ''),
       CASE
           WHEN json_extract(s.info, '$.internal') = 1
             OR (json_extract(s.info, '$.kind') = 'subagent' AND json_extract(s.info, '$.title') = 'Memory review')
               THEN 'memory'
           WHEN json_extract(s.info, '$.kind') IN ('subagent', 'job') THEN json_extract(s.info, '$.kind')
           ELSE 'chat'
       END,
       coalesce(json_extract(e.body, '$.usage.input'), 0),
       coalesce(json_extract(e.body, '$.usage.output'), 0),
       coalesce(json_extract(e.body, '$.usage.cache_read'), 0),
       coalesce(json_extract(e.body, '$.usage.cache_write'), 0),
       json_extract(e.body, '$.usage.cost_usd')
FROM entries e JOIN sessions s ON s.id = e.session_id
WHERE e.kind = 'assistant'
  AND coalesce(json_extract(e.body, '$.usage.input'), 0) + coalesce(json_extract(e.body, '$.usage.output'), 0)
    + coalesce(json_extract(e.body, '$.usage.cache_read'), 0) > 0
"#;

/// One model response, for the usage stats.
pub struct UsageRecord<'a> {
    pub session_id: Option<&'a str>,
    pub model: &'a tessera_proto::ModelRef,
    /// `chat`, `subagent`, `memory`, `title`, `compaction`, `job` or `other`.
    pub kind: &'a str,
    pub fast: bool,
    pub usage: &'a tessera_proto::Usage,
    /// What it would cost at API prices, as the provider itself reported
    /// it (Claude Code's `total_cost_usd`); used instead of the price list.
    pub api_cost: Option<f64>,
}

/// Usage summed by day, model, kind and speed.
pub struct UsageGroup {
    pub day: String,
    pub provider: String,
    pub model: String,
    pub kind: String,
    pub fast: bool,
    /// `cost_usd` is the cost recorded with each request.
    pub totals: tessera_proto::UsageTotals,
    /// The requests whose provider reported their API cost: that cost, and
    /// their `input`, `output`, `cache_read` and `cache_write` tokens.
    pub reported: Option<(f64, [u64; 4])>,
}

/// A stored note. Notes of an older Tessera have no `keep_from_agents`
/// (every agent reads them now) and an `all_bots` that meant something else:
/// it always says the opposite of `keep_from_agents` (older apps show it).
fn read_note(data: &str) -> Option<tessera_proto::Note> {
    let mut n: tessera_proto::Note = serde_json::from_str(data).ok()?;
    n.all_bots = !n.keep_from_agents;
    Some(n)
}

/// A small, storage-only hint. A missing hint means “possibly matches”, never
/// “no links”. Splitting on each opener keeps even malformed Markdown linear.
fn encode_note(note: &tessera_proto::Note) -> Result<String> {
    #[derive(serde::Serialize)]
    struct Stored<'a> {
        #[serde(flatten)]
        note: &'a tessera_proto::Note,
        _link_names: String,
    }
    let mut names = String::from("\n");
    for part in note.content.split("[[").skip(1) {
        let Some((inner, _)) = part.split_once("]]") else {
            continue;
        };
        let name = inner.split(['#', '|']).next().unwrap_or("").trim();
        if name.is_empty() || name.contains(['[', ']', '\n']) {
            continue;
        }
        if names.len() + name.len() > 1024 {
            return Ok(serde_json::to_string(note)?);
        }
        names.push_str(&name.to_lowercase());
        names.push('\n');
    }
    Ok(serde_json::to_string(&Stored {
        note,
        _link_names: names,
    })?)
}

/// The user's Stop counts at one moment: this computer's Stop file and each
/// machine's (by id). Counts only go up and are kept where they are counted.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct StopMarks {
    pub here: u32,
    pub machines: std::collections::BTreeMap<String, u32>,
}

impl StopMarks {
    fn is_none(&self) -> bool {
        self.here == 0 && self.machines.values().all(|n| *n == 0)
    }
}

/// A helper/bot attempt's terminal cause, never inferred from a later session status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AttemptOutcome {
    Completed,
    Failed,
    Stopped,
    TimedOut,
    Exhausted,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Attempt {
    /// Stable within setup, execution and handoff finalization.
    #[serde(default)]
    pub id: String,
    /// Only a safe diagnostic, never raw provider error metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe_cause: Option<String>,
    /// Entries strictly after this boundary belong to this attempt.
    pub from_seq: u64,
    /// Inclusive end, recorded with the terminal result (None while running).
    #[serde(default)]
    pub to_seq: Option<u64>,
    /// None while the attempt is in flight. No text from it is a final report.
    pub outcome: Option<AttemptOutcome>,
}

impl Attempt {
    /// The only pending-to-terminal transition. Cause and boundary are atomic.
    pub fn finish(
        &mut self,
        outcome: AttemptOutcome,
        end: u64,
        safe_cause: Option<String>,
    ) -> bool {
        if self.outcome.is_some() {
            return false;
        }
        self.outcome = Some(outcome);
        self.to_seq = Some(end);
        self.safe_cause = safe_cause;
        true
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointHeadroom {
    pub model: tessera_proto::ModelRef,
    pub trigger: u64,
    pub learned_at: u64,
}

/// Bot ids whose chat access also applies to work delegated to this bot.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelegatedRecall {
    pub chat: String,
    pub senders: Vec<String>,
}

impl SessionInternal {
    /// What `model`'s own count of a request is to Tessera's estimate of it
    /// in this chat (1 until it answered here).
    pub(crate) fn calibration(&self, model: &tessera_proto::ModelRef) -> f64 {
        self.calibrations.get(&model.model).copied().unwrap_or(1.0)
    }

    /// `model` counted `ratio` times the estimate of a request.
    pub(crate) fn calibrate(&mut self, model: &tessera_proto::ModelRef, ratio: f64) {
        let known = self
            .calibrations
            .entry(model.model.clone())
            .or_insert(ratio);
        *known = *known * 0.5 + ratio * 0.5;
    }

    pub(crate) fn record_delivery(&mut self, entry: &Entry, unread: bool) {
        self.human_at = entry.ts;
        if unread {
            self.unread_human.push(entry.seq);
        }
    }

    pub(crate) fn trim_review_skips(&mut self, last: u64) {
        self.skipped_reviews.retain_mut(|(from, to)| {
            *to = (*to).min(last);
            *from <= last
        });
    }
}

/// `skip_serializing_if` for a zero count.
fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// Begins the state of a call in `tool_runs` until the history has the reply
/// it is in ([`Store::tool_seen`]): its hook may ask before that ends.
const UNSEEN: &str = "unseen-";

/// What the journal says of a tool call (`tool_runs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolRun {
    /// It had not started. `whole`: the transcript has its arguments as they
    /// were, with nothing taken out of them.
    Waiting {
        whole: bool,
    },
    Started,
    Finished,
}

/// A question the user was asked and what they said, kept until the call it
/// belongs to starts, so a restart shows the same card and an answer counts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeldAsk {
    pub request: tessera_proto::ApprovalRequest,
    /// Of the exact arguments (those in `request` are shown ones).
    pub arguments: String,
    pub asked_at: u64,
    pub mode: tessera_proto::PermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<tessera_proto::ApprovalDecision>,
    /// The agent was told of the yes after a restart: the same call again
    /// needs no new one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told: bool,
}

/// Who asked a bot something in this conversation, kept so that a restart
/// carries on with it as it was.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AskedBy {
    pub work: tessera_proto::WorkingFor,
    /// How deep in bots asking bots.
    pub depth: u8,
    /// Where its approvals show.
    pub approvals_on: String,
    /// The call that asked waits for the answer.
    pub waits: bool,
    /// It has answered (or was stopped).
    pub done: bool,
}

/// A command in the background, for after a restart.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RunningCommand {
    pub id: String,
    pub what: String,
    /// The call that started it, and what the agent said of it.
    #[serde(default)]
    pub call: String,
    #[serde(default)]
    pub about: String,
    /// It waits for its turn, and this is what it takes to start it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits: Option<crate::tools::bash::HeldCommand>,
    /// It ended with the server, and its chat hasn't been told yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ended: bool,
}

/// Engine-private per-session state persisted next to the public info.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionInternal {
    /// Live turn’s initiating human entry and whether it was spoken. Never persisted.
    #[serde(skip)]
    #[doc(hidden)]
    pub turn_human: Option<(u64, bool)>,
    // The two that are long and hardly ever change stand first: what changes
    // behind them is then the only part a save writes (`fitted`).
    /// Frozen system prompt; rebuilt only at compaction so provider prompt
    /// caches (and llama.cpp's KV cache) keep hitting.
    pub system_prompt: Option<String>,
    /// Per-speaker system prompts for multi-bot channels.
    pub bot_prompts: std::collections::BTreeMap<String, String>,
    /// Pictures a provider refused, still visible in history but not replayed.
    #[serde(skip_serializing_if = "std::collections::HashSet::is_empty")]
    pub rejected_pictures: std::collections::HashSet<String>,
    /// Per-model quiet notices survive restarting or switching away and back.
    #[serde(skip_serializing_if = "std::collections::HashSet::is_empty")]
    pub no_vision_notices: std::collections::HashSet<String>,
    /// Last measured batch. An aggregate count does not identify each picture.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture_usage: Option<(tessera_proto::ModelRef, [u8; 32], u64)>,
    /// A handoff's cap travels with its helpers if they run later or resume.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegated_recall: Option<DelegatedRecall>,
    /// Monotonic engine state snapshot, including the helper allowance.
    pub revision: u64,
    /// Memory entries saved since the system prompt was built, as notes the model
    /// reads after the entry with this seq (`u64::MAX`: at the end, until the
    /// next request).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub prompt_added: Vec<(u64, String)>,
    /// A digest of the last system prompt built, to tell when a rebuild
    /// (a setting or credential changed mid-chat) really changed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_digest: Option<u64>,
    /// Date/model last shown to the agent. Changes are appended to history,
    /// not patched into the frozen system prompt (which would lose its cache).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// Tool results with seq below this are shown to the model as stubs.
    pub pruned_until: u64,
    /// Ratio of provider-reported to estimated tokens, by model id: each
    /// model's tokenizer counts its own way. Use [`Self::calibration`].
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub calibrations: std::collections::BTreeMap<String, f64>,
    /// The one ratio a chat of an older version has, moved to its model above
    /// when the chat is loaded.
    #[serde(rename = "calibration", skip_serializing_if = "Option::is_none")]
    pub old_calibration: Option<f64>,
    /// Tokens each Claude Code account last held of this chat when the chat
    /// left it for another model (it goes on from there when it returns).
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub claude_left: std::collections::BTreeMap<String, u64>,
    /// Learned triggers for automatically capped models, with their checkpoint seqs.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checkpoint_headrooms: Vec<CheckpointHeadroom>,
    /// Approval keys granted for the rest of the session.
    pub allowed: Vec<String>,
    /// What the card showed when each of them was given.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub allowed_asked: std::collections::BTreeMap<String, String>,
    /// The chat's goal is the person's own (`/goal`), not one the agent wrote
    /// down for itself.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub persons_goal: bool,
    /// Approvals asked for calls that have not started yet.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub asks: Vec<HeldAsk>,
    /// What it waited for the person with when the server stopped, and since when.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub asked: Vec<ChatNeed>,
    /// A start of the server took it up and its turn has not begun yet: the
    /// next start goes on with it whatever the setting.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub goes_on: bool,
    /// The user stopped the turn. Kept before the Stop is answered: should the
    /// server end before the turn has, the next start doesn't go on with it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked_by: Option<AskedBy>,
    /// Crashes in a row without an answer of the model in between.
    #[serde(skip_serializing_if = "is_zero")]
    pub cut_offs: u64,
    /// Its commands in the background now.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<RunningCommand>,
    pub user_turns: u32,
    /// Exclusive history end at the last turn counted in `user_turns`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewable_seq: Option<u64>,
    /// Stopped and failed exchanges, including their user entries (inclusive).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_reviews: Vec<(u64, u64)>,
    /// `user_turns` when memory was last reviewed.
    #[serde(default)]
    pub reviewed_turns: u32,
    /// Entries below this seq were in a memory review already: the next
    /// one reads only what came after.
    #[serde(default)]
    pub reviewed_seq: u64,
    /// A title was set by the user or generated.
    pub titled: bool,
    /// Only by the file the chat began with: the first answer names it better.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub titled_by_file: bool,
    /// Tool results with seq below this and larger than `demote_bytes` are
    /// shown head+tail only (set when a compaction alone could not fit).
    pub demote_before: u64,
    pub demote_bytes: usize,
    /// Reasoning from entries below this seq is no longer replayed (the
    /// cheapest way to free context: no summary needed).
    #[serde(default)]
    pub thinking_before: u64,
    /// The task ledger as the model's view shows it beside the checkpoint:
    /// updated only when the history is edited anyway (compaction, trims),
    /// so ledger updates in between don't change the start of the prompt
    /// and cost a full prompt-cache miss each. The agent sees its updates
    /// in its own `task` calls meanwhile. `None` until first set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ledger_shown: Option<tessera_proto::TaskLedger>,
    /// Injection-scan findings already reported to the user.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub flagged: Vec<String>,
    /// Subagents: how they were started (definition, report format,
    /// isolation), so a continued subagent works the same way.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent: Option<crate::agents::SubagentSpec>,
    /// Last unstaged helper outputs in this chat, by absolute file name.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub helper_edits: std::collections::BTreeMap<String, String>,
    /// An explicit user request not yet satisfied by newly accepted helpers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper_request: Option<crate::agents::HelperRequest>,
    /// Helper/bot attempt boundaries and their authoritative terminal causes.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attempts: Vec<Attempt>,
    /// Remaining allowance/deadline of the current admitted helper run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper_budget: Option<crate::agents::HelperRunBudget>,
    /// A language server matched the working directory when the session was
    /// created, so it is offered the `lsp` tool (fixed for prompt caching).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub lsp: bool,
    /// The Claude Code conversation this chat continues (provider
    /// `claude-code`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_code: Option<crate::claude_code::Link>,
    /// In a channel, each bot on Claude Code continues its own conversation
    /// (its persona is part of it), by bot id.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub claude_code_bots: std::collections::BTreeMap<String, crate::claude_code::Link>,
    /// The session of one of Claude Code's own agents: the id Claude Code
    /// gave it, the only address `SendMessage` may use (see `claude_send`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_agent: Option<String>,
    /// Secure entry/redaction invalidates opaque CLI resume links, including
    /// one a turn still in flight would otherwise save when it ends.
    pub claude_history_epoch: u64,
    /// Settings reflected by the appended context changed while a turn ran.
    pub claude_context_epoch: u64,
    /// The user's Stop counts its latest turn was accepted under, kept so a
    /// turn continued after a restart is still from before the Stops that
    /// came after it (older sessions: none, so any Stop counts against it).
    #[serde(skip_serializing_if = "StopMarks::is_none")]
    pub turn_marks: StopMarks,
    /// First report of an idle gathering window. Any turn or Stop clears it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report_wake: Option<(u64, StopMarks)>,
    /// What the chat will go on by itself for (`job` `wake`), in words, and
    /// when, where that is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake: Option<(String, Option<u64>)>,
    /// A value-free secure entry may refresh the bridge between turns without
    /// throwing away a safe warm CLI conversation. Never persisted.
    #[serde(skip)]
    pub claude_secure_entry: bool,
    /// Claude Code's result id for each authoritative ledger step ("": a
    /// bridged step without a CLI id). Reconciled on plan replacement and kept
    /// across resume/compaction; not a separate CLI-owned plan.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub claude_tasks: Vec<String>,
    /// Runtime Claude tasks lost on restart, even while the parent is Idle.
    /// Value-free recovery marker, not another task roster.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub claude_dependencies: bool,
    /// Last completion state offered (or settled by an acknowledgement).
    /// The goal and open items count, not unrelated notes or evidence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_acknowledged: Option<String>,
    /// A check awaiting a reply (also keeps protocol text out of live streams).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_pending: Option<String>,
    /// Open work made actionable again by a confirmed dependency result or restart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_recheck: Option<String>,
    /// Small model mode, as decided when the system prompt was built and
    /// frozen with it (`None`: off). See `profiles.rs`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub small: Option<crate::profiles::Small>,
    /// Lean start (`[agent] lean_tools`), decided and frozen the same way
    /// (`None`: off, or small model mode applies instead).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lean_start: Option<crate::profiles::LeanStart>,
    /// MCP servers whose tools wait until first used, decided and frozen
    /// the same way (`mcp.rs`; `None`: all up front).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_later: Option<crate::mcp::Later>,
    /// Notes the user brought into this chat in a message of theirs (a
    /// `[[link]]`, "Ask about this"): readable here also for a bot with its
    /// own memory (`engine/notes.rs note_visible`). Only the user adds to it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub note_grants: Vec<String>,
    /// What a person picked for this chat itself. A bot's chat follows the
    /// bot's model and thinking level at each turn except where a person
    /// picked one here (`engine/bot_model.rs`). `None`: a chat from before
    /// this was recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picked: Option<Picked>,
    /// The model (on the bot's own account) this chat was on when that
    /// account reached its limit and the chat went on with the next one
    /// (`engine/accounts.rs`): it may go back there, and only there, once
    /// the limit resets.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_from: Option<tessera_proto::ModelRef>,
    /// The user's messages written to Claude Code that it had not taken up
    /// yet (history seqs), kept so a turn continued after a restart still
    /// gives them as the new message, not as old context.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unread_human: Vec<u64>,
    /// When the user's newest message reached the chat (ms): the completion
    /// check after a restart still knows it is newer than the plan.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub human_at: u64,
    /// The bot's model this chat could not move to, already explained in the
    /// chat (said once per model, not at every turn).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_model_skipped: Option<tessera_proto::ModelRef>,
}

/// See [`SessionInternal::picked`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Picked {
    /// A person chose this chat's model.
    pub model: bool,
    /// A person chose this chat's thinking level.
    pub thinking: bool,
    /// The chat follows its bot's model: it was made since chats do, or
    /// `follow_bot` or a person's model pick in the chat settled it. False
    /// (with `model` false): a chat from before, whose model may have been
    /// set by hand, so it follows only within its provider. Nothing else may
    /// set this: a record made for another reason (a thinking level picked
    /// in an old chat) leaves the chat old.
    pub follows: bool,
}

/// Who a token belongs to ([`Store::login`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Login {
    pub device: String,
    /// A machine login: it may only serve as that machine (`node_*`).
    pub machine: bool,
    /// A web browser's login: its key (an uncompressed P-256 point), which
    /// it must prove it holds each time ("Open Tessera in a web browser").
    pub browser_key: Option<Vec<u8>>,
    /// A narrow login bound to exactly one chat.
    pub voice_chat: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SaveOutcome {
    Saved,
    Stale,
    Missing,
}

/// A chat, and what its row says of `awake`.
pub(crate) type Stored = (SessionInfo, SessionInternal, Option<bool>);

pub(crate) type ResultRefs = Mutex<std::collections::HashSet<String>>;

pub struct Store {
    /// A startup sweep needs to keep refs that helpers publish after its snapshot.
    pub(crate) new_results: Mutex<std::sync::Weak<ResultRefs>>,
    search: search::Reader,
    conn: Arc<Mutex<Connection>>,
    /// Where the pictures of the histories below are read again.
    pictures: Option<Arc<pictures::Pictures>>,
    /// Private chats live only here, in memory: nothing about them ever
    /// reaches SQLite (so not its journal, full-text index or free pages).
    private: Mutex<std::collections::HashMap<String, PrivateSession>>,
    /// Private chats' notifications: in memory only (`notify.rs`).
    private_notes: Mutex<Connection>,
    /// Histories read lately, parsed (locked after `conn`, never before).
    histories: Mutex<Histories>,
    /// When each device was here last, and what of that is on the disk (`login`,
    /// locked after `conn`).
    seen: Mutex<std::collections::HashMap<String, Seen>>,
    /// Chats an older Tessera wrote last, until this start has settled them.
    pub(crate) unsettled: Unsettled,
    #[cfg(test)]
    pub(crate) request_reads: RequestReads,
}

/// Unix milliseconds.
#[derive(Default)]
struct Seen {
    last: u64,
    kept: u64,
}

/// Every request of a device says that it is here. The disk is told once in
/// this time (ms), and when the server stops.
const SEEN_KEPT: u64 = 60_000;

#[cfg(test)]
#[derive(Default)]
pub(crate) struct RequestReads {
    pub version_probes: std::sync::atomic::AtomicUsize,
    pub history_loads: std::sync::atomic::AtomicUsize,
    pub session_reads: std::sync::atomic::AtomicUsize,
    pub session_bytes: std::sync::atomic::AtomicUsize,
    pub answer_rows: std::sync::atomic::AtomicUsize,
    /// Messages read with a history, and those of them with big pictures.
    pub messages: std::sync::atomic::AtomicUsize,
    pub pictured: std::sync::atomic::AtomicUsize,
    /// How often the result of a call was looked for.
    pub results: std::sync::atomic::AtomicUsize,
}

/// How many queries stay compiled (`prepare_cached`; a few kilobytes each).
/// With less room than there are, one step of a chat throws out what the next
/// one needs.
const KEPT_QUERIES: usize = 64;

/// Counts a rewrite of an entry (`Store::history_revision`).
const COUNT_REWRITE: &str = "INSERT INTO session_history_revisions(session_id, revision) VALUES (?1, 1) ON CONFLICT(session_id) DO UPDATE SET revision = revision + 1";

/// What the parsed histories kept in memory may add up to (their stored
/// size without big pictures). Every agent step reads its chat's whole history; parsing it again
/// each time cost more the longer the chat ran, under the database lock
/// (about 2–3 ms a step per MB of history on a slow server). 24 MB on a
/// big machine, less on a small one, none under 1 GB (see `budget.rs`).
pub fn history_cache_budget() -> usize {
    #[cfg(test)]
    if let Some(room) = tests::ROOM.get() {
        return room;
    }
    crate::budget::get().history_cache
}

/// The same with those a model is being asked with step after step. Thrown out
/// for one another, every step of every chat at work reads all of its own again:
/// twelve long chats took ten times the work of short ones.
pub(crate) fn context_cache_budget() -> usize {
    #[cfg(test)]
    if let Some(room) = tests::WORK_ROOM.get().or(tests::ROOM.get()) {
        return room;
    }
    crate::budget::get().context_cache
}

/// How long after its last request a chat still counts as at work. (A request
/// that waits for its answer points at the history: that is at work, however long.)
const AT_WORK: std::time::Duration = std::time::Duration::from_secs(60);

/// A history nobody read for so long isn't kept.
const KEPT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// The clock for both, which a test can put on.
fn clock() -> std::time::Instant {
    let now = std::time::Instant::now();
    #[cfg(test)]
    let now = now + tests::LATER.get();
    now
}

/// What [`Histories::pictured`] may add up to.
const PICTURED: usize = 256 << 10;

/// The parsed histories of the sessions used last, kept in step with every
/// change made through this store (appends, rewinds, rewrites, deletes).
#[derive(Default)]
struct Histories {
    map: std::collections::HashMap<String, CachedHistory>,
    /// Their weight together.
    bytes: usize,
    /// Use counter, for dropping the least recently used.
    tick: u64,
    /// `PRAGMA data_version` when last checked. It changes when another
    /// connection (another process on this database) commits anything;
    /// then nothing kept here can be trusted.
    version: Option<i64>,
    /// Of chats whose history isn't kept: messages with big pictures, by their
    /// number, and what they weigh. The pictures stay in the database, but to
    /// read the few words beside one is to read the picture, and a computer
    /// with little memory reads a chat for every step.
    pictured: std::collections::HashMap<String, std::collections::BTreeMap<u64, (Entry, usize)>>,
}

struct CachedHistory {
    entries: std::sync::Arc<Vec<Entry>>,
    /// Without the big pictures, which stay in the database.
    bytes: usize,
    used: u64,
    at: std::time::Instant,
    /// A checkpoint and its tail, never usable as a complete display/recall history.
    context_only: bool,
    /// When it was last read to ask a model.
    asked: Option<std::time::Instant>,
}

impl CachedHistory {
    /// Somebody reads it right now, as a request does until its answer comes.
    fn held(&self) -> bool {
        std::sync::Arc::strong_count(&self.entries) > 1
    }

    fn at_work(&self) -> bool {
        self.asked
            .is_some_and(|at| clock() - at < AT_WORK || self.held())
    }

    /// How much it may weigh.
    fn most(&self) -> usize {
        if self.asked.is_some() {
            context_cache_budget()
        } else {
            history_cache_budget()
        }
    }
}

impl Histories {
    /// Drop everything if another connection wrote to the database since
    /// the last look.
    fn check(&mut self, version: i64) {
        // (Before the first look nobody knows who wrote.)
        if self.version.replace(version) != Some(version) {
            self.map.clear();
            self.bytes = 0;
            self.pictured.clear();
        }
    }

    fn get(&mut self, id: &str) -> Option<std::sync::Arc<Vec<Entry>>> {
        if self.map.get(id).is_some_and(|c| c.context_only) {
            return None;
        }
        self.read(id).map(|c| c.entries.clone())
    }

    /// What a model is asked with.
    fn get_context(&mut self, id: &str) -> Option<std::sync::Arc<Vec<Entry>>> {
        self.read(id).map(|c| {
            c.asked = Some(c.at);
            c.entries.clone()
        })
    }

    fn read(&mut self, id: &str) -> Option<&mut CachedHistory> {
        self.tick += 1;
        let c = self.map.get_mut(id)?;
        c.used = self.tick;
        c.at = clock();
        Some(c)
    }

    fn insert(&mut self, id: &str, entries: std::sync::Arc<Vec<Entry>>, bytes: usize) {
        self.keep(id, entries, bytes, None);
    }

    /// `context`: it was read to ask a model, and whether it is only the end
    /// of the history.
    fn keep(
        &mut self,
        id: &str,
        entries: std::sync::Arc<Vec<Entry>>,
        bytes: usize,
        context: Option<bool>,
    ) {
        let at = clock();
        let kept = CachedHistory {
            entries,
            bytes,
            used: self.tick + 1,
            at,
            context_only: context == Some(true),
            asked: context.map(|_| at),
        };
        if bytes > kept.most() {
            return;
        }
        self.forget(id);
        self.tick += 1;
        self.bytes += bytes;
        self.map.insert(id.to_string(), kept);
        self.trim(id);
    }

    /// An entry was just stored: add it to a kept history (one that doesn't
    /// end right before it can't be trusted, so it goes).
    fn appended(
        &mut self,
        id: &str,
        entry: &Entry,
        bytes: usize,
        pictures: Option<&Arc<pictures::Pictures>>,
    ) {
        let Some(c) = self.map.get_mut(id) else {
            if pictures::any(&entry.body)
                && let Some(p) = pictures
            {
                let mut entry = entry.clone();
                p.leave(&id.into(), &mut entry);
                self.keep_pictured(id, entry);
            }
            return;
        };
        if c.entries.last().map_or(0, |e| e.seq) + 1 != entry.seq {
            self.forget(id);
            return;
        }
        // No model is sent any more what stands before a checkpoint.
        if matches!(entry.body, EntryBody::Compaction { .. }) {
            self.let_go(id);
            return;
        }
        let mut entry = entry.clone();
        let left = pictures.map_or(0, |p| p.leave(&id.into(), &mut entry));
        let bytes = bytes - left.min(bytes);
        std::sync::Arc::make_mut(&mut c.entries).push(entry);
        c.bytes += bytes;
        self.bytes += bytes;
        if c.bytes > c.most() {
            self.let_go(id);
        } else {
            self.trim(id);
        }
    }

    /// A message with big pictures, which it left in the database. What is too
    /// much then goes one by one, the oldest first, other chats' before its
    /// own: no more than that is read again.
    fn keep_pictured(&mut self, id: &str, entry: Entry) {
        let words = pictures::words(&entry);
        if words > PICTURED {
            return;
        }
        let kept = self.pictured.values().flat_map(|of| of.values());
        let mut all = kept.map(|(_, words)| words).sum::<usize>() + words;
        let of = self.pictured.entry(id.to_string()).or_default();
        of.insert(entry.seq, (entry, words));
        while all > PICTURED {
            let left = self.pictured.iter_mut().filter(|(_, of)| !of.is_empty());
            let Some((_, of)) = left.min_by_key(|(chat, _)| chat.as_str() == id) else {
                break;
            };
            all -= of.pop_first().map_or(0, |(_, (_, words))| words);
        }
        self.pictured.retain(|_, of| !of.is_empty());
    }

    /// What is kept of an entry changed; of its text nothing did.
    fn amended(&mut self, id: &str, entry: &Entry) {
        let Some(c) = self.map.get_mut(id) else {
            if let Some(of) = self.pictured.get_mut(id) {
                of.remove(&entry.seq);
            }
            return;
        };
        // (A picture in it was left on the disk: read anew, that stays so.)
        let plain = matches!(&entry.body, EntryBody::ToolResult { content, .. }
            if content.iter().all(|p| matches!(p, ContentPart::Text { .. })));
        let at = c.entries.binary_search_by_key(&entry.seq, |e| e.seq);
        let Some(at) = at.ok().filter(|_| plain) else {
            self.forget(id);
            return;
        };
        let was = &mut std::sync::Arc::make_mut(&mut c.entries)[at];
        let (more, less) = (crate::util::json_len(entry), crate::util::json_len(was));
        *was = entry.clone();
        c.bytes = (c.bytes + more).saturating_sub(less);
        self.bytes = (self.bytes + more).saturating_sub(less);
    }

    fn forget(&mut self, id: &str) {
        self.pictured.remove(id);
        if let Some(c) = self.map.remove(id) {
            self.bytes -= c.bytes;
        }
    }

    /// Its history goes, because there is no room for it or a checkpoint stands
    /// for it now. What is said beside pictures stays.
    fn let_go(&mut self, id: &str) {
        let entries = self.map.get(id).map(|c| c.entries.clone());
        self.forget(id);
        for entry in entries.iter().flat_map(|all| all.iter()) {
            if pictures::any(&entry.body) {
                self.keep_pictured(id, entry.clone());
            }
        }
    }

    /// Within budget again, dropping the least recently used (never `keep`),
    /// and those of the chats at work last.
    fn trim(&mut self, keep: &str) {
        while self.bytes > history_cache_budget() {
            let much = self.bytes > context_cache_budget();
            let others = self.map.iter().filter(|(k, _)| k.as_str() != keep);
            let Some((_, oldest)) = others
                .map(|(k, c)| ((c.at_work(), c.used), k))
                .filter(|((at_work, _), _)| much || !at_work)
                .min_by_key(|(order, _)| *order)
                .map(|(order, k)| (order, k.clone()))
            else {
                return;
            };
            self.let_go(&oldest);
        }
    }

    /// Now and then: what nobody read for a while goes, and what there is no
    /// room for once its chat is no longer at work.
    fn tidy(&mut self) -> Vec<std::sync::Arc<Vec<Entry>>> {
        let old = |c: &CachedHistory| clock() - c.at >= KEPT && !c.held();
        let mut gone: Vec<_> = self.map.iter().map(|(k, c)| (c.used, k, c)).collect();
        gone.sort_unstable_by_key(|(used, ..)| *used);
        let mut left = self.bytes;
        gone.retain(|(_, _, c)| {
            let goes = old(c) || (left > history_cache_budget() && !c.at_work());
            left -= if goes { c.bytes } else { 0 };
            goes
        });
        let gone: Vec<_> = gone
            .into_iter()
            .map(|(_, k, c)| (k.clone(), old(c), c.entries.clone()))
            .collect();
        for (id, old, _) in &gone {
            if *old {
                self.forget(id);
            } else {
                self.let_go(id);
            }
        }
        gone.into_iter().map(|(.., entries)| entries).collect()
    }
}

/// Just the text of a stored note or note version.
#[derive(Deserialize)]
struct NoteText {
    #[serde(default)]
    content: String,
}

#[derive(Default)]
struct PrivateSession {
    info: Option<(SessionInfo, SessionInternal)>,
    /// The device that made it (`None`: this server itself, e.g. a test or
    /// `tessera run`): only that device sees it (`engine/private.rs`).
    owner: Option<String>,
    history_revision: u64,
    entries: Vec<Entry>,
    tool_runs: std::collections::HashSet<String>,
    artifacts: std::collections::HashMap<String, (String, Vec<u8>)>,
    /// The artifacts' ids, oldest first (`trim_artifacts`).
    artifact_order: Vec<String>,
}

impl PrivateSession {
    /// Overwrite what we can before the memory is freed.
    fn wipe(&mut self) {
        use zeroize::Zeroize;
        fn text(parts: &mut [ContentPart]) {
            for p in parts {
                match p {
                    ContentPart::Text { text } => text.zeroize(),
                    ContentPart::Image { data, .. } => data.wipe(),
                }
            }
        }
        for e in &mut self.entries {
            match &mut e.body {
                EntryBody::User { content, .. } | EntryBody::ToolResult { content, .. } => {
                    text(content)
                }
                EntryBody::Assistant { content, .. } => {
                    for p in content {
                        match p {
                            tessera_proto::AssistantPart::Text { text } => text.zeroize(),
                            tessera_proto::AssistantPart::Thinking { text, .. } => text.zeroize(),
                            tessera_proto::AssistantPart::ToolCall { arguments, .. } => {
                                *arguments = serde_json::Value::Null
                            }
                        }
                    }
                }
                EntryBody::Compaction { summary, .. } => summary.zeroize(),
                EntryBody::Notice { text, .. } => text.zeroize(),
            }
        }
        if let Some((info, internal)) = &mut self.info {
            info.title.zeroize();
            info.preview.zeroize();
            if let Some(p) = &mut internal.system_prompt {
                p.zeroize();
            }
        }
        for (label, content) in self.artifacts.values_mut() {
            label.zeroize();
            content.zeroize();
        }
        self.entries.clear();
        self.artifacts.clear();
        self.artifact_order.clear();
    }
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        store_call!(Self::open(path));
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        // Owner-only, like the rest of Tessera's data (SQLite gives its
        // journal files the database's mode).
        #[cfg(unix)]
        for suffix in ["", "-wal", "-shm"] {
            use std::os::unix::fs::PermissionsExt;
            let mut p = path.as_os_str().to_owned();
            p.push(suffix);
            let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
        }
        Self::init(conn)
    }

    #[cfg(test)]
    pub(crate) fn on_busy_for_test(&self, f: fn(i32) -> bool) {
        self.conn.lock().busy_handler(Some(f)).unwrap();
    }

    /// As if nobody had read a history for so long.
    #[cfg(test)]
    pub(crate) fn later(by: std::time::Duration) {
        tests::LATER.set(tests::LATER.get() + by);
    }

    /// How many queries SQLite compiles from now on, counted. (One that
    /// writes may count more than once.)
    #[cfg(test)]
    pub(crate) fn count_compiled(&self) -> Arc<std::sync::atomic::AtomicUsize> {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = seen.clone();
        // (SQLite asks for leave while it compiles, never while it runs.)
        let look = move |asked: AuthContext<'_>| {
            if matches!(
                asked.action,
                AuthAction::Select | AuthAction::Insert { .. } | AuthAction::Update { .. }
            ) {
                count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            Authorization::Allow
        };
        let conn = self.conn.lock();
        conn.authorizer(Some(look))
            .expect("a connection of its own");
        drop(conn);
        seen
    }

    pub fn in_memory() -> Result<Self> {
        store_call!(Self::in_memory());
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.busy_timeout(BUSY)?;
        conn.set_prepared_statement_cache_capacity(KEPT_QUERIES);
        conn.execute_batch(SCHEMA)?;
        // The write-ahead log shrinks back after a burst instead of keeping
        // its peak size (16 MB; 4 MB on a small machine).
        conn.pragma_update(
            None,
            "journal_size_limit",
            crate::budget::get().wal_limit as i64,
        )?;
        conn.execute_batch(notify::SCHEMA)?;
        conn.execute_batch(job_runs::SCHEMA)?;
        conn.execute_batch(usage::SCHEMA)?;
        conn.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1')",
            [],
        )?;
        // Snapshots gained a time (to place subagents' edits on the parent's
        // timeline) and what the agent left in the file (to rewind safely).
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(file_snapshots)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<_, _>>()?;
        for (col, ty) in [("ts", "INTEGER"), ("after_hash", "TEXT")] {
            if !cols.iter().any(|c| c == col) {
                conn.execute(
                    &format!("ALTER TABLE file_snapshots ADD COLUMN {col} {ty}"),
                    [],
                )?;
            }
        }
        let state_cols: Vec<String> = conn
            .prepare("PRAGMA table_info(session_state)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<_, _>>()?;
        if !state_cols.iter().any(|c| c == "revision") {
            conn.execute(
                "ALTER TABLE session_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        let usage_cols: Vec<String> = conn
            .prepare("PRAGMA table_info(usage)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<_, _>>()?;
        if !usage_cols.iter().any(|c| c == "api_cost") {
            conn.execute("ALTER TABLE usage ADD COLUMN api_cost REAL", [])?;
        }
        if !usage_cols.iter().any(|c| c == "fast") {
            conn.execute(
                "ALTER TABLE usage ADD COLUMN fast INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        // Machine logins: a device paired as a machine (`kind`), or the
        // machine side of an ordinary device (`machine_token_hash`). Devices
        // from before are ordinary devices.
        let device_cols: Vec<String> = conn
            .prepare("PRAGMA table_info(devices)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<_, _>>()?;
        if !device_cols.iter().any(|c| c == "kind") {
            conn.execute(
                "ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'device'",
                [],
            )?;
        }
        if !device_cols.iter().any(|c| c == "machine_token_hash") {
            conn.execute("ALTER TABLE devices ADD COLUMN machine_token_hash TEXT", [])?;
        }
        // What each device said it is and which computer it runs on
        // (`device_hello`, `node_hello`), and whether the user named it.
        for (col, ty) in [
            ("client", "TEXT"),
            ("computer", "TEXT"),
            ("host", "TEXT"),
            ("model", "TEXT"),
            ("named", "INTEGER NOT NULL DEFAULT 0"),
            // What app it runs (Settings → Updates).
            ("app_version", "TEXT"),
            ("platform", "TEXT"),
        ] {
            if !device_cols.iter().any(|c| c == col) {
                conn.execute(&format!("ALTER TABLE devices ADD COLUMN {col} {ty}"), [])?;
            }
        }
        // Web browsers (`kind = 'browser'`) keep their own key's public half.
        if !device_cols.iter().any(|c| c == "device_key") {
            conn.execute("ALTER TABLE devices ADD COLUMN device_key BLOB", [])?;
        }
        if !device_cols.iter().any(|c| c == "voice_chat") {
            conn.execute("ALTER TABLE devices ADD COLUMN voice_chat TEXT", [])?;
        }
        // Which device asked for a code (NULL: this server itself): the code
        // goes in the same moment as the device, however that is removed.
        for table in ["pairing_codes", "voice_pairing_codes"] {
            let known: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = 'device')",
                [table],
                |r| r.get(0),
            )?;
            if !known {
                conn.execute(
                    &format!("ALTER TABLE {table} ADD COLUMN device TEXT REFERENCES devices(id) ON DELETE CASCADE"),
                    [],
                )?;
            }
        }
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS devices_machine_token ON devices(machine_token_hash)",
            [],
        )?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS file_snapshots_session ON file_snapshots(session_id, seq)",
            [],
        )?;
        // A chat's subagents (asked each time a chat is opened) are found by
        // a column of their own, set once when the subagent is made: indexes
        // on `info` and `updated_at` were rewritten with the row several
        // times an agent step (measured with 2,000 chats: 0.33 ms per write
        // without them, 1.0 ms with both). The chat list sorts without one.
        let session_cols: Vec<String> = conn
            .prepare("PRAGMA table_info(sessions)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<_, _>>()?;
        if !session_cols.iter().any(|c| c == "parent_id") {
            conn.execute("ALTER TABLE sessions ADD COLUMN parent_id TEXT", [])?;
        }
        // Once a trigger is there it has seen to every chat, whoever wrote it:
        // no start has to go over all of them again.
        let kept_by = |trigger: &str| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = ?1)",
                [trigger],
                |r| r.get::<_, bool>(0),
            )
        };
        // Filled in for chats made before, and for those an older Tessera makes.
        if !kept_by("sessions_parent_insert")? {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(
                "UPDATE sessions SET parent_id = json_extract(info, '$.parent_id')
                  WHERE parent_id IS NULL AND json_extract(info, '$.parent_id') IS NOT NULL;
                 CREATE TRIGGER IF NOT EXISTS sessions_parent_insert AFTER INSERT ON sessions
                  WHEN NEW.parent_id IS NULL AND json_extract(NEW.info, '$.parent_id') IS NOT NULL BEGIN
                   UPDATE sessions SET parent_id = json_extract(NEW.info, '$.parent_id') WHERE id = NEW.id;
                 END;",
            )?;
            tx.commit()?;
        }
        conn.execute_batch(
            "DROP INDEX IF EXISTS sessions_list;
             DROP INDEX IF EXISTS sessions_parent;
             CREATE INDEX IF NOT EXISTS sessions_parent_id ON sessions(parent_id);",
        )?;
        // A maintained metadata projection. Old writers may update `info`:
        // triggers keep summaries atomic on every path, not just chat saves.
        for col in ["summary", "list_kind"] {
            if !session_cols.iter().any(|c| c == col) {
                conn.execute(&format!("ALTER TABLE sessions ADD COLUMN {col} TEXT"), [])?;
            }
        }
        // Pinned (else 0 or NULL) in a column of its own: an index that asks
        // the summary for it was written anew with every save. (All of this or
        // nothing: the column alone says that nothing is pinned, and without the
        // triggers it goes on saying what was pinned before an older Tessera ran.
        // It asks for nothing first: SQLite lets only a transaction wait for
        // somebody else's that has read nothing yet.)
        let listed = kept_by("sessions_listed_insert")?;
        let tx = conn.unchecked_transaction()?;
        if !session_cols.iter().any(|c| c == "pinned") {
            tx.execute_batch(
                "ALTER TABLE sessions ADD COLUMN pinned INTEGER;
                 UPDATE sessions SET pinned = 1 WHERE json_extract(info, '$.pinned') = 1;",
            )?;
        }
        if !listed {
            tx.execute(
                "UPDATE sessions SET summary=json_remove(info,'$.task'),
                 list_kind=coalesce(json_extract(info,'$.kind'),'chat') WHERE summary IS NULL",
                [],
            )?;
        }
        // (0.3.0 makes its two indexes and triggers again when it is run on
        // this database, and they do no harm next to these.)
        tx.execute_batch(
            "DROP TRIGGER IF EXISTS sessions_summary_insert;
             DROP TRIGGER IF EXISTS sessions_summary_update;
             DROP INDEX IF EXISTS sessions_pinned;
             DROP INDEX IF EXISTS sessions_chat_summaries;
             CREATE TRIGGER IF NOT EXISTS sessions_listed_insert AFTER INSERT ON sessions
              WHEN NEW.summary IS NULL BEGIN
               UPDATE sessions SET summary=json_remove(NEW.info,'$.task'),
                 list_kind=coalesce(json_extract(NEW.info,'$.kind'),'chat'),
                 pinned=json_extract(NEW.info,'$.pinned') WHERE id=NEW.id;
             END;
             CREATE TRIGGER IF NOT EXISTS sessions_listed_update AFTER UPDATE OF info ON sessions
              WHEN NEW.summary IS OLD.summary BEGIN
               UPDATE sessions SET summary=json_remove(NEW.info,'$.task'),
                 list_kind=coalesce(json_extract(NEW.info,'$.kind'),'chat'),
                 pinned=json_extract(NEW.info,'$.pinned') WHERE id=NEW.id;
             END;
             CREATE INDEX IF NOT EXISTS sessions_list_page ON sessions(archived,updated_at DESC,id DESC)
               WHERE list_kind IN ('chat','channel');
             CREATE INDEX IF NOT EXISTS sessions_job_chats_by_date ON sessions(updated_at DESC,id DESC) WHERE list_kind='job';
             CREATE INDEX IF NOT EXISTS sessions_pinned_now ON sessions(archived)
               WHERE pinned=1 AND list_kind != 'subagent';",
        )?;
        if !session_cols.iter().any(|c| c == "awake") {
            tx.execute("ALTER TABLE sessions ADD COLUMN awake INTEGER", [])?;
        }
        tx.execute_batch(unsettled::SCHEMA)?;
        tx.commit()?;
        if conn
            .query_row("SELECT 1 FROM meta WHERE key = 'fts_batched'", [], |_| {
                Ok(())
            })
            .optional()?
            .is_none()
        {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(FTS_BATCHED)?;
            tx.commit()?;
        }
        // Per-session state moved out of `sessions` (once).
        if conn
            .query_row("SELECT 1 FROM meta WHERE key = 'state_split'", [], |_| {
                Ok(())
            })
            .optional()?
            .is_none()
        {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(
                "INSERT OR IGNORE INTO session_state(id, internal) SELECT id, internal FROM sessions;
                 UPDATE sessions SET internal = '';
                 INSERT INTO meta(key, value) VALUES ('state_split', '1');",
            )?;
            tx.commit()?;
        }
        if conn
            .query_row(
                "SELECT 1 FROM meta WHERE key = 'usage_backfilled'",
                [],
                |_| Ok(()),
            )
            .optional()?
            .is_none()
        {
            let tx = conn.unchecked_transaction()?;
            tx.execute(USAGE_BACKFILL, [])?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('usage_backfilled', '1')",
                [],
            )?;
            tx.commit()?;
        }
        Self::clamp_fts_mark(&conn)?;
        let pictures = pictures::Pictures::of(&conn);
        let conn = Arc::new(Mutex::new(conn));
        let search = search::Reader::open(&conn)?;
        Ok(Self {
            new_results: Default::default(),
            search,
            conn,
            pictures,
            private: Mutex::new(Default::default()),
            private_notes: Mutex::new(notify::private_notes()?),
            histories: Mutex::new(Default::default()),
            seen: Mutex::new(Default::default()),
            unsettled: Default::default(),
            #[cfg(test)]
            request_reads: Default::default(),
        })
    }

    /// After the newest entries were deleted: clamp the on-disk mark in the
    /// deletion transaction, and also repair any stale mark left by an older
    /// server on open. Their ids are not used again ("ids_used"): the index
    /// keeps their words marked as gone, and a second message with such an id
    /// would bring them back when a password is taken out of it.
    fn clamp_fts_mark(conn: &Connection) -> Result<()> {
        let upto = search::indexed_through(conn)?;
        let max: i64 =
            conn.query_row("SELECT coalesce(MAX(id), 0) FROM entries", [], |r| r.get(0))?;
        if max < upto {
            conn.execute(
                "INSERT INTO meta(key, value) VALUES ('ids_used', ?1) ON CONFLICT(key) DO UPDATE
                 SET value = ?1 WHERE CAST(value AS INTEGER) < CAST(?1 AS INTEGER)",
                [upto.to_string()],
            )?;
            search::indexed_now(conn, max)?;
        }
        Ok(())
    }

    pub fn is_private(&self, session_id: &str) -> bool {
        self.private.lock().contains_key(session_id)
    }

    /// A private chat's device (`Some(None)`: this server itself); `None`
    /// when `session_id` isn't a private chat.
    pub fn private_owner(&self, session_id: &str) -> Option<Option<String>> {
        self.private.lock().get(session_id).map(|p| p.owner.clone())
    }

    /// Name the device a private chat is for; nothing if it isn't one.
    pub fn set_private_owner(&self, session_id: &str, owner: Option<&str>) {
        if let Some(p) = self.private.lock().get_mut(session_id) {
            p.owner = owner.map(str::to_string);
        }
    }

    /// The private chats a device made.
    pub fn private_of(&self, device: &str) -> Vec<String> {
        self.private
            .lock()
            .iter()
            .filter(|(_, p)| p.info.is_some() && p.owner.as_deref() == Some(device))
            .map(|(id, _)| id.clone())
            .collect()
    }

    // ---- sessions -------------------------------------------------------

    pub fn put_session(&self, info: &SessionInfo, internal: &SessionInternal) -> Result<()> {
        store_call!(self.put_session(info, internal));
        let mut info = info.clone();
        info.revision = internal.revision;
        forget_live(&mut info);
        {
            let mut private = self.private.lock();
            if info.private || private.contains_key(&info.id) {
                private.entry(info.id.clone()).or_default().info =
                    Some((info.clone(), internal.clone()));
                return Ok(());
            }
        }
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        let awake = crate::engine::awake(&info, internal);
        // (What stood there: the trigger for older versions takes it away.)
        let known: Option<bool> = tx.query_row(
            "INSERT INTO sessions(id, info, internal, updated_at, archived, parent_id, awake) VALUES (?1, ?2, '', ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET info = ?2, updated_at = ?3, archived = ?4 RETURNING awake",
            params![
                info.id,
                serde_json::to_string(&info)?,
                info.updated_at as i64,
                info.archived as i64,
                info.parent_id,
                awake
            ],
            |r| r.get(0),
        )?;
        // One that isn't settled yet stays so, whatever is written before that.
        if known.is_some() {
            tx.execute(
                "UPDATE sessions SET awake = ?2 WHERE id = ?1 AND awake IS NOT ?2",
                params![info.id, awake],
            )?;
        }
        tx.execute(
            "INSERT INTO session_state(id, internal, revision) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET internal = ?2, revision = ?3",
            params![
                info.id,
                fitted(serde_json::to_string(internal)?, 0),
                internal.revision
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// [`put_session`](Self::put_session) when only the public info changed
    /// (the session must have been stored before). The next start looks at it: what
    /// else it has to do for the chat isn't known here.
    pub fn put_session_info(&self, info: &SessionInfo) -> Result<()> {
        store_call!(self.put_session_info(info));
        let mut info = info.clone();
        forget_live(&mut info);
        {
            let mut private = self.private.lock();
            if let Some(p) = private.get_mut(&info.id) {
                if let Some((i, _)) = &mut p.info {
                    *i = info.clone();
                }
                return Ok(());
            }
        }
        self.conn.lock().execute(
            "UPDATE sessions SET info = ?2, updated_at = ?3, archived = ?4 WHERE id = ?1",
            params![
                info.id,
                serde_json::to_string(&info)?,
                info.updated_at as i64,
                info.archived as i64
            ],
        )?;
        Ok(())
    }

    /// Version the whole snapshot; a stale writer changes nothing.
    pub(crate) fn update_session(
        &self,
        info: &SessionInfo,
        internal: &SessionInternal,
        revision: u64,
    ) -> Result<SaveOutcome> {
        store_call!(self.update_session(info, internal, revision));
        let mut info = info.clone();
        info.revision = revision;
        forget_live(&mut info);
        {
            let mut private = self.private.lock();
            if let Some(p) = private.get_mut(&info.id) {
                let Some((i, state)) = &mut p.info else {
                    return Ok(SaveOutcome::Missing);
                };
                if state.revision >= revision {
                    return Ok(SaveOutcome::Stale);
                }
                *i = info.clone();
                *state = internal.clone();
                state.revision = revision;
                return Ok(SaveOutcome::Saved);
            }
            if info.private {
                return Ok(SaveOutcome::Missing);
            }
        }
        let saved = Saved::of(info, internal, revision)?;
        let mut conn = self.conn.lock();
        // Wait for the writer before reading the revision. SQLite cannot safely
        // retry upgrading a read snapshot to a write transaction in WAL mode.
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let outcome = Self::write_session(&tx, saved)?;
        tx.commit()?;
        Ok(outcome)
    }

    fn write_session(tx: &rusqlite::Transaction<'_>, new: Saved) -> Result<SaveOutcome> {
        let old = tx
            .prepare_cached(
                "SELECT t.revision, octet_length(t.internal), octet_length(s.info), octet_length(s.summary),
                        s.updated_at, s.archived, coalesce(s.pinned, 0), s.list_kind, s.awake
                 FROM session_state t JOIN sessions s ON s.id = t.id WHERE t.id = ?1",
            )?
            .query_row([&new.id], |r| {
                let sizes = (r.get(1)?, r.get(2)?, r.get(3)?);
                let place = (r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?);
                Ok((r.get::<_, u64>(0)?, sizes, place))
            })
            .optional()?;
        let Some((revision, (state_size, info_size, summary_size), place)) = old else {
            return Ok(SaveOutcome::Missing);
        };
        if revision >= new.revision {
            return Ok(SaveOutcome::Stale);
        }
        tx.prepare_cached("UPDATE session_state SET internal = ?2, revision = ?3 WHERE id = ?1")?
            .execute(params![new.id, fitted(new.state, state_size), new.revision])?;
        // (One row: both keep their length, or neither need.)
        let (info, summary) = match new.info.len() + new.summary.len() {
            0..FITTED => (new.info, new.summary),
            _ => (fit(new.info, info_size), fit(new.summary, summary_size)),
        };
        // Its place in the lists changes when the person writes and when a turn
        // ends, not at the steps in between: their indexes are left alone then.
        if place == new.place {
            tx.prepare_cached("UPDATE sessions SET info = ?2, summary = ?3 WHERE id = ?1")?
                .execute(params![new.id, info, summary])?;
        } else {
            let (updated_at, archived, pinned, kind, awake) = new.place;
            tx.prepare_cached(
                "UPDATE sessions SET info = ?2, summary = ?3, updated_at = ?4, archived = ?5,
                 pinned = ?6, list_kind = ?7, awake = ?8 WHERE id = ?1",
            )?
            .execute(params![
                new.id, info, summary, updated_at, archived, pinned, kind, awake
            ])?;
        }
        Ok(SaveOutcome::Saved)
    }

    pub fn get_session(&self, id: &str) -> Result<Option<(SessionInfo, SessionInternal)>> {
        Ok(self.settled(id)?.map(|(info, state, _)| (info, state)))
    }

    fn settled(&self, id: &str) -> Result<Option<Stored>> {
        store_call!(self.settled(id));
        self.unsettled.first(id)?;
        self.stored(id)
    }

    /// The chat as it stands there, settled or not, and whether a start has
    /// something to do for it, as far as that is known.
    pub(crate) fn stored(&self, id: &str) -> Result<Option<Stored>> {
        store_call!(self.stored(id));
        if let Some(p) = self.private.lock().get(id) {
            return Ok(p
                .info
                .clone()
                .map(|(info, state)| (info, state, Some(false))));
        }
        let conn = self.conn.lock();
        let row = conn
            .prepare_cached(
                "SELECT s.info, coalesce(t.internal, ''), coalesce(t.revision, 0), s.awake FROM sessions s
                 LEFT JOIN session_state t ON t.id = s.id WHERE s.id = ?1",
            )?
            .query_row([id], |r| Ok(((r.get(0)?, r.get(1)?, r.get(2)?), r.get(3)?)))
            .optional()?;
        drop(conn);
        let row: Option<((String, String, u64), Option<bool>)> = row;
        #[cfg(test)]
        {
            use std::sync::atomic::Ordering::Relaxed;
            self.request_reads.session_reads.fetch_add(1, Relaxed);
            if let Some(((info, state, _), _)) = &row {
                self.request_reads
                    .session_bytes
                    .fetch_add(info.len() + state.len(), Relaxed);
            }
        }
        row.map(|(row, awake)| read_chat(row).map(|(info, state)| (info, state, awake)))
            .transpose()
    }

    /// Latest title only (and whose chat it is, a bot's ID), for attributing a
    /// message from another chat. Do not join or deserialize the source chat's
    /// internal state.
    pub(crate) fn session_title(&self, id: &str) -> Result<Option<(String, Option<String>)>> {
        store_call!(self.session_title(id));
        if let Some(p) = self.private.lock().get(id) {
            let info = p.info.as_ref();
            return Ok(info.map(|(info, _)| (info.title.clone(), info.bot_id.clone())));
        }
        let conn = self.conn.lock();
        let title: Option<(Option<String>, Option<String>)> = conn
            .prepare_cached(
                "SELECT json_extract(info, '$.title'), json_extract(info, '$.bot_id') FROM sessions WHERE id = ?1",
            )?
            .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let title = title.and_then(|(title, bot)| Some((title?, bot)));
        #[cfg(test)]
        if let Some((title, _)) = &title {
            self.request_reads
                .session_bytes
                .fetch_add(title.len(), std::sync::atomic::Ordering::Relaxed);
        }
        Ok(title)
    }

    /// The sessions whose `parent_id` is `parent` (subagents, forks).
    pub fn children_of(&self, parent: &str) -> Result<Vec<SessionInfo>> {
        store_call!(self.children_of(parent));
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached("SELECT info FROM sessions WHERE parent_id = ?1")?;
        let rows = stmt.query_map([parent], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        Ok(out)
    }

    /// Bounded keyset sidebar metadata. Pinned/open extras do not move the
    /// cursor. Only selected summaries are parsed, never historical job rows.
    pub fn list_session_page(
        &self,
        archived: bool,
        limit: u32,
        before: Option<&SessionListCursor>,
        include_ids: &[String],
    ) -> Result<SessionListPage> {
        store_call!(self.list_session_page(archived, limit, before, include_ids));
        let conn = self.conn.lock();
        let limit = limit.clamp(1, 200) as usize;
        let read = |r: &rusqlite::Row<'_>| -> rusqlite::Result<(String, bool, u64)> {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        };
        let mut q = conn.prepare_cached(
            "SELECT s.summary,s.archived,coalesce(ss.revision,0) FROM sessions s
             LEFT JOIN session_state ss ON ss.id=s.id
             WHERE s.archived=?1 AND s.list_kind IN ('chat','channel')
               AND (?2 IS NULL OR (s.updated_at,s.id) < (?2,?3))
             ORDER BY s.updated_at DESC,s.id DESC LIMIT ?4",
        )?;
        let mut rows = q
            .query_map(
                params![
                    archived,
                    before.map(|b| b.updated_at),
                    before.map(|b| &b.id),
                    limit + 1
                ],
                read,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let more = rows.len() > limit;
        rows.truncate(limit);
        let decode = |(raw, archived, revision): (String, bool, u64)| -> Result<SessionInfo> {
            let mut i: SessionInfo = serde_json::from_str(&raw)?;
            i.archived = archived;
            i.revision = revision;
            if !matches!(i.status, SessionStatus::Idle | SessionStatus::Error) {
                i.status = SessionStatus::Idle;
            }
            Ok(i)
        };
        let mut sessions = rows.into_iter().map(decode).collect::<Result<Vec<_>>>()?;
        let next_cursor = if more {
            sessions.last().map(|i| SessionListCursor {
                updated_at: i.updated_at,
                id: i.id.clone(),
            })
        } else {
            None
        };
        if before.is_none() {
            let mut pinned = conn.prepare_cached(
                "SELECT s.summary,s.archived,coalesce(ss.revision,0) FROM sessions s
                 LEFT JOIN session_state ss ON ss.id=s.id
                 WHERE s.archived=?1 AND s.list_kind != 'subagent' AND s.pinned=1",
            )?;
            let mut extras = pinned
                .query_map([archived], read)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut open = conn.prepare_cached(
                "SELECT s.summary,s.archived,coalesce(ss.revision,0) FROM sessions s
                 LEFT JOIN session_state ss ON ss.id=s.id WHERE s.id=?1",
            )?;
            for id in include_ids.iter().take(256) {
                if let Some(row) = open.query_row([id], read).optional()? {
                    extras.push(row);
                }
            }
            for row in extras {
                let i = decode(row)?;
                if !sessions.iter().any(|s| s.id == i.id) {
                    sessions.push(i);
                }
            }
        }
        drop(q);
        drop(conn);
        // Idle private chats may no longer have a loaded engine Rt. Their
        // summaries still live only in memory, and the engine filters owner.
        if before.is_none() && !archived {
            for p in self.private.lock().values() {
                if let Some((info, _)) = &p.info {
                    let mut summary = info.clone();
                    summary.task = None;
                    sessions.push(summary);
                }
            }
        }
        Ok(SessionListPage {
            sessions,
            next_cursor,
        })
    }
    pub fn list_sessions(&self, archived: bool) -> Result<Vec<SessionInfo>> {
        self.list_session_rows(archived, false)
    }

    pub(crate) fn list_chat_summaries(&self, archived: bool) -> Result<Vec<SessionInfo>> {
        self.list_session_rows(archived, true)
    }

    fn list_session_rows(&self, archived: bool, sidebar: bool) -> Result<Vec<SessionInfo>> {
        store_call!(self.list_session_rows(archived, sidebar));
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(if sidebar {
            "SELECT summary,updated_at,id FROM sessions
             WHERE archived=?1 AND list_kind IN ('chat','channel')
             UNION ALL SELECT summary,updated_at,id FROM sessions
             WHERE archived=?1 AND pinned=1 AND list_kind != 'subagent' AND list_kind='job'
             ORDER BY 2 DESC,3 DESC"
        } else {
            "SELECT info FROM sessions WHERE archived=?1 ORDER BY updated_at DESC"
        })?;
        let rows = stmt.query_map([archived as i64], |r| r.get::<_, String>(0))?;
        let mut out: Vec<SessionInfo> = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        drop(stmt);
        drop(conn);
        if !archived {
            out.extend(
                self.private
                    .lock()
                    .values()
                    .filter_map(|p| p.info.as_ref().map(|(i, _)| i.clone())),
            );
            out.sort_by_key(|i| std::cmp::Reverse(i.updated_at));
        }
        Ok(out)
    }

    /// The chat is there (a private one only until it ends).
    pub fn session_exists(&self, id: &str) -> bool {
        if let Some(p) = self.private.lock().get(id) {
            return p.info.is_some();
        }
        self.session_in_db(id).unwrap_or(false)
    }

    fn session_in_db(&self, id: &str) -> Result<bool> {
        store_call!(self.session_in_db(id));
        Ok(self
            .conn
            .lock()
            .query_row("SELECT 1 FROM sessions WHERE id = ?1", [id], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn delete_session(&self, id: &str) -> Result<()> {
        store_call!(self.delete_session(id));
        if let Some(p) = self.private.lock().get_mut(id) {
            // Keep only the audience until this process ends: broadcast events
            // already buffered for this chat must never become public.
            p.wipe();
            p.info = None;
            p.tool_runs.clear();
            return Ok(());
        }
        let conn = self.conn.lock();
        // Children (subagents, forks) keep existing but lose their parent link.
        let tx = conn.unchecked_transaction()?;
        tx.execute("DELETE FROM sessions WHERE id = ?1", [id])?;
        Self::clamp_fts_mark(&tx)?;
        tx.commit()?;
        self.histories.lock().forget(id);
        Ok(())
    }

    // ---- entries --------------------------------------------------------

    pub(crate) fn queued(&self, id: &str) -> Result<Option<String>> {
        store_call!(self.queued(id));
        if self.is_private(id) {
            return Ok(None);
        }
        let conn = self.conn.lock();
        let mut stmt =
            conn.prepare_cached("SELECT data FROM session_queues WHERE session_id = ?1")?;
        Ok(stmt.query_row([id], |r| r.get(0)).optional()?)
    }

    pub(crate) fn put_queued(&self, id: &str, data: &str) -> Result<()> {
        store_call!(self.put_queued(id, data));
        if self.is_private(id) {
            return Ok(());
        }
        self.conn.lock().execute("INSERT INTO session_queues(session_id, data) VALUES (?1, ?2) ON CONFLICT(session_id) DO UPDATE SET data = ?2", params![id, data])?;
        Ok(())
    }

    /// Append history and remove its queued payload in the same transaction.
    /// An optional model-only note precedes the new input, never an earlier one.
    pub(crate) fn append_with_queue(
        &self,
        session_id: &str,
        body: EntryBody,
        queue: Option<&str>,
        client_id: Option<String>,
        note: Option<EntryBody>,
    ) -> Result<Entry> {
        self.append_delivery(session_id, body, queue, client_id, note, None)
    }

    /// The sequence and timestamp are known only here. Commit a person's
    /// delivery with the entry and queue removal, never as a later save.
    pub(crate) fn append_delivery(
        &self,
        session_id: &str,
        body: EntryBody,
        queue: Option<&str>,
        client_id: Option<String>,
        note: Option<EntryBody>,
        delivery: Option<(SessionInfo, SessionInternal, bool)>,
    ) -> Result<Entry> {
        store_call!(self.append_delivery(session_id, body, queue, client_id, note, delivery));
        let entry = Entry {
            client_id,
            seq: 0,
            ts: now_ms(),
            body,
        };
        self.write_entry(session_id, entry, queue, note, delivery)
    }

    /// Append a copy of another chat's entry: written when that one was.
    pub(crate) fn append_copy(&self, session_id: &str, mut entry: Entry) -> Result<Entry> {
        store_call!(self.append_copy(session_id, entry));
        entry.client_id = None;
        self.write_entry(session_id, entry, None, None, None)
    }

    /// `entry` gets the next sequence number.
    fn write_entry(
        &self,
        session_id: &str,
        mut entry: Entry,
        queue: Option<&str>,
        note: Option<EntryBody>,
        delivery: Option<(SessionInfo, SessionInternal, bool)>,
    ) -> Result<Entry> {
        entry.body = pictures::here(entry.body)?;
        let ts = entry.ts;
        let note_entry = |seq, body| Entry {
            client_id: None,
            seq,
            ts,
            body,
        };
        if let Some(p) = self.private.lock().get_mut(session_id) {
            anyhow::ensure!(p.info.is_some(), "session was removed");
            if let Some(note) = note {
                p.entries.push(note_entry(p.entries.len() as u64 + 1, note));
            }
            entry.seq = p.entries.len() as u64 + 1;
            if let Some((mut info, mut state, unread)) = delivery {
                state.record_delivery(&entry, unread);
                forget_live(&mut info);
                p.info = Some((info, state));
            }
            p.entries.push(entry.clone());
            return Ok(entry);
        }
        // Reserve the write before reading the sequence. Another Store can
        // commit an index batch between the read and the insert, and WAL
        // won't upgrade that old read snapshot.
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let seq = tx
            .prepare_cached("SELECT COALESCE(MAX(seq), 0) + 1 FROM entries WHERE session_id = ?1")?
            .query_row([session_id], |r| r.get::<_, i64>(0))? as u64;
        entry.seq = seq + u64::from(note.is_some());
        let note = note.map(|body| note_entry(seq, body));
        let mut new_text = 0;
        let (note_size, entry_size) = {
            // (The next id, and none that was used before: `clamp_fts_mark`.)
            let mut insert = tx.prepare_cached(
                "INSERT INTO entries(id, session_id, seq, ts, kind, body, text) VALUES (
                   1 + max((SELECT coalesce(MAX(id), 0) FROM entries), coalesce(
                     (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'ids_used'), 0)),
                   ?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            let mut write = |row: &Entry| -> Result<usize> {
                let body_json = encode_entry_body(row)?;
                let text = searchable_text(&row.body);
                new_text += text.len();
                insert.execute(params![
                    session_id,
                    row.seq as i64,
                    ts as i64,
                    kind_name(&row.body),
                    body_json,
                    text
                ])?;
                Ok(body_json.len())
            };
            (note.as_ref().map(&mut write).transpose()?, write(&entry)?)
        };
        if let Some(queue) = queue {
            tx.execute("INSERT INTO session_queues(session_id, data) VALUES (?1, ?2) ON CONFLICT(session_id) DO UPDATE SET data = ?2", params![session_id, queue])?;
        }
        if let Some((mut info, mut state, unread)) = delivery {
            state.record_delivery(&entry, unread);
            forget_live(&mut info);
            let revision = state.revision;
            let outcome = Self::write_session(&tx, Saved::of(info, &state, revision)?)?;
            anyhow::ensure!(
                outcome == SaveOutcome::Saved,
                "session changed during delivery"
            );
        }
        tx.commit()?;
        {
            let mut histories = self.histories.lock();
            if let Some((note, size)) = note.as_ref().zip(note_size) {
                histories.appended(session_id, note, size, self.pictures.as_ref());
            }
            histories.appended(session_id, &entry, entry_size, self.pictures.as_ref());
        }
        // The entry and any queue consumption already committed. Indexing
        // must neither delay them nor turn a maintenance error into a retry.
        drop(conn);
        self.search.index_later(new_text);
        Ok(entry)
    }

    /// Append a history item, assigning the next sequence number.
    pub fn append(&self, session_id: &str, body: EntryBody) -> Result<Entry> {
        self.append_with_queue(session_id, body, None, None, None)
    }

    /// The seq of the session's last assistant reply (0 when none).
    pub fn last_assistant_seq(&self, session_id: &str) -> Result<u64> {
        store_call!(self.last_assistant_seq(session_id));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(p
                .entries
                .iter()
                .rev()
                .find(|e| matches!(e.body, EntryBody::Assistant { .. }))
                .map_or(0, |e| e.seq));
        }
        // Newest first, stopping at the first reply (MAX would visit every
        // row of the session to check its kind).
        let seq: Option<i64> = self
            .conn
            .lock()
            .query_row(
                "SELECT seq FROM entries WHERE session_id = ?1 AND kind = 'assistant' ORDER BY seq DESC LIMIT 1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(seq.unwrap_or(0) as u64)
    }

    /// Only entries needed to choose an answer, back to the latest real user
    /// message. Preview reads do not fill or copy the whole history cache.
    pub(crate) fn answer_turn_through(&self, session_id: &str, through: u64) -> Result<Vec<Entry>> {
        store_call!(self.answer_turn_through(session_id, through));
        let mut turn = Vec::new();
        if let Some(p) = self.private.lock().get(session_id) {
            let end = p.entries.partition_point(|e| e.seq <= through);
            for e in p.entries[..end].iter().rev() {
                if matches!(e.body, EntryBody::User { .. } | EntryBody::Assistant { .. }) {
                    turn.push(e.clone());
                }
                if tessera_proto::starts_answer_turn(e) {
                    break;
                }
            }
        } else {
            let conn = self.conn.lock();
            let mut stmt = conn.prepare_cached(
                "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq <= ?2 \
                 AND kind IN ('user', 'assistant') ORDER BY seq DESC",
            )?;
            let mut rows = stmt.query(params![session_id, through as i64])?;
            while let Some(row) = rows.next()? {
                let e = decode_entry(
                    row.get::<_, i64>(0)? as u64,
                    row.get::<_, i64>(1)? as u64,
                    row.get_ref(2)?.as_str()?,
                )?;
                let start = tessera_proto::starts_answer_turn(&e);
                turn.push(e);
                if start {
                    break;
                }
            }
            #[cfg(test)]
            self.request_reads
                .answer_rows
                .fetch_add(turn.len(), std::sync::atomic::Ordering::Relaxed);
        }
        turn.reverse();
        Ok(turn)
    }

    /// The history after `after_seq`. A session's whole history is kept
    /// parsed for the next read (see [`history`](Self::history)); a tail of
    /// one that isn't is read on its own.
    pub fn entries(&self, session_id: &str, after_seq: u64) -> Result<Vec<Entry>> {
        store_call!(self.entries(session_id, after_seq));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(p
                .entries
                .iter()
                .filter(|e| e.seq > after_seq)
                .cloned()
                .collect());
        }
        let conn = self.conn.lock();
        let version: i64 = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let mut cache = self.histories.lock();
        cache.check(version);
        let all = match cache.get(session_id) {
            Some(all) => {
                drop(cache);
                all
            }
            None if after_seq > 0 => {
                drop(cache);
                return Ok(self.read_entries(&conn, session_id, after_seq)?.0);
            }
            None => {
                // Connection serialization still protects cache coherence;
                // stats and other cache readers must not wait for disk I/O.
                drop(cache);
                let (all, bytes) = self.read_entries(&conn, session_id, 0)?;
                let all = std::sync::Arc::new(all);
                self.histories.lock().insert(session_id, all.clone(), bytes);
                all
            }
        };
        drop(conn);
        let start = all.partition_point(|e| e.seq <= after_seq);
        Ok(all[start..].to_vec())
    }

    /// A session's whole history, shared rather than copied: what the agent
    /// loop reads on every step. Parsed once, then kept (within
    /// [`history_cache_budget`] for all sessions) and updated as entries are
    /// added.
    pub fn history(&self, session_id: &str) -> Result<std::sync::Arc<Vec<Entry>>> {
        store_call!(self.history(session_id));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(std::sync::Arc::new(p.entries.clone()));
        }
        let conn = self.conn.lock();
        let version: i64 = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let mut cache = self.histories.lock();
        cache.check(version);
        if let Some(all) = cache.get(session_id) {
            return Ok(all);
        }
        drop(cache);
        let (all, bytes) = self.read_entries(&conn, session_id, 0)?;
        let all = std::sync::Arc::new(all);
        self.histories.lock().insert(session_id, all.clone(), bytes);
        Ok(all)
    }

    /// A session's entries after `after_seq` from the database, and what
    /// they weigh here (their big pictures stay there).
    fn read_entries(
        &self,
        conn: &Connection,
        session_id: &str,
        after_seq: u64,
    ) -> Result<(Vec<Entry>, usize)> {
        // One state of the database for all that is read here, and what is known
        // of messages with pictures has to be of that state too.
        let _one = conn
            .is_autocommit()
            .then(|| conn.unchecked_transaction())
            .transpose()?;
        let version = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let pictured = {
            let mut histories = self.histories.lock();
            histories.check(version);
            match histories.pictured.get(session_id) {
                Some(of) => of
                    .iter()
                    .filter(|(seq, _)| **seq > after_seq)
                    .map(|(_, known)| known.clone())
                    .collect(),
                None => Vec::new(),
            }
        };
        let mut stmt = conn.prepare_cached(
            "SELECT seq, ts, body FROM entries WHERE session_id = ?1 AND seq > ?2 AND seq < ?3 ORDER BY seq",
        )?;
        let session: Arc<str> = session_id.into();
        let mut out = Vec::new();
        let mut bytes = 0;
        let mut read = Vec::new();
        let mut after = after_seq as i64;
        // Everything up to each of them, then that one as it is known.
        for known in pictured.into_iter().map(Some).chain([None]) {
            let before = known.as_ref().map_or(i64::MAX, |(e, _)| e.seq as i64);
            let mut rows = stmt.query(params![session_id, after, before])?;
            while let Some(r) = rows.next()? {
                let body = r.get_ref(2)?.as_str()?;
                let mut entry =
                    decode_entry(r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, body)?;
                let left = self
                    .pictures
                    .as_ref()
                    .map_or(0, |p| p.leave(&session, &mut entry));
                bytes += body.len() - left.min(body.len());
                if left > 0 {
                    read.push(entry.clone());
                }
                out.push(entry);
            }
            if let Some((entry, words)) = known {
                bytes += words;
                out.push(entry);
            }
            after = before;
        }
        #[cfg(test)]
        {
            use std::sync::atomic::Ordering::Relaxed;
            let reads = &self.request_reads;
            reads.messages.fetch_add(out.len(), Relaxed);
            reads.pictured.fetch_add(read.len(), Relaxed);
        }
        if bytes > history_cache_budget() {
            let mut histories = self.histories.lock();
            for entry in read {
                histories.keep_pictured(session_id, entry);
            }
        }
        Ok((out, bytes))
    }

    /// Private chats live only in memory: how many, and about their bytes.
    pub(crate) fn private_stats(&self) -> (usize, usize) {
        let all = self.private.lock();
        let bytes = |p: &PrivateSession| {
            p.entries.iter().map(crate::util::json_len).sum::<usize>()
                + p.artifacts.values().map(|(_, a)| a.len()).sum::<usize>()
        };
        (all.len(), all.values().map(bytes).sum())
    }

    /// Let go of parsed histories nobody read for a while (every few minutes).
    /// Whether there were any.
    pub(crate) fn tidy_histories(&self) -> bool {
        store_call!(self.tidy_histories());
        // (Freed when nobody waits for the lock.)
        let gone = self.histories.lock().tidy();
        !gone.is_empty()
    }

    /// Chats whose parsed history is kept in memory, and what they weigh.
    pub fn history_cache_stats(&self) -> (usize, usize) {
        store_call!(self.history_cache_stats());
        let cache = self.histories.lock();
        (cache.map.len(), cache.bytes)
    }

    pub fn entry(&self, session_id: &str, seq: u64) -> Result<Option<Entry>> {
        store_call!(self.entry(session_id, seq));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(p.entries.iter().find(|e| e.seq == seq).cloned());
        }
        let conn = self.conn.lock();
        let row: Option<(i64, String)> = conn
            .query_row(
                "SELECT ts, body FROM entries WHERE session_id = ?1 AND seq = ?2",
                params![session_id, seq as i64],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        row.map(|(ts, body)| decode_entry(seq, ts as u64, &body))
            .transpose()
    }

    /// Kept separately from mutable session metadata: a late ordinary save
    /// must never roll this counter back after a rewind.
    pub(crate) fn history_revision(&self, id: &str) -> Result<u64> {
        store_call!(self.history_revision(id));
        if let Some(p) = self.private.lock().get(id) {
            return Ok(p.history_revision);
        }
        Ok(self
            .conn
            .lock()
            .query_row(
                "SELECT revision FROM session_history_revisions WHERE session_id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }

    /// Drop every history item after `after_seq` (a conversation rewind);
    /// returns how many were removed.
    pub fn truncate_entries(&self, session_id: &str, after_seq: u64) -> Result<usize> {
        self.truncate_entries_revision(session_id, after_seq)
            .map(|(removed, _)| removed)
    }

    /// The revision advances in the same transaction as the history cut.
    pub(crate) fn truncate_entries_revision(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> Result<(usize, u64)> {
        store_call!(self.truncate_entries_revision(session_id, after_seq));
        if let Some(p) = self.private.lock().get_mut(session_id) {
            anyhow::ensure!(p.info.is_some(), "session was removed");
            p.history_revision = p
                .history_revision
                .checked_add(1)
                .ok_or_else(|| anyhow!("history revision exhausted"))?;
            let before = p.entries.len();
            p.entries.retain(|e| e.seq <= after_seq);
            return Ok((before - p.entries.len(), p.history_revision));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let revision: u64 = tx
            .query_row(
                "SELECT revision FROM session_history_revisions WHERE session_id = ?1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0);
        let revision = revision
            .checked_add(1)
            .filter(|r| *r <= i64::MAX as u64)
            .ok_or_else(|| anyhow!("history revision exhausted"))?;
        let n = tx.execute(
            "DELETE FROM entries WHERE session_id = ?1 AND seq > ?2",
            params![session_id, after_seq as i64],
        )?;
        tx.execute(
            "INSERT INTO session_history_revisions(session_id, revision) VALUES (?1, ?2) ON CONFLICT(session_id) DO UPDATE SET revision = ?2",
            params![session_id, revision as i64],
        )?;
        Self::clamp_fts_mark(&tx)?;
        tx.commit()?;
        self.histories.lock().forget(session_id);
        Ok((n, revision))
    }

    /// Facts beside what an item says became known later (the `details` of a
    /// result). Its text stays, so nothing has to be overwritten on disk.
    pub fn amend_entry(&self, session_id: &str, entry: &Entry) -> Result<()> {
        store_call!(self.amend_entry(session_id, entry));
        if self.is_private(session_id) {
            return self.replace_entry(session_id, entry);
        }
        let entry = &Entry {
            body: pictures::here(entry.body.clone())?,
            ..entry.clone()
        };
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        let n = tx.execute(
            "UPDATE entries SET body = ?1 WHERE session_id = ?2 AND seq = ?3",
            params![encode_entry_body(entry)?, session_id, entry.seq as i64],
        )?;
        if n == 0 {
            return Ok(());
        }
        // (As below: a client that missed the event still hears of it.)
        tx.execute(COUNT_REWRITE, [session_id])?;
        tx.commit()?;
        self.histories.lock().amended(session_id, entry);
        Ok(())
    }

    /// Rewrite a stored item in place (a secret moved out of the history).
    /// The old text is overwritten on disk too, not just unlinked. (Where SQLite
    /// moved a row to another page before, a piece of a word can stay in the
    /// unused part of the old one: about one in thousands does. While the index
    /// is being written anew, nobody finds the old words any more, and they are
    /// gone from the disk when that is through.)
    pub fn replace_entry(&self, session_id: &str, entry: &Entry) -> Result<()> {
        store_call!(self.replace_entry(session_id, entry));
        let entry = &Entry {
            body: pictures::here(entry.body.clone())?,
            ..entry.clone()
        };
        if let Some(p) = self.private.lock().get_mut(session_id) {
            if let Some(e) = p.entries.iter_mut().find(|e| e.seq == entry.seq) {
                p.history_revision = p
                    .history_revision
                    .checked_add(1)
                    .ok_or_else(|| anyhow!("history revision exhausted"))?;
                *e = entry.clone();
            }
            return Ok(());
        }
        // A search snapshot would hold up the secure checkpoint. Wait for
        // it without tying up the connection other chats need.
        let _reader = self.search.snapshot();
        // (So would a page that is being read.)
        if let Some(pictures) = &self.pictures {
            drop(pictures.hold());
        }
        let conn = self.conn.lock();
        let Some((id, old)): Option<(i64, String)> = conn
            .query_row(
                "SELECT id, text FROM entries WHERE session_id = ?1 AND seq = ?2",
                params![session_id, entry.seq as i64],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        else {
            return Ok(());
        };
        let text = searchable_text(&entry.body);
        conn.execute_batch("PRAGMA secure_delete = ON")?;
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE entries SET body = ?1, text = ?2 WHERE id = ?3",
            params![encode_entry_body(entry)?, text, id],
        )?;
        if id <= search::indexed_through(&tx)? {
            // The old words leave the index's pages. A plain 'delete' only
            // marks them as gone, which is all a deleted chat gets: with
            // thousands of entries this would take seconds. (And what an index
            // gets that isn't written anew yet: there an older copy of this
            // message can lie behind this one, marked as gone by it alone.)
            let clean = search::is_set(&tx, "fts_clean")?;
            tx.execute(
                "INSERT INTO entries_fts(entries_fts, rank) VALUES ('secure-delete', ?1)",
                [clean],
            )?;
            tx.execute(
                "INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', ?1, ?2)",
                params![id, old],
            )?;
            tx.execute_batch(
                "INSERT INTO entries_fts(entries_fts, rank) VALUES ('secure-delete', 0)",
            )?;
            tx.execute(
                "INSERT INTO entries_fts(rowid, text) VALUES (?1, ?2)",
                params![id, text],
            )?;
            if !clean && !text.contains(&old) {
                // What is written anew already may have the old words: once more.
                // (Not for a reply that only got its end.)
                tx.execute("DELETE FROM meta WHERE key = 'fts_cleaning'", [])?;
            }
        }
        // A dropped entries_changed event must still be repaired by an
        // incremental snapshot, even when no new seq has been appended.
        tx.execute(COUNT_REWRITE, [session_id])?;
        tx.commit()?;
        self.histories.lock().forget(session_id);
        conn.execute_batch("PRAGMA secure_delete = FAST")?;
        // Don't leave the old page in the write-ahead log either.
        // A concurrent search backfill can be checkpointing on a second
        // connection. SQLite reports that contention in the first column.
        if !search::log_emptied(&conn) {
            std::thread::sleep(std::time::Duration::from_millis(20));
            if !search::log_emptied(&conn) {
                self.search.empty_log_later();
            }
        }
        Ok(())
    }

    /// Full-text search across all sessions (or one).
    pub fn search(&self, query: &str, session: Option<&str>, limit: u32) -> Result<Vec<SearchHit>> {
        store_call!(self.search(query, session, limit));
        Ok(self
            .search_since(query, session, None, limit)?
            .into_iter()
            .map(|(h, _)| h)
            .collect())
    }

    /// [`search`](Self::search) limited to entries at or after `since` (unix
    /// ms), with each hit's timestamp.
    pub fn search_since(
        &self,
        query: &str,
        session: Option<&str>,
        since: Option<u64>,
        limit: u32,
    ) -> Result<Vec<(SearchHit, u64)>> {
        Ok(self.recall_search(query, session, since, limit)?.hits)
    }

    /// What the journal knows of a tool call; `None` proves nothing.
    pub fn tool_run_state(&self, session_id: &str, call_id: &str) -> Result<Option<ToolRun>> {
        store_call!(self.tool_run_state(session_id, call_id));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(p.tool_runs.contains(call_id).then_some(ToolRun::Started));
        }
        let conn = self.conn.lock();
        Ok(conn
            .query_row(
                "SELECT status FROM tool_runs WHERE session_id = ?1 AND call_id = ?2",
                params![session_id, call_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .map(|s| match s.strip_prefix(UNSEEN).unwrap_or(&s) {
                "finished" => ToolRun::Finished,
                "waiting" => ToolRun::Waiting { whole: true },
                "waiting-cut" => ToolRun::Waiting { whole: false },
                _ => ToolRun::Started,
            }))
    }

    // ---- tool runs (crash recovery) --------------------------------------

    /// What is known of a call now. A call the history doesn't have yet
    /// (`unseen`) stays one whatever becomes of it, until
    /// [`tool_seen`](Self::tool_seen). (Older versions read every state but
    /// `finished` as "it began".)
    fn set_run(
        conn: &Connection,
        (session_id, call_id, tool): (&str, &str, &str),
        state: &str,
        unseen: bool,
    ) -> Result<()> {
        conn.prepare_cached(
            "INSERT INTO tool_runs(session_id, call_id, tool, status, started_at) VALUES (?1, ?2, ?3, ?4 || ?5, ?6)
             ON CONFLICT(session_id, call_id) DO UPDATE SET tool = ?3, started_at = ?6, finished_at = NULL,
             status = iif(status LIKE 'unseen-%', 'unseen-', ?4) || ?5",
        )?
        .execute(params![
            session_id,
            call_id,
            tool,
            if unseen { UNSEEN } else { "" },
            state,
            now_ms() as i64
        ])?;
        Ok(())
    }

    /// These calls (id, tool, whether the transcript has their exact
    /// arguments) have not started: only what is written here is proof of
    /// that after a crash. `unseen`: the history doesn't have them yet.
    pub fn tools_waiting(
        &self,
        session_id: &str,
        calls: &[(&str, &str, bool)],
        unseen: bool,
    ) -> Result<()> {
        store_call!(self.tools_waiting(session_id, calls, unseen));
        if self.is_private(session_id) {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        for (call, tool, whole) in calls {
            let state = if *whole { "waiting" } else { "waiting-cut" };
            Self::set_run(&tx, (session_id, call, tool), state, unseen)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Nothing written so far proves any more that a call has not started.
    pub fn forget_waiting(&self) -> Result<()> {
        store_call!(self.forget_waiting());
        (self.conn.lock()).execute_batch(
            "DELETE FROM tool_runs WHERE status IN ('waiting', 'waiting-cut');
             UPDATE tool_runs SET status = 'unseen-started' WHERE status LIKE 'unseen-waiting%'",
        )?;
        Ok(())
    }

    /// The history has this call now. It may begin any moment, unless more is
    /// known of it already.
    pub fn tool_seen(&self, session_id: &str, call_id: &str, tool: &str) -> Result<()> {
        store_call!(self.tool_seen(session_id, call_id, tool));
        if self.is_private(session_id) {
            return self.tool_started(session_id, call_id, tool);
        }
        let conn = self.conn.lock();
        conn.prepare_cached(
            "INSERT INTO tool_runs(session_id, call_id, tool, status, started_at) VALUES (?1, ?2, ?3, 'started', ?4)
             ON CONFLICT(session_id, call_id) DO UPDATE SET status = substr(status, 8) WHERE status LIKE 'unseen-%'",
        )?
        .execute(params![session_id, call_id, tool, now_ms() as i64])?;
        Ok(())
    }

    pub fn tool_started(&self, session_id: &str, call_id: &str, tool: &str) -> Result<()> {
        store_call!(self.tool_started(session_id, call_id, tool));
        if let Some(p) = self.private.lock().get_mut(session_id) {
            p.tool_runs.insert(call_id.to_string());
            return Ok(());
        }
        let call = (session_id, call_id, tool);
        Self::set_run(&self.conn.lock(), call, "started", false)
    }

    /// It begins while the reply it is in still arrives, so the history
    /// doesn't have it yet (`tool_seen` follows).
    pub fn tool_started_unseen(&self, session_id: &str, call_id: &str, tool: &str) -> Result<()> {
        store_call!(self.tool_started_unseen(session_id, call_id, tool));
        if self.is_private(session_id) {
            return self.tool_started(session_id, call_id, tool);
        }
        let call = (session_id, call_id, tool);
        Self::set_run(&self.conn.lock(), call, "started", true)
    }

    /// The calls that never got into the history, whatever became of them,
    /// until [`told_unseen`](Self::told_unseen): call and tool.
    pub fn unseen(&self, session_id: &str) -> Result<Vec<(String, String)>> {
        store_call!(self.unseen(session_id));
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT call_id, tool FROM tool_runs WHERE session_id = ?1 AND status LIKE 'unseen-%' ORDER BY rowid",
        )?;
        let rows = stmt.query_map([session_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn told_unseen(&self, session_id: &str) -> Result<()> {
        store_call!(self.told_unseen(session_id));
        self.conn.lock().execute(
            "UPDATE tool_runs SET status = substr(status, 8) WHERE session_id = ?1 AND status LIKE 'unseen-%'",
            [session_id],
        )?;
        Ok(())
    }

    pub fn tool_finished(&self, session_id: &str, call_id: &str) -> Result<()> {
        store_call!(self.tool_finished(session_id, call_id));
        if self.is_private(session_id) {
            return Ok(());
        }
        let conn = self.conn.lock();
        conn.prepare_cached(
            "UPDATE tool_runs SET status = iif(status LIKE 'unseen-%', 'unseen-', '') || 'finished', finished_at = ?3
             WHERE session_id = ?1 AND call_id = ?2",
        )?
        .execute(params![session_id, call_id, now_ms() as i64])?;
        Ok(())
    }

    /// Observed execution interval only. Unstarted/unanswered/private calls
    /// have no persisted duration; entry spacing is not execution time.
    pub fn tool_duration(&self, session_id: &str, call_id: &str) -> Result<Option<u64>> {
        store_call!(self.tool_duration(session_id, call_id));
        if self.is_private(session_id) {
            return Ok(None);
        }
        let conn = self.conn.lock();
        let mut took = conn.prepare_cached(
            "SELECT MAX(0, finished_at - started_at) FROM tool_runs WHERE session_id = ?1 AND call_id = ?2 AND finished_at IS NOT NULL",
        )?;
        Ok(took
            .query_row(params![session_id, call_id], |r| r.get::<_, u64>(0))
            .optional()?)
    }

    /// When a tool call began (ms).
    pub fn tool_began(&self, session_id: &str, call_id: &str) -> Result<Option<u64>> {
        store_call!(self.tool_began(session_id, call_id));
        Ok(self
            .conn
            .lock()
            .query_row(
                "SELECT started_at FROM tool_runs WHERE session_id = ?1 AND call_id = ?2",
                params![session_id, call_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Whether a tool call began executing (and so may have had side effects).
    pub fn tool_was_started(&self, session_id: &str, call_id: &str) -> Result<bool> {
        store_call!(self.tool_was_started(session_id, call_id));
        if let Some(p) = self.private.lock().get(session_id) {
            return Ok(p.tool_runs.contains(call_id));
        }
        let conn = self.conn.lock();
        Ok(conn
            .query_row(
                "SELECT 1 FROM tool_runs WHERE session_id = ?1 AND call_id = ?2 AND status NOT LIKE '%waiting%'",
                params![session_id, call_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    // ---- artifacts --------------------------------------------------------

    pub fn put_artifact(
        &self,
        session_id: Option<&str>,
        label: &str,
        content: &[u8],
    ) -> Result<String> {
        store_call!(self.put_artifact(session_id, label, content));
        let id = format!("art_{}", &new_id()[10..]);
        if let Some(sid) = session_id
            && let Some(p) = self.private.lock().get_mut(sid)
        {
            p.artifacts
                .insert(id.clone(), (label.to_string(), content.to_vec()));
            p.artifact_order.push(id.clone());
            return Ok(id);
        }
        self.conn.lock().execute(
            "INSERT INTO artifacts(id, session_id, created_at, label, content) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, session_id, now_ms() as i64, label, content],
        )?;
        Ok(id)
    }

    pub fn artifact(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        store_call!(self.artifact(id));
        if let Some(a) = self
            .private
            .lock()
            .values()
            .find_map(|p| p.artifacts.get(id).cloned())
        {
            return Ok(Some(a));
        }
        let conn = self.conn.lock();
        Ok(conn
            .query_row(
                "SELECT label, content FROM artifacts WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// Delete chat `session_id`'s artifacts whose label starts with
    /// `prefix`, except `keep_id`: those whose label ends with ` {same}`,
    /// and all but the newest `keep`. Returns how many went.
    pub fn trim_artifacts(
        &self,
        session_id: &str,
        prefix: &str,
        same: Option<&str>,
        keep_id: &str,
        keep: usize,
    ) -> Result<usize> {
        store_call!(self.trim_artifacts(session_id, prefix, same, keep_id, keep));
        let suffix = same.map(|s| format!(" {s}"));
        if let Some(p) = self.private.lock().get_mut(session_id) {
            let matching: Vec<String> = p
                .artifact_order
                .iter()
                .filter(|id| {
                    p.artifacts
                        .get(*id)
                        .is_some_and(|(label, _)| label.starts_with(prefix))
                })
                .cloned()
                .collect();
            let mut gone: Vec<String> = matching
                .iter()
                .filter(|id| {
                    *id != keep_id
                        && suffix.as_ref().is_some_and(|s| {
                            p.artifacts.get(*id).is_some_and(|(l, _)| l.ends_with(s))
                        })
                })
                .cloned()
                .collect();
            let left: Vec<&String> = matching.iter().filter(|id| !gone.contains(id)).collect();
            let over = left.len().saturating_sub(keep);
            gone.extend(
                left.into_iter()
                    .filter(|id| *id != keep_id)
                    .take(over)
                    .cloned(),
            );
            for id in &gone {
                if let Some((mut label, mut content)) = p.artifacts.remove(id) {
                    use zeroize::Zeroize;
                    label.zeroize();
                    content.zeroize();
                }
            }
            p.artifact_order.retain(|id| !gone.contains(id));
            return Ok(gone.len());
        }
        let conn = self.conn.lock();
        let mut gone = 0;
        if let Some(suffix) = &suffix {
            gone += conn.execute(
                "DELETE FROM artifacts WHERE session_id = ?1 AND id != ?2 \
                 AND substr(label, 1, length(?3)) = ?3 \
                 AND length(label) >= length(?4) AND substr(label, length(label) - length(?4) + 1) = ?4",
                params![session_id, keep_id, prefix, suffix],
            )?;
        }
        gone += conn.execute(
            "DELETE FROM artifacts WHERE id IN (SELECT id FROM artifacts \
             WHERE session_id = ?1 AND id != ?2 AND substr(label, 1, length(?3)) = ?3 \
             ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?4)",
            params![session_id, keep_id, prefix, keep.saturating_sub(1) as i64],
        )?;
        Ok(gone)
    }

    /// The session an artifact was produced in (`None` if it has none).
    pub fn artifact_session(&self, id: &str) -> Result<Option<String>> {
        store_call!(self.artifact_session(id));
        if let Some(s) = self
            .private
            .lock()
            .iter()
            .find_map(|(sid, p)| p.artifacts.contains_key(id).then(|| sid.clone()))
        {
            return Ok(Some(s));
        }
        let conn = self.conn.lock();
        Ok(conn
            .query_row(
                "SELECT session_id FROM artifacts WHERE id = ?1",
                [id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten())
    }

    /// When a stored artifact was made (ms); none for one that is gone or
    /// a private chat's (kept in memory, apart).
    pub fn artifact_made(&self, id: &str) -> Result<Option<u64>> {
        store_call!(self.artifact_made(id));
        let conn = self.conn.lock();
        Ok(conn
            .query_row(
                "SELECT created_at FROM artifacts WHERE id = ?1",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(|at| at as u64))
    }

    // ---- file snapshots (undo) -------------------------------------------

    /// Record `path`'s content (`None`: it doesn't exist) before a tool
    /// changes it; `seq` is the assistant entry that asked for the change.
    pub fn snapshot_file(
        &self,
        session_id: &str,
        seq: u64,
        path: &str,
        content: Option<&[u8]>,
    ) -> Result<()> {
        self.record_file_snapshot(session_id, seq, path, content, None)
    }

    /// An authorized mutation has already committed these exact bytes.
    pub(crate) fn record_file_snapshot(
        &self,
        session_id: &str,
        seq: u64,
        path: &str,
        content: Option<&[u8]>,
        after_hash: Option<&str>,
    ) -> Result<()> {
        store_call!(self.record_file_snapshot(session_id, seq, path, content, after_hash));
        if self.is_private(session_id) {
            return Ok(()); // private chats have no file tools; never keep copies
        }
        let conn = self.conn.lock();
        conn.prepare_cached(
            "INSERT INTO file_snapshots(session_id, seq, path, content, ts, after_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?
        .execute(params![
            session_id,
            seq as i64,
            path,
            content,
            now_ms() as i64,
            after_hash
        ])?;
        Ok(())
    }

    /// Paths awaiting a post-edit hash. Filesystem access belongs to the
    /// authorized host, never the store actor.
    pub fn open_snapshots(&self, session_id: &str, seq: u64) -> Result<Vec<(i64, String)>> {
        store_call!(self.open_snapshots(session_id, seq));
        if self.is_private(session_id) {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT id, path FROM file_snapshots WHERE session_id = ?1 AND seq = ?2 AND after_hash IS NULL",
        )?;
        Ok(stmt
            .query_map(params![session_id, seq as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<Result<_, _>>()?)
    }

    pub fn seal_snapshot_hash(&self, id: i64, hash: &str) -> Result<()> {
        store_call!(self.seal_snapshot_hash(id, hash));
        let conn = self.conn.lock();
        conn.prepare_cached(
            "UPDATE file_snapshots SET after_hash = ?2 WHERE id = ?1 AND after_hash IS NULL",
        )?
        .execute(params![id, hash])?;
        Ok(())
    }

    /// Snapshots taken in `session_id` after `after_seq`, plus those of its
    /// subagents (`children`: id and whether its undated snapshots count)
    /// taken after `after_ts`; oldest first.
    pub fn snapshots_after(
        &self,
        session_id: &str,
        after_seq: u64,
        children: &[(String, bool)],
        after_ts: u64,
    ) -> Result<Vec<FileSnapshot>> {
        store_call!(self.snapshots_after(session_id, after_seq, children, after_ts));
        let conn = self.conn.lock();
        let row = |r: &rusqlite::Row| -> rusqlite::Result<FileSnapshot> {
            Ok(FileSnapshot {
                id: r.get(0)?,
                session_id: r.get(1)?,
                seq: r.get::<_, i64>(2)? as u64,
                path: r.get(3)?,
                content: r.get(4)?,
                after_hash: r.get(5)?,
            })
        };
        const COLS: &str = "id, session_id, seq, path, content, after_hash";
        let mut out: Vec<FileSnapshot> = conn
            .prepare(&format!(
                "SELECT {COLS} FROM file_snapshots WHERE session_id = ?1 AND seq > ?2"
            ))?
            .query_map(params![session_id, after_seq as i64], row)?
            .collect::<Result<_, _>>()?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLS} FROM file_snapshots WHERE session_id = ?1 AND (ts > ?2 OR (ts IS NULL AND ?3))"
        ))?;
        for (child, undated) in children {
            let rows = stmt.query_map(params![child, after_ts as i64, undated], row)?;
            for r in rows {
                out.push(r?);
            }
        }
        out.sort_by_key(|s| s.id);
        Ok(out)
    }

    /// Copy `from`'s snapshots (up to and including `up_to`) to `to` (a fork).
    pub fn copy_snapshots(&self, from: &str, to: &str, up_to: Option<u64>) -> Result<()> {
        store_call!(self.copy_snapshots(from, to, up_to));
        self.conn.lock().execute(
            "INSERT INTO file_snapshots(session_id, seq, path, content, ts, after_hash)
             SELECT ?2, seq, path, content, ts, after_hash FROM file_snapshots
             WHERE session_id = ?1 AND seq <= ?3 ORDER BY id",
            params![from, to, up_to.map_or(i64::MAX, |s| s as i64)],
        )?;
        Ok(())
    }

    /// Forget snapshots taken after `after_seq` (history rewound past them).
    pub fn delete_snapshots_after(&self, session_id: &str, after_seq: u64) -> Result<()> {
        store_call!(self.delete_snapshots_after(session_id, after_seq));
        self.conn.lock().execute(
            "DELETE FROM file_snapshots WHERE session_id = ?1 AND seq > ?2",
            params![session_id, after_seq as i64],
        )?;
        Ok(())
    }

    /// Earliest snapshot per path taken at or after `seq` (for rewinding).
    pub fn snapshots_since(
        &self,
        session_id: &str,
        seq: u64,
    ) -> Result<Vec<(String, Option<Vec<u8>>)>> {
        store_call!(self.snapshots_since(session_id, seq));
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT path, content FROM file_snapshots f WHERE session_id = ?1 AND seq >= ?2
             AND id = (SELECT MIN(id) FROM file_snapshots g WHERE g.session_id = f.session_id AND g.path = f.path AND g.seq >= ?2)",
        )?;
        let rows = stmt.query_map(params![session_id, seq as i64], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    // ---- jobs ------------------------------------------------------------

    pub fn jobs(&self) -> Result<Vec<Job>> {
        store_call!(self.jobs());
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT data FROM jobs ORDER BY id")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        Ok(out)
    }

    pub fn put_job(&self, job: &Job) -> Result<()> {
        store_call!(self.put_job(job));
        self.conn.lock().execute(
            "INSERT INTO jobs(id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = ?2",
            params![job.id, serde_json::to_string(job)?],
        )?;
        Ok(())
    }

    pub fn delete_job(&self, id: &str) -> Result<bool> {
        store_call!(self.delete_job(id));
        Ok(self
            .conn
            .lock()
            .execute("DELETE FROM jobs WHERE id = ?1", [id])?
            > 0)
    }

    // ---- whiteboards --------------------------------------------------------

    pub fn boards(&self, session_id: Option<&str>) -> Result<Vec<tessera_proto::Whiteboard>> {
        store_call!(self.boards(session_id));
        let conn = self.conn.lock();
        let rows: Vec<String> = match session_id {
            Some(s) => conn
                .prepare("SELECT data FROM boards WHERE session_id = ?1")?
                .query_map([s], |r| r.get(0))?
                .collect::<Result<_, _>>()?,
            None => conn
                .prepare("SELECT data FROM boards")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?,
        };
        let mut out: Vec<tessera_proto::Whiteboard> = rows
            .iter()
            .filter_map(|r| serde_json::from_str(r).ok())
            .collect();
        out.sort_by_key(|b| b.created_at);
        Ok(out)
    }

    /// Boards as lists need them, oldest first: a large body is left out
    /// (`content_ref`), so this stays quick however much they hold.
    pub fn board_refs(&self, session_id: Option<&str>) -> Result<Vec<tessera_proto::Whiteboard>> {
        store_call!(self.board_refs(session_id));
        let conn = self.conn.lock();
        let mut stmt =
            conn.prepare_cached("SELECT data FROM board_info WHERE ?1 IS NULL OR session_id = ?1")?;
        let mut out: Vec<tessera_proto::Whiteboard> = stmt
            .query_map([session_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?
            .iter()
            .filter_map(|r| serde_json::from_str(r).ok())
            .collect();
        out.sort_by_key(|b| b.created_at);
        Ok(out)
    }

    /// One board as [`Self::board_refs`] has it.
    pub fn board_ref(&self, id: &str) -> Result<Option<tessera_proto::Whiteboard>> {
        store_call!(self.board_ref(id));
        let conn = self.conn.lock();
        let row: Option<String> = conn
            .query_row("SELECT data FROM board_info WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()?;
        Ok(row.and_then(|r| serde_json::from_str(&r).ok()))
    }

    pub fn board(&self, id: &str) -> Result<Option<tessera_proto::Whiteboard>> {
        store_call!(self.board(id));
        let conn = self.conn.lock();
        let row: Option<String> = conn
            .query_row("SELECT data FROM boards WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        Ok(row.and_then(|r| serde_json::from_str(&r).ok()))
    }

    pub fn put_board(&self, board: &tessera_proto::Whiteboard) -> Result<()> {
        store_call!(self.put_board(board));
        self.conn.lock().execute(
            "INSERT INTO boards(id, session_id, data) VALUES (?1, ?2, ?3) \
             ON CONFLICT(id) DO UPDATE SET data = ?3, session_id = ?2",
            params![board.id, board.session_id, serde_json::to_string(board)?],
        )?;
        Ok(())
    }

    /// Clear only this still-current question. The conditional update also
    /// checks the stored version/content: it never overwrites a newer board.
    pub(crate) fn clear_board_ask(
        &self,
        id: &str,
        ask_id: &str,
    ) -> Result<Option<tessera_proto::Whiteboard>> {
        store_call!(self.clear_board_ask(id, ask_id));
        let conn = self.conn.lock();
        let data: Option<String> = conn
            .query_row("SELECT data FROM boards WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        let Some(data) = data else { return Ok(None) };
        let mut board: tessera_proto::Whiteboard = serde_json::from_str(&data)?;
        if !board.ask.as_ref().is_some_and(|a| a.id == ask_id) {
            return Ok(None);
        }
        board.ask = None;
        board.version += 1;
        board.updated_at = now_ms();
        let changed = conn.execute(
            "UPDATE boards SET data = ?1 WHERE id = ?2 AND data = ?3",
            params![serde_json::to_string(&board)?, id, data],
        )?;
        Ok((changed > 0).then_some(board))
    }

    pub fn delete_board(&self, id: &str) -> Result<bool> {
        store_call!(self.delete_board(id));
        Ok(self
            .conn
            .lock()
            .execute("DELETE FROM boards WHERE id = ?1", [id])?
            > 0)
    }

    // ---- notes ---------------------------------------------------------------

    /// Every note, newest first.
    pub fn notes(&self) -> Result<Vec<tessera_proto::Note>> {
        store_call!(self.notes());
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT data FROM notes ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            if let Some(n) = read_note(&row?) {
                out.push(n);
            }
        }
        Ok(out)
    }

    pub fn note(&self, id: &str) -> Result<Option<tessera_proto::Note>> {
        store_call!(self.note(id));
        let conn = self.conn.lock();
        let row: Option<String> = conn
            .query_row("SELECT data FROM notes WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        Ok(row.and_then(|r| read_note(&r)))
    }

    pub fn note_count(&self) -> Result<usize> {
        store_call!(self.note_count());
        let conn = self.conn.lock();
        Ok(conn.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get::<_, i64>(0))? as usize)
    }

    pub fn put_note(&self, note: &tessera_proto::Note) -> Result<()> {
        store_call!(self.put_note(note));
        self.conn.lock().execute(
            "INSERT INTO notes(id, updated_at, data) VALUES (?1, ?2, ?3) \
             ON CONFLICT(id) DO UPDATE SET updated_at = ?2, data = ?3",
            params![note.id, note.updated_at as i64, encode_note(note)?],
        )?;
        Ok(())
    }

    /// None means leave all links as written. Read the covering index only,
    /// before fetching even one referring note. Include archived notes too.
    pub(crate) fn rename_candidates(
        &self,
        id: &str,
        old: &str,
        new: &str,
        submitted_bytes: usize,
    ) -> Result<Option<Vec<String>>> {
        store_call!(self.rename_candidates(id, old, new, submitted_bytes));
        let old = old.trim().to_lowercase();
        let new = new.trim().to_lowercase();
        let key = format!("\n{old}\n");
        let mut bytes = submitted_bytes;
        let mut candidates = Vec::new();
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id, json_extract(data,'$.title'), octet_length(data), coalesce(instr(json_extract(data,'$._link_names'), ?1), 1) FROM notes INDEXED BY notes_rename_meta")?;
        let mut rows = stmt.query([key])?;
        while let Some(r) = rows.next()? {
            let other: String = r.get(0)?;
            // A name that is itself an id already resolves by id, not title.
            if other == old || other == new {
                return Ok(None);
            }
            if other == id {
                continue;
            }
            let title = r.get::<_, String>(1)?.trim().to_lowercase();
            if title == old || title == new {
                return Ok(None);
            }
            if r.get::<_, i64>(3)? != 0 {
                bytes += r.get::<_, usize>(2)?;
                if bytes > 8 << 20 || candidates.len() >= 500 {
                    return Ok(None);
                }
                candidates.push(other);
            }
        }
        Ok(Some(candidates))
    }

    pub fn put_notes(&self, notes: &[tessera_proto::Note]) -> Result<()> {
        self.put_notes_with_history(notes, &[], 0, 0)
    }

    pub(crate) fn put_notes_with_history(
        &self,
        notes: &[tessera_proto::Note],
        history: &[(String, tessera_proto::NoteVersion)],
        max: usize,
        max_bytes: usize,
    ) -> Result<()> {
        store_call!(self.put_notes_with_history(notes, history, max, max_bytes));
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        for (id, v) in history {
            Self::write_note_version(&tx, id, v, max, max_bytes)?;
        }
        for note in notes {
            tx.execute(
                "UPDATE notes SET updated_at = ?2, data = ?3 WHERE id = ?1",
                params![note.id, note.updated_at as i64, encode_note(note)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn delete_note(&self, id: &str) -> Result<bool> {
        store_call!(self.delete_note(id));
        let conn = self.conn.lock();
        conn.execute("DELETE FROM note_versions WHERE note_id = ?1", [id])?;
        Ok(conn.execute("DELETE FROM notes WHERE id = ?1", [id])? > 0)
    }

    /// Keep a version of a note, then drop its oldest ones beyond `max`
    /// versions or `max_bytes` of content.
    pub fn put_note_version(
        &self,
        note_id: &str,
        v: &tessera_proto::NoteVersion,
        max: usize,
        max_bytes: usize,
    ) -> Result<()> {
        store_call!(self.put_note_version(note_id, v, max, max_bytes));
        Self::write_note_version(&self.conn.lock(), note_id, v, max, max_bytes)
    }

    fn write_note_version(
        conn: &Connection,
        note_id: &str,
        v: &tessera_proto::NoteVersion,
        max: usize,
        max_bytes: usize,
    ) -> Result<()> {
        conn.execute(
            "INSERT OR REPLACE INTO note_versions(note_id, version, size, data) VALUES (?1, ?2, ?3, ?4)",
            params![
                note_id,
                v.version as i64,
                v.content.len() as i64,
                serde_json::to_string(v)?
            ],
        )?;
        let mut stmt = conn.prepare(
            "SELECT version, size FROM note_versions WHERE note_id = ?1 ORDER BY version DESC",
        )?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map([note_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        let (mut kept, mut bytes) = (0usize, 0usize);
        for (version, size) in rows {
            bytes += size.max(0) as usize;
            kept += 1;
            // The newest one always stays.
            if kept > 1 && (kept > max || bytes > max_bytes) {
                conn.execute(
                    "DELETE FROM note_versions WHERE note_id = ?1 AND version <= ?2",
                    params![note_id, version],
                )?;
                break;
            }
        }
        Ok(())
    }

    /// A note's kept versions, newest first.
    pub fn note_versions(&self, note_id: &str) -> Result<Vec<tessera_proto::NoteVersion>> {
        store_call!(self.note_versions(note_id));
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare("SELECT data FROM note_versions WHERE note_id = ?1 ORDER BY version DESC")?;
        let rows = stmt.query_map([note_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            if let Ok(v) = serde_json::from_str(&row?) {
                out.push(v);
            }
        }
        Ok(out)
    }

    /// Every note's text and every kept version's, one at a time (what the
    /// notes' pictures are still used by).
    pub fn each_note_text(&self, mut f: impl FnMut(&str)) -> Result<()> {
        store_call!(self.each_note_text(f));
        let conn = self.conn.lock();
        for sql in ["SELECT data FROM notes", "SELECT data FROM note_versions"] {
            let mut stmt = conn.prepare(sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let data: String = row.get(0)?;
                if let Ok(v) = serde_json::from_str::<NoteText>(&data) {
                    f(&v.content);
                }
            }
        }
        Ok(())
    }

    /// One kept version of a note; `None` for the newest.
    pub fn note_version(
        &self,
        note_id: &str,
        version: Option<u64>,
    ) -> Result<Option<tessera_proto::NoteVersion>> {
        store_call!(self.note_version(note_id, version));
        let conn = self.conn.lock();
        let row: Option<String> = match version {
            Some(v) => conn
                .query_row(
                    "SELECT data FROM note_versions WHERE note_id = ?1 AND version = ?2",
                    params![note_id, v as i64],
                    |r| r.get(0),
                )
                .optional()?,
            None => conn
                .query_row(
                    "SELECT data FROM note_versions WHERE note_id = ?1 ORDER BY version DESC LIMIT 1",
                    [note_id],
                    |r| r.get(0),
                )
                .optional()?,
        };
        Ok(row.and_then(|r| serde_json::from_str(&r).ok()))
    }

    // ---- usage ---------------------------------------------------------------

    /// Record one model response (never for private chats).
    pub fn record_usage(&self, r: &UsageRecord<'_>) -> Result<()> {
        store_call!(self.record_usage(r));
        if r.session_id.is_some_and(|s| self.is_private(s)) {
            return Ok(());
        }
        let u = r.usage;
        self.conn.lock().execute(
            "INSERT INTO usage(ts, session_id, provider, model, kind, input, output, cache_read, cache_write, cost, api_cost, fast) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                now_ms() as i64,
                r.session_id,
                r.model.provider,
                r.model.model,
                r.kind,
                u.input as i64,
                u.output as i64,
                u.cache_read as i64,
                u.cache_write as i64,
                u.cost_usd,
                r.api_cost,
                r.fast,
            ],
        )?;
        Ok(())
    }

    // ---- bots --------------------------------------------------------------

    /// Keep legacy profile access once, before the engine loads any bots.
    /// The marker and grants commit together, even on an empty install.
    pub(crate) fn migrate_profile_access(&self) -> Result<bool> {
        store_call!(self.migrate_profile_access());
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        if tx.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('profile_access', '1')",
            [],
        )? != 0
        {
            // Both flags default to true on older bot records. Never override
            // an explicit choice or change which profile directory is used.
            let granted = tx.execute(
                "UPDATE bots SET data = json_set(data, '$.knows_personal', json('true'))
                 WHERE json_extract(data, '$.knows_personal') IS NULL
                   AND (coalesce(json_extract(data, '$.own_memory'), 1) = 0
                     OR coalesce(json_extract(data, '$.share_user_profile'), 1) = 1)",
                [],
            )?;
            if granted > 0 {
                tx.execute(
                    "UPDATE meta SET value = 'kept' WHERE key = 'profile_access'",
                    [],
                )?;
            }
        }
        // Remember a real migration, not just the first start of an empty server.
        let kept = tx.query_row(
            "SELECT value = 'kept' FROM meta WHERE key = 'profile_access'",
            [],
            |row| row.get(0),
        )?;
        tx.commit()?;
        Ok(kept)
    }

    pub fn bots(&self) -> Result<Vec<tessera_proto::Bot>> {
        store_call!(self.bots());
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT data FROM bots")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        Ok(out)
    }

    pub fn put_bot(&self, bot: &tessera_proto::Bot) -> Result<()> {
        store_call!(self.put_bot(bot));
        self.conn.lock().execute(
            "INSERT INTO bots(id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = ?2",
            params![bot.id, serde_json::to_string(bot)?],
        )?;
        Ok(())
    }

    pub fn delete_bot(&self, id: &str) -> Result<bool> {
        store_call!(self.delete_bot(id));
        Ok(self
            .conn
            .lock()
            .execute("DELETE FROM bots WHERE id = ?1", [id])?
            > 0)
    }

    // ---- devices & pairing -------------------------------------------------

    /// Registers a device and returns (device_id, bearer token).
    pub fn add_device(&self, name: &str) -> Result<(String, String)> {
        store_call!(self.add_device(name));
        self.add_device_as(name, false)
    }

    /// Registers a device, or with `machine` a machine whose token can only
    /// serve as that machine; returns (device_id, bearer token).
    pub fn add_device_as(&self, name: &str, machine: bool) -> Result<(String, String)> {
        store_call!(self.add_device_as(name, machine));
        let id = new_id();
        let token = format!("tsr_{}", crate::util::random_token(32));
        self.conn.lock().execute(
            "INSERT INTO devices(id, name, token_hash, created_at, kind) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                id,
                name,
                sha256_hex(token.as_bytes()),
                now_ms() as i64,
                if machine { "machine" } else { "device" }
            ],
        )?;
        Ok((id, token))
    }

    pub fn add_voice_device(&self, name: &str, chat: &str) -> Result<(String, String)> {
        store_call!(self.add_voice_device(name, chat));
        let id = new_id();
        let token = format!("tsr_{}", crate::util::random_token(32));
        // Older binaries only know the unprefixed hash. Rolling back must not
        // make a narrow token usable as a full device.
        let hash = format!("voice:{}", sha256_hex(token.as_bytes()));
        self.conn.lock().execute(
            "INSERT INTO devices(id, name, token_hash, created_at, kind, voice_chat) VALUES (?1, ?2, ?3, ?4, 'voice', ?5)",
            params![id, name, hash, now_ms() as i64, chat],
        )?;
        Ok((id, token))
    }

    /// Registers a web browser with its key (its public half, an
    /// uncompressed P-256 point); returns (device_id, bearer token). The
    /// token alone isn't enough: the browser proves it holds the key each
    /// time it connects.
    pub fn add_browser(&self, name: &str, key: &[u8]) -> Result<(String, String)> {
        store_call!(self.add_browser(name, key));
        let id = new_id();
        let token = format!("tsr_{}", crate::util::random_token(32));
        self.conn.lock().execute(
            "INSERT INTO devices(id, name, token_hash, created_at, kind, device_key) VALUES (?1, ?2, ?3, ?4, 'browser', ?5)",
            params![id, name, sha256_hex(token.as_bytes()), now_ms() as i64, key],
        )?;
        Ok((id, token))
    }

    /// The paired web browsers' ids.
    pub fn browsers(&self) -> Result<Vec<String>> {
        store_call!(self.browsers());
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id FROM devices WHERE kind = 'browser'")?;
        let ids = stmt.query_map([], |r| r.get(0))?;
        Ok(ids.collect::<Result<Vec<_>, _>>()?)
    }

    /// Whether the device `id` is (still) paired; a web browser counts only
    /// while `browsers` may come in.
    pub fn lets_in(&self, id: &str, browsers: bool) -> Result<bool> {
        store_call!(self.lets_in(id, browsers));
        let n: i64 = self.conn.lock().query_row(
            "SELECT count(*) FROM devices WHERE id = ?1 AND (?2 OR kind != 'browser')",
            params![id, browsers],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    /// Resolves a bearer token to a device id, updating `last_seen`. Only
    /// full device logins count here (not machines', nor web browsers',
    /// which need their key too); see [`Store::login`].
    pub fn authenticate(&self, token: &str) -> Result<Option<String>> {
        store_call!(self.authenticate(token));
        Ok(self
            .login(token)?
            .filter(|l| !l.machine && l.browser_key.is_none() && l.voice_chat.is_none())
            .map(|l| l.device))
    }

    /// Resolves any login: a device's own token, or a machine login (a
    /// device paired as a machine, or a device's machine side). Updates
    /// `last_seen`.
    pub fn login(&self, token: &str) -> Result<Option<Login>> {
        store_call!(self.login(token));
        let conn = self.conn.lock();
        let hash = sha256_hex(token.as_bytes());
        type Found = (String, bool, Option<Vec<u8>>, Option<String>);
        let found: Option<Found> = conn
            .prepare_cached(
                "SELECT id, kind = 'machine', CASE WHEN kind = 'browser' THEN coalesce(device_key, x'') END, voice_chat \
                 FROM devices WHERE (token_hash = ?1 AND kind IN ('device', 'machine', 'browser') AND voice_chat IS NULL) \
                 OR (token_hash = ?2 AND kind = 'voice' AND voice_chat IS NOT NULL)",
            )?
            .query_row([&hash, &format!("voice:{hash}")], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?;
        let found = match found {
            Some(f) => Some(f),
            None => conn
                .query_row(
                    "SELECT id FROM devices WHERE machine_token_hash = ?1 AND kind = 'device'",
                    [&hash],
                    |r| Ok((r.get(0)?, true, None, None)),
                )
                .optional()?,
        };
        let Some((device, machine, browser_key, voice_chat)) = found else {
            return Ok(None);
        };
        let now = now_ms();
        let mut seen = self.seen.lock();
        let seen = seen.entry(device.clone()).or_default();
        seen.last = now;
        if now.abs_diff(seen.kept) >= SEEN_KEPT {
            Self::keep_seen(&conn, &device, seen)?;
        }
        Ok(Some(Login {
            device,
            machine,
            browser_key,
            voice_chat,
        }))
    }

    fn keep_seen(conn: &Connection, device: &str, seen: &mut Seen) -> Result<()> {
        conn.execute(
            "UPDATE devices SET last_seen = ?2 WHERE id = ?1",
            params![device, seen.last as i64],
        )?;
        seen.kept = seen.last;
        Ok(())
    }

    /// What the disk doesn't know yet of when each device was here (`login`).
    pub fn keep_all_seen(&self) -> Result<()> {
        store_call!(self.keep_all_seen());
        let conn = self.conn.lock();
        for (device, seen) in self.seen.lock().iter_mut() {
            if seen.last != seen.kept {
                Self::keep_seen(&conn, device, seen)?;
            }
        }
        Ok(())
    }

    /// A new machine login for device `id` (an ordinary device: the
    /// computer it runs on serves as a machine under its id). It replaces
    /// the one made before. `None` for an unknown device or a machine.
    pub fn machine_login(&self, id: &str) -> Result<Option<String>> {
        store_call!(self.machine_login(id));
        let token = format!("tsr_{}", crate::util::random_token(32));
        let n = self.conn.lock().execute(
            "UPDATE devices SET machine_token_hash = ?2 WHERE id = ?1 AND kind = 'device'",
            params![id, sha256_hex(token.as_bytes())],
        )?;
        Ok((n > 0).then_some(token))
    }

    pub fn devices(&self, current: Option<&str>) -> Result<Vec<DeviceInfo>> {
        store_call!(self.devices(current));
        Ok(self
            .device_rows(current)?
            .into_iter()
            .map(|(d, _)| d)
            .collect())
    }

    /// The devices with the computer key each reported (kept here: clients
    /// see only which devices share a computer, `DeviceInfo::computer`).
    /// `client` is what the device said, or `Machine` for one paired only
    /// as a machine, else `Unknown`.
    pub fn device_rows(&self, current: Option<&str>) -> Result<Vec<(DeviceInfo, Option<String>)>> {
        store_call!(self.device_rows(current));
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT d.id, d.name, d.created_at, d.last_seen, CASE WHEN d.kind = 'voice' THEN 0 ELSE coalesce(p.notify, 1) END, d.kind, d.client, d.computer, d.host, d.model, d.named, d.voice_chat, d.app_version, d.platform \
             FROM devices d LEFT JOIN device_prefs p ON p.device_id = d.id ORDER BY d.created_at, d.rowid",
        )?;
        let seen = self.seen.lock();
        let rows = stmt.query_map([], |r| {
            let id: String = r.get(0)?;
            let kind: String = r.get(5)?;
            let client = match r.get::<_, Option<String>>(6)? {
                _ if kind == "machine" => DeviceClient::Machine,
                _ if kind == "browser" => DeviceClient::Browser,
                Some(c) => serde_json::from_value(serde_json::Value::String(c)).unwrap_or_default(),
                None => DeviceClient::Unknown,
            };
            Ok((
                DeviceInfo {
                    current: current == Some(id.as_str()),
                    last_seen: match seen.get(&id) {
                        Some(seen) => Some(seen.last),
                        None => r.get::<_, Option<i64>>(3)?.map(|v| v as u64),
                    },
                    id,
                    name: r.get(1)?,
                    created_at: r.get::<_, i64>(2)? as u64,
                    notify: r.get::<_, i64>(4)? != 0,
                    online: false,
                    computer: None,
                    client,
                    host: r.get(8)?,
                    model: r.get(9)?,
                    version: r.get(12)?,
                    platform: r.get(13)?,
                    named: r.get::<_, i64>(10)? != 0,
                    browser: kind == "browser",
                    voice_chat: r.get(11)?,
                },
                r.get::<_, Option<String>>(7)?,
            ))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Keep what a device said about itself (`device_hello`, `node_hello`).
    /// `None` leaves a field as it was; the name is never touched. A device
    /// paired only as a machine stays one whatever it says. False for an
    /// unknown device.
    pub fn report_device(
        &self,
        id: &str,
        client: Option<DeviceClient>,
        computer: Option<&str>,
        host: Option<&str>,
        model: Option<&str>,
    ) -> Result<bool> {
        store_call!(self.report_device(id, client, computer, host, model));
        let client = client
            .filter(|c| !matches!(c, DeviceClient::Unknown | DeviceClient::Machine))
            .and_then(|c| serde_json::to_value(c).ok())
            .and_then(|v| v.as_str().map(str::to_string));
        let n = self.conn.lock().execute(
            "UPDATE devices SET client = coalesce(?2, client), computer = coalesce(?3, computer), \
             host = coalesce(?4, host), model = coalesce(?5, model) WHERE id = ?1",
            params![id, client, computer, host, model],
        )?;
        Ok(n > 0)
    }

    /// The version of the app a device runs, and its platform as releases
    /// name it. An app that says neither is an older one: what a newer one
    /// said before is no longer so.
    pub fn report_app(
        &self,
        id: &str,
        version: Option<&str>,
        platform: Option<&str>,
    ) -> Result<()> {
        store_call!(self.report_app(id, version, platform));
        self.conn.lock().execute(
            "UPDATE devices SET app_version = ?2, platform = ?3 WHERE id = ?1",
            params![id, version, platform],
        )?;
        Ok(())
    }

    /// Rename a device as the user asked; its name then stays as given.
    pub fn rename_device(&self, id: &str, name: &str) -> Result<bool> {
        store_call!(self.rename_device(id, name));
        let n = self.conn.lock().execute(
            "UPDATE devices SET name = ?2, named = 1 WHERE id = ?1",
            params![id, name],
        )?;
        Ok(n > 0)
    }

    /// The device also serves as a machine (`machine_login`): signing it
    /// out would turn that machine off too.
    pub fn has_machine_login(&self, id: &str) -> Result<bool> {
        store_call!(self.has_machine_login(id));
        let n: i64 = self.conn.lock().query_row(
            "SELECT count(*) FROM devices WHERE id = ?1 AND machine_token_hash IS NOT NULL",
            [id],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    pub fn revoke_device(&self, id: &str) -> Result<bool> {
        store_call!(self.revoke_device(id));
        let conn = self.conn.lock();
        self.seen.lock().remove(id);
        Ok(conn.execute("DELETE FROM devices WHERE id = ?1", [id])? > 0)
    }

    /// Retire same-name logins issued before `keep`. The kept device must
    /// still exist: delayed cleanup never revokes a newer issuance, even
    /// when both were made in the same millisecond. Local CLI setup only.
    pub fn retire_older_devices(&self, keep: &str) -> Result<usize> {
        store_call!(self.retire_older_devices(keep));
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        let kept: Option<(i64, String)> = tx
            .query_row(
                "SELECT rowid, name FROM devices WHERE id = ?1 AND kind = 'device'",
                [keep],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((row, name)) = kept else {
            // Don't include the argument: a mistaken caller might pass a
            // bearer token instead of the public device id.
            anyhow::bail!(
                "the kept local device login no longer exists; earlier logins were not retired"
            );
        };
        let retired = tx.execute(
            "DELETE FROM devices WHERE name = ?1 AND kind = 'device' AND rowid < ?2",
            params![name, row],
        )?;
        tx.commit()?;
        Ok(retired)
    }

    pub fn create_pairing_code(&self, ttl_ms: u64) -> Result<(String, u64)> {
        store_call!(self.create_pairing_code(ttl_ms));
        self.create_pairing_code_for(ttl_ms, None, None)
    }

    /// A code for a voice device of `chat`, or for a new device. `device`
    /// asked for it (`None`: this server itself) and takes it along when it
    /// is revoked.
    pub fn create_pairing_code_for(
        &self,
        ttl_ms: u64,
        chat: Option<&str>,
        device: Option<&str>,
    ) -> Result<(String, u64)> {
        store_call!(self.create_pairing_code_for(ttl_ms, chat, device));
        // 8 digits in two groups: easy to type on a phone, 10^8 space, single use,
        // short-lived and rate-limited by the server.
        let code = format!(
            "{:04}-{:04}",
            rand::random_range(0..10000),
            rand::random_range(0..10000)
        );
        let expires = now_ms() + ttl_ms;
        let conn = self.conn.lock();
        // One code at a time: encrypted pairing needs to know which code a
        // device is using without being told it.
        let tx = conn.unchecked_transaction()?;
        tx.execute("DELETE FROM pairing_codes", [])?;
        tx.execute("DELETE FROM voice_pairing_codes", [])?;
        // Old servers only read the ordinary table, so they cannot redeem
        // a narrow invitation as a full login during a rollback.
        if let Some(chat) = chat {
            tx.execute(
                "INSERT INTO voice_pairing_codes(code, expires_at, voice_chat, device) VALUES (?1, ?2, ?3, ?4)",
                params![code, expires as i64, chat, device],
            )?;
        } else {
            tx.execute(
                "INSERT INTO pairing_codes(code, expires_at, device) VALUES (?1, ?2, ?3)",
                params![code, expires as i64, device],
            )?;
        }
        tx.commit()?;
        Ok((code, expires))
    }

    /// The current, unexpired pairing code (if any).
    pub fn active_pairing_code(&self) -> Result<Option<String>> {
        store_call!(self.active_pairing_code());
        let conn = self.conn.lock();
        Ok(conn
            .query_row("SELECT code FROM (SELECT code, expires_at FROM pairing_codes UNION ALL SELECT 'voice:' || code, expires_at FROM voice_pairing_codes) WHERE expires_at >= ?1 ORDER BY expires_at DESC LIMIT 1", [now_ms() as i64], |r| r.get(0))
            .optional()?)
    }

    /// Consumes a pairing code; true when it was valid.
    pub fn consume_pairing_code(&self, code: &str) -> Result<bool> {
        store_call!(self.consume_pairing_code(code));
        let normalized: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
        if normalized.len() != 8 {
            return Ok(false);
        }
        let code = format!("{}-{}", &normalized[..4], &normalized[4..]);
        let conn = self.conn.lock();
        let n = conn.execute(
            "DELETE FROM pairing_codes WHERE code = ?1 AND expires_at >= ?2",
            params![code, now_ms() as i64],
        )?;
        Ok(n > 0)
    }

    /// Encrypted pairing only. Consume the exact row used in the exchange, and
    /// take the chat binding from that row, never from the pairing client.
    pub fn consume_voice_pairing_code(&self, stored_code: &str) -> Result<Option<String>> {
        store_call!(self.consume_voice_pairing_code(stored_code));
        let Some(code) = stored_code.strip_prefix("voice:") else {
            return Ok(None);
        };
        Ok(self.conn.lock().query_row(
            "DELETE FROM voice_pairing_codes WHERE code = ?1 AND expires_at >= ?2 RETURNING voice_chat",
            params![code, now_ms() as i64],
            |r| r.get(0),
        ).optional()?)
    }

    // ---- key/value ---------------------------------------------------------

    pub fn kv_get(&self, key: &str) -> Result<Option<String>> {
        store_call!(self.kv_get(key));
        let conn = self.conn.lock();
        Ok(conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn kv_set(&self, key: &str, value: &str) -> Result<()> {
        store_call!(self.kv_set(key, value));
        self.conn
            .lock()
            .execute("INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", [key, value])?;
        Ok(())
    }

    /// Read and replace a key as one transaction, including across connections.
    pub(crate) fn kv_update(
        &self,
        key: &str,
        update: impl FnOnce(Option<String>) -> Result<String>,
    ) -> Result<()> {
        store_call!(self.kv_update(key, update));
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let old = tx
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?;
        let value = update(old)?;
        tx.execute("INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", params![key, value])?;
        tx.commit()?;
        Ok(())
    }

    /// Initialize once, returning the persisted winner even if another
    /// connection inserted its value meanwhile. A failed write returns no value.
    pub(crate) fn kv_get_or_insert(&self, key: &str, value: &str) -> Result<String> {
        store_call!(self.kv_get_or_insert(key, value));
        let conn = self.conn.lock();
        if let Some(saved) = conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?
        {
            return Ok(saved);
        }
        conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING",
            [key, value],
        )?;
        Ok(conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))?)
    }
}

/// A file's content before a tool changed it (see [`Store::snapshot_file`]).
#[derive(Debug, Clone)]
pub struct FileSnapshot {
    pub id: i64,
    pub session_id: String,
    pub seq: u64,
    pub path: String,
    /// `None`: the file did not exist.
    pub content: Option<Vec<u8>>,
    /// [`file_hash`] of the file right after the tool ran (`None` for
    /// snapshots older than this record).
    pub after_hash: Option<String>,
}

// Keep the on-disk shape of existing entry bodies. The optional correlation
// ID shares the same JSON row, so appending and removing the queue stay atomic.
fn encode_entry_body(entry: &Entry) -> Result<String> {
    #[derive(Serialize)]
    struct WithId<'a> {
        client_id: &'a str,
        #[serde(flatten)]
        body: &'a EntryBody,
    }
    Ok(match &entry.client_id {
        Some(id) => serde_json::to_string(&WithId {
            client_id: id,
            body: &entry.body,
        })?,
        None => serde_json::to_string(&entry.body)?,
    })
}

fn decode_entry(seq: u64, ts: u64, json: &str) -> Result<Entry> {
    #[derive(Deserialize)]
    struct WithId {
        #[serde(default)]
        client_id: Option<String>,
        #[serde(flatten)]
        body: EntryBody,
    }
    // Only our encoder adds this leading field. Keep existing history reads
    // on the direct path rather than buffering every body for `flatten`.
    let (client_id, body) = if json.starts_with("{\"client_id\":") {
        let WithId { client_id, body } = serde_json::from_str(json)?;
        (client_id, body)
    } else {
        (None, serde_json::from_str(json)?)
    };
    Ok(Entry {
        seq,
        ts,
        body,
        client_id,
    })
}

fn kind_name(body: &EntryBody) -> &'static str {
    match body {
        EntryBody::User { .. } => "user",
        EntryBody::Assistant { .. } => "assistant",
        EntryBody::ToolResult { .. } => "tool_result",
        EntryBody::Compaction { .. } => "compaction",
        EntryBody::Notice { .. } => "notice",
    }
}

/// A session on its way to the disk.
struct Saved {
    id: String,
    revision: u64,
    info: String,
    /// The same without the task ledger: all the lists read.
    summary: String,
    state: String,
    /// What the lists go by: last used, archived, pinned, and its kind. And
    /// whether a start has something to do for it.
    place: (i64, bool, bool, Option<String>, Option<bool>),
}

impl Saved {
    fn of(mut info: SessionInfo, internal: &SessionInternal, revision: u64) -> Result<Self> {
        // (Never the summary that stood there: by that the triggers know an
        // older Tessera.)
        info.revision = revision;
        let state = serde_json::to_string(internal)?;
        let kind = serde_json::to_value(info.kind)?;
        let place = (
            info.updated_at as i64,
            info.archived,
            info.pinned,
            kind.as_str().map(str::to_owned),
            Some(crate::engine::awake(&info, internal)),
        );
        let id = info.id.clone();
        let (whole, summary) = whole_and_summary(info)?;
        Ok(Self {
            id,
            revision,
            info: whole,
            summary,
            state,
            place,
        })
    }
}

fn whole_and_summary(mut info: SessionInfo) -> Result<(String, String)> {
    let whole = serde_json::to_string(&info)?;
    let summary = match info.task.take() {
        Some(_) => serde_json::to_string(&info)?,
        None => whole.clone(),
    };
    Ok((whole, summary))
}

/// The row of a chat: its info, its state, and the state's revision.
fn read_chat(
    (info, state, revision): (String, String, u64),
) -> Result<(SessionInfo, SessionInternal)> {
    let mut state: SessionInternal = serde_json::from_str(&state).unwrap_or_default();
    state.revision = revision;
    let mut info: SessionInfo = serde_json::from_str(&info)?;
    info.revision = revision;
    Ok((info, state))
}

/// A row this long may not fit on a page of the database with others.
const FITTED: usize = 2048;

/// `json` with spaces at its end, as long as what it takes the place of (`old`
/// bytes) or with room for the next ones. SQLite writes a value of the same
/// length over the old one, and only those of its pages that differ: of a
/// prompt of 40 KB and what a step changes behind it, the last.
fn fit(mut json: String, old: usize) -> String {
    let room = (json.len() / 4).clamp(256, 1024);
    let size = match (json.len()..json.len() + 4 * room).contains(&old) {
        true => old,
        false => (json.len() + room / 2).next_multiple_of(room),
    };
    json.extend(std::iter::repeat_n(' ', size - json.len()));
    json
}

/// The same for a row of its own: a short one is on a page with others, which
/// is written anyway.
fn fitted(json: String, old: usize) -> String {
    match json.len() {
        0..FITTED => json,
        _ => fit(json, old),
    }
}

/// Which commands of a chat run is known while they do, never from the disk.
fn forget_live(info: &mut SessionInfo) {
    info.background_jobs = None;
    info.commands.clear();
    info.stoppable.clear();
}

/// Text indexed for search. Tool results are indexed (truncated) so the agent
/// can recall earlier outputs after compaction.
fn searchable_text(body: &EntryBody) -> String {
    use tessera_proto::AssistantPart;
    if crate::tools::meta::is_protocol_body(body) {
        return String::new();
    }
    match body {
        EntryBody::User { content, .. } => {
            let mut text = tessera_proto::plain_text(content);
            // A pasted picture has no note of its own.
            if !text.contains("[Attached image")
                && content
                    .iter()
                    .any(|p| matches!(p, ContentPart::Image { .. }))
            {
                text.push_str("\n[Attached image]");
            }
            text
        }
        EntryBody::Assistant { content, .. } => content
            .iter()
            .map(|p| match p {
                AssistantPart::Text { text } => text.clone(),
                AssistantPart::ToolCall {
                    name, arguments, ..
                } => {
                    format!(
                        "{name} {}",
                        crate::util::truncate(&arguments.to_string(), 2000)
                    )
                }
                AssistantPart::Thinking { .. } => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        EntryBody::ToolResult { tool, content, .. } => {
            format!(
                "{tool}: {}",
                crate::util::truncate(&tessera_proto::plain_text(content), 8000)
            )
        }
        EntryBody::Compaction { summary, .. } => summary.clone(),
        EntryBody::Notice { text, .. } => text.clone(),
    }
}

pub fn not_found(what: &str, id: &str) -> anyhow::Error {
    anyhow!("{what} `{id}` not found")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tessera_proto::*;
    include!("store/history_tests.rs");
    include!("store/pictures_tests.rs");
    include!("store/session_page_tests.rs");
    include!("store/launch_perf_test.rs");
    include!("store/search_tests.rs");
    include!("store/save_tests.rs");

    #[test]
    fn profile_access_migration_respects_separate_profiles_and_explicit_choices() {
        let s = Store::in_memory().unwrap();
        s.conn
            .lock()
            .execute_batch(
                r#"
            INSERT INTO bots VALUES
              ('defaults', '{}'),
              ('shared_notes', '{"own_memory":false,"share_user_profile":false}'),
              ('separate', '{"own_memory":true,"share_user_profile":false}'),
              ('off', '{"knows_personal":false}');
        "#,
            )
            .unwrap();
        s.migrate_profile_access().unwrap();
        let grant = |id: &str| -> Option<bool> {
            s.conn
                .lock()
                .query_row(
                    "SELECT json_extract(data,'$.knows_personal') FROM bots WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .unwrap()
        };
        assert_eq!(grant("defaults"), Some(true));
        assert_eq!(grant("shared_notes"), Some(true));
        assert_eq!(grant("separate"), None);
        assert_eq!(grant("off"), Some(false));
    }

    #[test]
    fn search_tries_all_prefixes_before_any_and_keeps_the_scope() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        for (id, text) in [("both", "blueberry muffins"), ("one", "blueberry pie")] {
            s.put_session(&info(id), &SessionInternal::default())
                .unwrap();
            s.append(id, said(text)).unwrap();
        }
        let hits = s.search("blue muff", None, 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "both");
        let hits = s.search("blue muff", Some("one"), 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "one");
        assert_eq!(s.search("blue apricot", None, 10).unwrap().len(), 2);
    }

    #[test]
    fn a_search_waits_for_its_turn_and_then_has_its_whole_time() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        s.put_session(&info("test"), &SessionInternal::default())
            .unwrap();
        s.append("test", said("blueberry muffins")).unwrap();
        // The search's thread is kept from it for longer than a search may
        // look, as by a step of cleaning on a slow disk.
        let s = &s;
        let (locked, is_locked) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _busy = s.search.snapshot().unwrap();
                locked.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(1600));
            });
            is_locked.recv().unwrap();
            // (More at once than the queue holds.)
            let all: Vec<_> = (0..5)
                .map(|_| scope.spawn(|| s.find_chats("blueberry", 10).unwrap().len()))
                .collect();
            for one in all {
                assert_eq!(one.join().unwrap(), 1);
            }
        });
    }

    #[test]
    fn search_uses_the_wal_snapshot_even_while_a_write_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        s.put_session(&info("test"), &SessionInternal::default())
            .unwrap();
        s.append("test", said("blueberry muffins")).unwrap();
        assert_eq!(s.search("blue", None, 10).unwrap().len(), 1);
        let conn = s.conn.lock();
        let tx = conn.unchecked_transaction().unwrap();
        tx.execute("DELETE FROM entries", []).unwrap();
        let result = s.recall_search("blue", None, None, 10).unwrap();
        assert!(!result.cut_short && !result.catching_up);
        assert_eq!(result.hits.len(), 1);
        tx.rollback().unwrap();
    }

    #[test]
    fn board_lists_follow_what_an_older_tessera_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let row = |title: &str, body: usize| {
            serde_json::json!({"id": "wb_1", "session_id": "s", "title": title, "version": 1,
                "created_at": 1, "updated_at": 1,
                "content": {"type": "markdown", "markdown": "é".repeat(body)}})
            .to_string()
        };
        {
            // A database from before `board_info`.
            let store = Store::open(&path).unwrap();
            let conn = store.conn.lock();
            conn.execute_batch(
                "DROP TRIGGER board_info_added; DROP TRIGGER board_info_changed; DROP VIEW board_heads;
                 DROP TABLE board_info;
                 INSERT INTO sessions(id, info, internal, updated_at) VALUES ('s', '{}', '{}', 0);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO boards(id, session_id, data) VALUES ('wb_1', 's', ?1), ('wb_bad', 's', 'not json')",
                [row("Old", 40_000)],
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let refs = store.board_refs(Some("s")).unwrap();
        assert_eq!((refs.len(), refs[0].title.as_str()), (1, "Old"));
        assert!(refs[0].content_ref);
        // An older Tessera, back on this database, knows only `boards`.
        store
            .conn
            .lock()
            .execute(
                "UPDATE boards SET data = ?1 WHERE id = 'wb_1'",
                [row("New", 3)],
            )
            .unwrap();
        let b = store.board_ref("wb_1").unwrap().unwrap();
        assert_eq!(b.title, "New");
        assert!(!b.content_ref, "a small body is all there");
        assert_eq!(store.board("wb_1").unwrap().unwrap(), b);
        assert!(store.delete_board("wb_1").unwrap());
        assert!(store.board_refs(None).unwrap().is_empty());
    }

    #[test]
    fn a_person_finds_chats_by_what_was_said_in_them() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        let internal = SessionInternal::default();
        let reply = |parts: Vec<AssistantPart>| EntryBody::Assistant {
            content: parts,
            model: info("x").model,
            usage: Usage::default(),
            stop: StopReason::Stop,
            error: None,
            author: None,
        };
        let words = |t: &str| AssistantPart::Text { text: t.into() };
        let call = |command: &str| AssistantPart::ToolCall {
            id: "c1".into(),
            name: "bash".into(),
            arguments: serde_json::json!({ "command": command }),
        };
        let printed = |t: &str| EntryBody::ToolResult {
            call_id: "c1".into(),
            tool: "bash".into(),
            content: vec![ContentPart::text(t)],
            is_error: false,
            artifact: None,
            details: None,
        };
        for id in ["garden", "old", "build", "helper"] {
            let mut i = info(id);
            i.archived = id == "old";
            if id == "helper" {
                i.kind = SessionKind::Subagent;
            }
            s.put_session(&i, &internal).unwrap();
        }
        s.append("old", said("Is a drip hose any good?")).unwrap();
        s.append(
            "garden",
            said("Water the **drip hose** twice.\nAnd the beans."),
        )
        .unwrap();
        let long = format!(
            "{} The drip hose leaks at the tap. {}",
            "Before it. ".repeat(40),
            "After. ".repeat(80)
        );
        s.append("garden", reply(vec![words(&long), call("echo drip hose")]))
            .unwrap();
        s.append("build", reply(vec![call("grep 'drip hose' notes.txt")]))
            .unwrap();
        s.append("build", printed("notes.txt: drip hose, 12 m"))
            .unwrap();
        s.append("helper", reply(vec![words("Read about the drip hose.")]))
            .unwrap();

        // One hit for a chat, the newest first. Neither the call nor what it
        // printed is there while somebody said the words.
        let hits = s.find_chats("drip hose", 10).unwrap();
        let ids: Vec<_> = hits.iter().map(|h| h.session_id.as_str()).collect();
        assert_eq!(ids, ["garden", "old"]);
        assert_eq!((hits[0].seq, hits[0].count), (2, Some(2)));
        assert_eq!(
            hits[0].snippet.split(" After").next().unwrap(),
            "The «drip» «hose» leaks at the tap."
        );
        assert!(hits[0].snippet.ends_with('…') && hits[0].snippet.len() < 260);
        assert_eq!(hits[1].snippet, "Is a «drip» «hose» any good?");
        assert!(hits[1].archived && !hits[0].archived && !hits[0].output);
        assert!(hits.iter().all(|h| h.ts.is_some_and(|t| t > 0)));
        // One line, and all the words before some of them.
        let hits = s.find_chats("drip beans", 10).unwrap();
        assert_eq!(hits[0].session_id, "garden");
        assert_eq!(hits[0].snippet, "Water the **«drip» hose** twice.");
        let hits = s.find_chats("good beans", 10).unwrap();
        assert_eq!(hits.len(), 2, "neither message has both");
        assert!(hits.iter().all(|h| h.partial));
        // Only a command printed it, only a helper wrote it: better than nothing.
        for (query, id) in [("12", "build"), ("about", "helper")] {
            let hits = s.find_chats(query, 10).unwrap();
            assert_eq!(hits.len(), 1, "{query}");
            assert!(hits[0].output && hits[0].session_id == id, "{query}");
        }
        assert!(s.find_chats("grep", 10).unwrap().is_empty(), "a call");
        assert!(s.find_chats("d", 10).unwrap().is_empty());
        // Nor what the server wrote; a goal is found by the person's words.
        let note = |author: &str, t: &str| EntryBody::User {
            content: vec![ContentPart::text(t)],
            author: Some(author.into()),
        };
        for (author, text) in [
            ("harness", "[Harness restarted] Ask before you publish."),
            ("job-wake", "[Background wake] publish: done"),
            (
                "goal",
                "[The user set the goal for this session]\nGrow better tomatoes",
            ),
        ] {
            s.append("build", note(author, text)).unwrap();
        }
        for query in ["publish", "session"] {
            assert!(s.find_chats(query, 10).unwrap().is_empty(), "{query}");
        }
        let hits = s.find_chats("tomatoes", 10).unwrap();
        assert_eq!(hits[0].snippet, "Grow better «tomatoes»");
        // Agents recall everything, as before.
        assert_eq!(s.search("drip hose", None, 10).unwrap().len(), 6);
    }

    #[test]
    fn a_number_beside_a_word_says_which_one() {
        let s = Store::in_memory().unwrap();
        s.put_session(&info("beds"), &SessionInternal::default())
            .unwrap();
        for week in [5, 12, 15, 50] {
            let text = format!("In week {week} the seedlings stay inside.");
            s.append("beds", said(&text)).unwrap();
        }
        let hits = s.find_chats("week 5", 10).unwrap();
        assert_eq!((hits.len(), hits[0].count), (1, Some(1)));
        assert_eq!(hits[0].snippet, "In «week» «5» the seedlings stay inside.");
        // None has it: what has the word, and it says so.
        let hits = s.find_chats("week 7", 10).unwrap();
        assert_eq!((hits[0].count, hits[0].partial), (Some(4), true));
        assert_eq!(s.find_chats("7", 10).unwrap(), []);
        // The 5 of something else is no fifth week.
        let mut other = info("trip");
        other.title = "Five days, 5 people".into();
        s.put_session(&other, &SessionInternal::default()).unwrap();
        s.append("trip", said("We leave in week 50.")).unwrap();
        s.append("trip", said("Bring 5 tents.")).unwrap();
        let hits = s.find_chats("week 5", 10).unwrap();
        assert_eq!((hits.len(), hits[0].session_id.as_str()), (1, "beds"));
        let hits = s.find_chats("tents week 5", 10).unwrap();
        assert!(hits.iter().all(|h| h.partial));
    }

    /// What a person's search finds: the chats, and whether these have only
    /// some of the words.
    fn found(s: &Store, query: &str) -> Vec<(String, bool)> {
        let hits = s.find_chats(query, 10).unwrap();
        hits.into_iter()
            .map(|h| (h.session_id, h.partial))
            .collect()
    }

    #[test]
    fn what_has_only_some_of_the_words_comes_when_nothing_has_them_all() {
        let s = Store::in_memory().unwrap();
        let chat = |id: &str, title: &str, words: &[&str]| {
            let mut chat = info(id);
            chat.title = title.into();
            s.put_session(&chat, &SessionInternal::default()).unwrap();
            for text in words {
                s.append(id, said(text)).unwrap();
                // (The newest first: not two in the same moment.)
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        };
        chat(
            "beds",
            "Upper bed",
            &["The soil is dry.", "Something broke while watering."],
        );
        chat(
            "trip",
            "A day out",
            &["We spent 40 so far.", "Tents are packed."],
        );
        chat(
            "sofa",
            "The sofa",
            &["It is far away, and so is the watering can."],
        );
        let some = |ids: &[&str]| -> Vec<(String, bool)> {
            ids.iter().map(|id| (id.to_string(), true)).collect()
        };
        let all = |id: &str| vec![(id.to_string(), false)];
        assert_eq!(found(&s, "watering xyzzy"), some(&["sofa", "beds"]));
        // One message has them all: no other chat has a place beside it.
        assert_eq!(found(&s, "spent so far"), all("trip"));
        // Neither message has them all, the chat has. Its name counts too.
        assert_eq!(found(&s, "spent tents"), all("trip"));
        assert_eq!(found(&s, "watering soil"), all("beds"));
        assert_eq!(found(&s, "upper soil"), all("beds"));
        // A short word is only itself among some of them: not what begins with it.
        assert_eq!(found(&s, "so xyzzy"), some(&["sofa", "trip"]));
        assert_eq!(found(&s, "som xyzzy"), []);
        // The one with the rarest of the words first, then with the next.
        assert_eq!(
            found(&s, "far spent watering xyzzy"),
            some(&["trip", "sofa", "beds"])
        );
        assert_eq!(
            found(&s, "watering packed xyzzy"),
            some(&["trip", "sofa", "beds"])
        );
        let hits = s.find_chats("far watering xyzzy", 10).unwrap();
        assert_eq!(
            hits[0].snippet,
            "It is «far» away, and so is the «watering» can."
        );
        for query in ["xyzzy", "xyzzy plugh", "so", "5 xyzzy"] {
            let partial = found(&s, query).iter().any(|(_, partial)| *partial);
            assert!(!partial, "{query}: nothing, or all of it");
        }
        // An agent still gets what has any of them, the best first.
        assert_eq!(s.search("watering xyzzy", None, 10).unwrap().len(), 2);
        assert_eq!(s.search("so xyzzy", None, 10).unwrap().len(), 4);
    }

    #[test]
    fn a_rare_word_is_not_lost_behind_the_newest_with_a_frequent_one() {
        let s = Store::in_memory().unwrap();
        for id in ["king", "garden"] {
            s.put_session(&info(id), &SessionInternal::default())
                .unwrap();
        }
        s.append("king", said("Xerxes stayed for a week.")).unwrap();
        for day in 1..=2100 {
            s.append("garden", said(&format!("Day {day} in the garden.")))
                .unwrap();
        }
        while search::indexed_through(&s.conn.lock()).unwrap() != 2101 {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        for query in ["garden xerxes", "where in the garden is xerxes"] {
            let both = ["king", "garden"].map(|id| (id.to_string(), true));
            assert_eq!(found(&s, query), both, "{query}");
        }
    }

    #[test]
    fn a_question_begins_with_the_chat_it_is_about() {
        let s = Store::in_memory().unwrap();
        for (id, texts) in [
            (
                "compost",
                "The compost smells. | Turn the compost. | It is dry.",
            ),
            (
                "fence",
                "What did we decide about the fence? | What about larch? | About half is done, what now?",
            ),
        ] {
            s.put_session(&info(id), &SessionInternal::default())
                .unwrap();
            for text in texts.split(" | ") {
                s.append(id, said(text)).unwrap();
            }
        }
        // The other chat has more of the words, and "did" is rarer than what is asked about.
        assert_eq!(
            found(&s, "what did we say about the compost"),
            ["compost", "fence"].map(|id| (id.to_string(), true))
        );
    }

    #[test]
    fn a_word_is_found_however_it_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        for (nth, (written, typed, line)) in [
            (
                "Das Rüstzeug liegt im Keller.",
                "ruestzeug",
                "Das «Rüstzeug» liegt im Keller.",
            ),
            ("Der Kuerbis ist reif.", "Kürbis", "Der «Kuerbis» ist reif."),
            (
                "Die Brücke ist gesperrt.",
                "brucke",
                "Die «Brücke» ist gesperrt.",
            ),
            (
                "In der Goethestraße 5.",
                "goethestrasse",
                "In der «Goethestraße» 5.",
            ),
            (
                "Die Schlossallee im Norden.",
                "Schloßallee",
                "Die «Schlossallee» im Norden.",
            ),
            ("GRÖSSE UND GEWICHT", "größe", "«GRÖSSE» UND GEWICHT"),
            (
                "Über den Zaun gießen.",
                "ueber giessen",
                "«Über» den Zaun «gießen».",
            ),
            (
                "Die A\u{308}pfel sind da.",
                "Äpfel",
                "Die «A\u{308}pfel» sind da.",
            ),
            ("Le café est fermé.", "cafe ferme", "Le «café» est «fermé»."),
            (
                "Wir fahren über İzmir.",
                "izmir",
                "Wir fahren über «İzmir».",
            ),
            ("पौधा सूख गया", "पौधा", "«पौध»ा सूख गया"),
        ]
        .into_iter()
        .enumerate()
        {
            let id = format!("chat{nth}");
            s.put_session(&info(&id), &SessionInternal::default())
                .unwrap();
            s.append(&id, said(written)).unwrap();
            let hits = s.find_chats(typed, 10).unwrap();
            let hits: Vec<_> = hits.iter().map(|h| (&h.session_id, &h.snippet)).collect();
            assert_eq!(hits, [(&id, &line.to_string())], "{typed}");
        }
        // An agent finds what the index can tell.
        for typed in ["Kürbis", "goethestrasse", "Schloßallee", "größe"] {
            assert_eq!(s.search(typed, None, 10).unwrap().len(), 1, "{typed}");
        }
        // It can't tell ü from u, a person can: "fuer" is no "further".
        s.append("chat0", said("The further one, a fury of furniture."))
            .unwrap();
        assert_eq!(found(&s, "fuer"), []);
        s.append("chat1", said("Das ist fuer dich.")).unwrap();
        s.append("chat2", said("Das ist Für dich.")).unwrap();
        let mut both = found(&s, "fuer");
        both.sort();
        let both: Vec<_> = both.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(both, ["chat1", "chat2"]);
    }

    #[test]
    fn a_search_for_odd_signs_finds_nothing_or_something_but_never_fails() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        s.put_session(&info("a"), &SessionInternal::default())
            .unwrap();
        s.append("a", said("A line about \"apples\" and week-5, 3.5 m."))
            .unwrap();
        let long = "ä".repeat(3000) + " apples";
        for query in [
            "\"",
            "*",
            "(",
            ")",
            "'",
            "\\",
            "a\" OR \"b",
            "NEAR(apples)",
            "NOT",
            "AND OR",
            "-",
            "--",
            "_",
            "week-",
            "-5",
            "week -5",
            "^apples",
            "text:apples",
            "{apples}",
            "apples*",
            "«apples»",
            "\u{0}",
            "\u{1}apples\u{2}",
            "\u{308}",
            "u\u{308}",
            "ẞ",
            "İ",
            "ss",
            "ae",
            "🍎",
            "🍎 apples",
            "3.5",
            "3,5",
            "%",
            "?1",
            ";",
            "aeoeuess aeoeuess",
            &"many words ".repeat(20),
            &long,
        ] {
            for found in [
                s.find_chats(query, 10).map(|_| ()),
                s.search(query, None, 10).map(|_| ()),
                s.find_shared(query, 10).map(|_| ()),
                s.find_notes(query).map(|_| ()),
            ] {
                assert!(found.is_ok(), "{query}: {found:?}");
            }
        }
        for query in [
            "\"apples\"",
            "(apples",
            "apples*",
            "«apples»",
            "week -5",
            "3.5",
            "🍎 apples",
        ] {
            assert_eq!(found(&s, query), [("a".into(), false)], "{query}");
        }
    }

    /// What a search shows is what somebody reads in the chat: not the code of
    /// a drawing, not the note about a file, not the data a tool gave.
    #[test]
    fn a_search_shows_no_insides_of_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        for id in ["beds", "build"] {
            s.put_session(&info(id), &SessionInternal::default())
                .unwrap();
        }
        let answer = |text: &str| EntryBody::Assistant {
            content: vec![AssistantPart::Text { text: text.into() }],
            model: info("x").model,
            usage: Usage::default(),
            stop: StopReason::Stop,
            error: None,
            author: None,
        };
        let printed = |t: &str| EntryBody::ToolResult {
            call_id: "c1".into(),
            tool: "bash".into(),
            content: vec![ContentPart::text(t)],
            is_error: false,
            artifact: None,
            details: None,
        };
        s.append(
            "beds",
            answer("Harvest by month.\n\n```chart\n{\"type\":\"bar\",\"title\":\"Tomatoes\",\"data\":[22,18]}\n```\n\nJuly was best."),
        )
        .unwrap();
        s.append(
            "beds",
            said("[Attached file: seeds.csv · 773 B · saved at /tmp/uploads/a1b2c/seeds.csv]"),
        )
        .unwrap();
        s.append("build", printed(r#"{"kind":"visual","data":[22,18,35]}"#))
            .unwrap();
        s.append("build", printed("Built 45 parts in 90 s"))
            .unwrap();
        for query in ["tomatoes", "bar", "seeds", "uploads", "773", "35"] {
            assert_eq!(s.find_chats(query, 10).unwrap(), [], "{query}");
        }
        // A line that is mostly signs only where nothing else has the word.
        let error = "AssertionError [ERR_ASSERTION]: '3/9' == '3/8'";
        s.append("build", printed(&format!("{error}\n  at TestContext.run")))
            .unwrap();
        let hits = s.find_chats("AssertionError", 10).unwrap();
        assert_eq!(
            hits[0].snippet,
            "«AssertionError» [ERR_ASSERTION]: '3/9' == '3/8'"
        );
        assert!(hits[0].output);
        s.append("beds", printed("AssertionError in the last test"))
            .unwrap();
        let hits = s.find_chats("AssertionError", 10).unwrap();
        assert_eq!((hits.len(), hits[0].session_id.as_str()), (1, "beds"));
        // The words around the drawing are the chat's.
        for (query, snippet) in [
            ("harvest", "«Harvest» by month."),
            ("july", "«July» was best."),
            ("parts", "Built 45 «parts» in 90 s"),
        ] {
            let hits = s.find_chats(query, 10).unwrap();
            assert_eq!(hits[0].snippet, snippet);
        }
        // A fence that is only code is part of what was said.
        s.append("beds", answer("Run this:\n```sh\nwater --bed 3\n```"))
            .unwrap();
        assert_eq!(
            s.find_chats("water", 10).unwrap()[0].snippet,
            "«water» --bed 3"
        );
    }

    #[test]
    fn pictures_and_files_are_found_by_what_was_written_with_them() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("history.db")).unwrap();
        let mut chat = info("beds");
        chat.title = "Upper bed".into();
        s.put_session(&chat, &SessionInternal::default()).unwrap();
        let place = |name: &str| dir.path().join(name).display().to_string();
        let offer = |name: &str, mime: &str, at: u64| {
            std::fs::write(dir.path().join(name), "x").unwrap();
            let file = serde_json::json!({
                "id": name, "name": name, "mime": mime, "size": 1, "created_at": at,
                "session_id": "beds", "source": "upload", "path": place(name),
            });
            let file: SharedFile = serde_json::from_value(file).unwrap();
            s.add_shared_file(&file, false).unwrap();
        };
        offer("IMG_2034.jpg", "image/jpeg", 1);
        offer("walk.mp4", "video/mp4", 2);
        offer("seeds.csv", "text/csv", 3);
        offer("lost.png", "image/png", 4);
        std::fs::remove_file(dir.path().join("lost.png")).unwrap();
        s.append(
            "beds",
            EntryBody::User {
                content: vec![
                    ContentPart::text("Is this **mildew**?"),
                    ContentPart::text(format!(
                        "[Attached image: IMG_2034.jpg · 1 B · saved at {}]",
                        place("IMG_2034.jpg")
                    )),
                ],
                author: None,
            },
        )
        .unwrap();
        // (The index follows a moment later. This search waits for it.)
        s.find_chats("mildew", 1).unwrap();
        let found = |query: &str| {
            let hits = s.find_shared(query, 10).unwrap();
            let line = |h: FileHit| (h.file.name, h.said, h.seq);
            hits.into_iter().map(line).collect::<Vec<_>>()
        };
        let photo = || ("IMG_2034.jpg".into(), "Is this mildew?".into(), Some(1));
        let video = || ("walk.mp4".into(), String::new(), None);
        let table = || ("seeds.csv".into(), String::new(), None);
        // By the words that came with it, by its name, and by what it is.
        for query in [
            "mildew",
            "img_2034",
            "photo",
            "Photos",
            "pictures",
            "photo mildew",
        ] {
            assert_eq!(found(query), [photo()], "{query}");
        }
        assert_eq!(found("mildew img"), [photo()], "said and in its name");
        assert_eq!(found("video"), [video()]);
        assert_eq!(found("files"), [table(), video(), photo()]);
        // Where it is kept is nothing anybody said.
        let folder = dir.path().file_name().unwrap().to_str().unwrap();
        for query in ["tomato", "video mildew", "x", "", "saved", folder] {
            assert_eq!(found(query), [], "{query}");
        }
        assert_eq!(
            s.find_shared("seeds", 10).unwrap()[0].session_title,
            "Upper bed"
        );
        assert_eq!(s.find_shared("files", 2).unwrap().len(), 2);
    }

    #[test]
    fn a_picture_in_a_message_is_found_like_a_file() {
        let s = Store::in_memory().unwrap();
        let mut chat = info("beds");
        chat.title = "Upper bed".into();
        s.put_session(&chat, &SessionInternal::default()).unwrap();
        let send = |data: &str, rest: &[&str], author: Option<&str>| {
            let mut content = vec![ContentPart::Image {
                mime: "image/jpeg".into(),
                data: data.into(),
            }];
            content.extend(rest.iter().map(|text| ContentPart::text(*text)));
            let author = author.map(String::from);
            s.append("beds", EntryBody::User { content, author })
                .unwrap()
        };
        let note = "[Attached image: lower-bed.jpg · 6 B]";
        send("bG93ZXIh", &[note, "The **fence** leans"], None);
        send("cGFzdGVk", &["and this one?"], None);
        send(
            "aGVscGVy",
            &["a fence, says the helper"],
            Some("subagent:1"),
        );
        s.find_chats("fence", 1).unwrap();
        let found = |query: &str| {
            let hits = s.find_shared(query, 10).unwrap();
            let line = |h: FileHit| (h.file.name, h.said, h.seq.unwrap());
            hits.into_iter().map(line).collect::<Vec<_>>()
        };
        let named = || ("lower-bed.jpg".into(), "The fence leans".into(), 1);
        // One that was pasted has no name of its own.
        let pasted = || ("Photo".into(), "and this one?".into(), 2);
        for query in ["fence", "lower-bed", "photo fence"] {
            assert_eq!(found(query), [named()], "{query}");
        }
        assert_eq!(found("this one"), [pasted()]);
        for query in ["photos", "files"] {
            assert_eq!(found(query), [pasted(), named()], "{query}");
        }
        for query in ["video", "video fence", "helper", "attached"] {
            assert_eq!(found(query), [], "{query}");
        }
        let hit = &s.find_shared("fence", 10).unwrap()[0];
        assert_eq!(
            (hit.file.size, hit.session_title.as_str()),
            (6, "Upper bed")
        );
        assert_eq!(search::sent_picture(&hit.file.id), Some(("beds", 1, 0)));
        for id in [
            "",
            "beds",
            "sent:beds",
            "sent:beds:1",
            "sent:beds:1:0:2",
            "sent:beds:x:0",
        ] {
            assert_eq!(search::sent_picture(id), None, "{id}");
        }
    }

    #[test]
    fn opening_with_old_entries_indexes_them_without_a_search() {
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.db");
        let s = Store::open(&path).unwrap();
        s.put_session(&info("test"), &SessionInternal::default())
            .unwrap();
        s.conn
            .lock()
            .execute_batch(
                "WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<100)
             INSERT INTO entries(session_id,seq,ts,kind,body,text)
             SELECT 'test',n,1,'user','{}','blueberry' FROM nums;",
            )
            .unwrap();
        drop(s);
        let s = Store::open(&path).unwrap();
        let end = Instant::now() + Duration::from_secs(3);
        while search::indexed_through(&s.conn.lock()).unwrap() != 100 {
            assert!(Instant::now() < end, "index did not catch up");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(s.search("blue", None, 100).unwrap().len(), 100);
        s.conn
            .lock()
            .execute_batch("INSERT INTO entries_fts(entries_fts,rank) VALUES ('integrity-check',1)")
            .unwrap();
    }

    #[test]
    fn history_deletion_and_search_watermark_commit_together() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fixture.db");
        let s = Store::open(&path).unwrap();
        let append = |s: &Store, text: &str| {
            s.append(
                "fixture",
                EntryBody::User {
                    content: vec![ContentPart::text(text)],
                    author: None,
                },
            )
            .unwrap();
        };
        s.put_session(&info("fixture"), &SessionInternal::default())
            .unwrap();
        append(&s, "original");
        assert_eq!(s.search("original", None, 5).unwrap().len(), 1);
        s.conn.lock().execute_batch("CREATE TRIGGER fixture_fail_mark BEFORE UPDATE ON meta WHEN OLD.key = 'fts_upto' BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;").unwrap();
        assert!(s.truncate_entries("fixture", 0).is_err());
        assert_eq!(s.entries("fixture", 0).unwrap().len(), 1);
        assert!(s.delete_session("fixture").is_err());
        assert!(s.get_session("fixture").unwrap().is_some());

        // Reproduce the on-disk state an older server left after committing
        // the delete but before updating its mark.
        s.conn
            .lock()
            .execute_batch("DROP TRIGGER fixture_fail_mark; DELETE FROM entries;")
            .unwrap();
        drop(s);
        let reopened = Store::open(&path).unwrap();
        append(&reopened, "replacement");
        assert_eq!(reopened.search("replacement", None, 5).unwrap().len(), 1);
    }

    fn info(id: &str) -> SessionInfo {
        SessionInfo {
            id: id.into(),
            revision: 0,
            title: "Test".into(),
            kind: SessionKind::Chat,
            cwd: "/tmp".into(),
            model: ModelRef {
                provider: "p".into(),
                model: "m".into(),
            },
            thinking: ThinkingLevel::Medium,
            permission: PermissionMode::Default,
            status: SessionStatus::Idle,
            background_jobs: None,
            commands: Vec::new(),
            stoppable: Vec::new(),
            helper_limits: None,
            helper_queued: false,
            local_model_wait: None,
            waiting: None,
            retry_at: None,
            waited_ms: 0,
            allowed: Vec::new(),
            unread: Vec::new(),
            parent_id: None,
            bot_id: None,
            members: Vec::new(),
            created_at: 1,
            updated_at: 1,
            last_seq: 0,
            usage: Usage::default(),
            context: ContextStats {
                tokens: 0,
                window: 1000,
                compactions: 0,
                source: None,
                preparing: false,
            },
            pinned: false,
            pin_order: None,
            now: Default::default(),
            archived: false,
            preview: String::new(),
            task: None,
            private: false,
            steps: 0,
            internal: false,
            fast: false,
            daybreak: false,
            subagents: true,
            parent_call: None,
            helper_owner: None,
            role: None,
            lean: false,
            working_for: None,
        }
    }

    #[test]
    fn out_of_order_budget_saves_keep_the_newer_session_revision() {
        for private in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("state.sqlite")).unwrap();
            let mut info = info("budget-revision");
            info.private = private;
            let mut older = SessionInternal {
                revision: 1,
                helper_budget: Some(crate::agents::HelperRunBudget {
                    max_steps: 2,
                    base: 0,
                    used: 1,
                    calls: Default::default(),
                    soft_deadline_ms: None,
                    waiting_since_ms: None,
                    warning: Default::default(),
                    wrapped: false,
                    closed: false,
                }),
                ..Default::default()
            };
            store.put_session(&info, &older).unwrap();
            let mut newer = older.clone();
            newer.revision = 3;
            newer.helper_budget.as_mut().unwrap().used = 2;
            older.revision = 2;
            let mut newest_info = info.clone();
            newest_info.helper_limits = Some(HelperLimits {
                at_once: Some(7),
                ..Default::default()
            });
            newest_info.steps = 2;
            info.helper_limits = Some(HelperLimits {
                at_once: Some(1),
                ..Default::default()
            });
            info.steps = 1;
            assert_eq!(
                store.update_session(&newest_info, &newer, 3).unwrap(),
                SaveOutcome::Saved
            );
            assert_eq!(
                store.update_session(&info, &older, 2).unwrap(),
                SaveOutcome::Stale
            );
            let (saved_info, _) = store.get_session(&info.id).unwrap().unwrap();
            assert_eq!(saved_info.helper_limits, newest_info.helper_limits);
            assert_eq!(saved_info.steps, 2);
            assert_eq!(saved_info.revision, 3);
            let (_, saved) = store.get_session(&info.id).unwrap().unwrap();
            assert_eq!(saved.revision, 3);
            assert_eq!(saved.helper_budget.unwrap().used, 2);
        }
    }
    #[test]
    fn daybreak_choice_defaults_off_and_survives_session_store_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daybreak.db");
        let mut session = info("daybreak-chat");
        let old = serde_json::to_value(&session).unwrap();
        assert!(old.get("daybreak").is_none());
        assert!(!serde_json::from_value::<SessionInfo>(old).unwrap().daybreak);
        session.daybreak = true;
        {
            let store = Store::open(&path).unwrap();
            store
                .put_session(&session, &SessionInternal::default())
                .unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(store.get_session(&session.id).unwrap().unwrap().0.daybreak);
        session.daybreak = false;
        store
            .put_session(&session, &SessionInternal::default())
            .unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        assert!(!store.get_session(&session.id).unwrap().unwrap().0.daybreak);
    }
    #[test]
    fn private_rewind_revision_stays_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("private.db");
        let store = Store::open(&path).unwrap();
        let mut private = info("private-rewind");
        private.private = true;
        store
            .put_session(&private, &SessionInternal::default())
            .unwrap();
        store
            .append(
                &private.id,
                EntryBody::User {
                    content: vec![ContentPart::text("private history")],
                    author: None,
                },
            )
            .unwrap();
        assert_eq!(
            store.truncate_entries_revision(&private.id, 0).unwrap(),
            (1, 1)
        );
        store
            .update_session(&private, &SessionInternal::default(), 1)
            .unwrap();
        assert_eq!(store.history_revision(&private.id).unwrap(), 1);
        assert_eq!(
            store
                .conn
                .lock()
                .query_row("SELECT count(*) FROM session_history_revisions", [], |r| {
                    r.get::<_, u64>(0)
                })
                .unwrap(),
            0
        );
        drop(store);
        assert_eq!(
            Store::open(&path)
                .unwrap()
                .history_revision(&private.id)
                .unwrap(),
            0
        );
    }

    #[test]
    fn rewind_history_and_revision_commit_together() {
        let store = Store::in_memory().unwrap();
        store
            .put_session(&info("rewind"), &SessionInternal::default())
            .unwrap();
        for text in ["keep", "remove"] {
            store
                .append(
                    "rewind",
                    EntryBody::User {
                        content: vec![ContentPart::text(text)],
                        author: None,
                    },
                )
                .unwrap();
        }
        store.conn.lock().execute_batch("CREATE TRIGGER fail_revision BEFORE INSERT ON session_history_revisions BEGIN SELECT RAISE(ABORT, 'revision write failed'); END;").unwrap();
        assert!(store.truncate_entries_revision("rewind", 1).is_err());
        assert_eq!(store.entries("rewind", 0).unwrap().len(), 2);
        assert_eq!(store.history_revision("rewind").unwrap(), 0);
        store
            .conn
            .lock()
            .execute_batch("DROP TRIGGER fail_revision;")
            .unwrap();
        assert_eq!(
            store.truncate_entries_revision("rewind", 1).unwrap(),
            (1, 1)
        );
        // Ordinary writes captured before the rewind cannot reset the epoch.
        store
            .update_session(&info("rewind"), &SessionInternal::default(), 1)
            .unwrap();
        store
            .put_session(&info("rewind"), &SessionInternal::default())
            .unwrap();
        assert_eq!(store.history_revision("rewind").unwrap(), 1);
    }

    #[test]
    fn a_rewrite_retries_a_busy_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let store = Store::open(&path).unwrap();
        store
            .put_session(&info("rewrite"), &SessionInternal::default())
            .unwrap();
        let mut entry = store
            .append(
                "rewrite",
                EntryBody::User {
                    content: vec![ContentPart::text("Before")],
                    author: None,
                },
            )
            .unwrap();
        // Pin the old page just through the first checkpoint. The handler
        // returns false so SQLite itself won't retry it for us.
        static READER: Mutex<Option<Connection>> = Mutex::new(None);
        let reader = Connection::open(&path).unwrap();
        reader
            .execute_batch("BEGIN; SELECT * FROM entries;")
            .unwrap();
        *READER.lock() = Some(reader);
        store
            .conn
            .lock()
            .busy_handler(Some(|_| {
                READER.lock().take();
                false
            }))
            .unwrap();
        entry.body = EntryBody::User {
            content: vec![ContentPart::text("After")],
            author: None,
        };
        store.replace_entry("rewrite", &entry).unwrap();
        assert!(READER.lock().is_none());
        assert_eq!(
            std::fs::metadata(dir.path().join("test.db-wal"))
                .unwrap()
                .len(),
            0
        );
    }

    /// Somebody who reads keeps the log from being emptied at once: what was
    /// taken out leaves the disk when they are done.
    #[test]
    fn a_rewrite_empties_the_log_once_nobody_reads_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let store = Store::open(&path).unwrap();
        store
            .put_session(&info("rewrite"), &SessionInternal::default())
            .unwrap();
        let words = [word(1)];
        let mut entry = store.append("rewrite", said(&words[0])).unwrap();
        wait_for("indexed", || indexed(&store));
        let reader = Connection::open(&path).unwrap();
        reader
            .execute_batch("BEGIN; SELECT * FROM entries;")
            .unwrap();
        store
            .conn
            .lock()
            .busy_timeout(std::time::Duration::ZERO)
            .unwrap();
        entry.body = said("gone");
        store.replace_entry("rewrite", &entry).unwrap();
        assert_eq!(on_disk(dir.path(), &words), 1);
        drop(reader);
        wait_for("emptied", || on_disk(dir.path(), &words) == 0);
    }

    /// How many of `words` the database file still holds somewhere (their
    /// ends: the index leaves out a beginning two neighbours share).
    fn on_disk(dir: &std::path::Path, words: &[String]) -> usize {
        let file: Vec<u8> = ["test.db", "test.db-wal"]
            .iter()
            .flat_map(|f| std::fs::read(dir.join(f)).unwrap_or_default())
            .collect();
        let here: std::collections::HashSet<&[u8]> = file.windows(8).collect();
        words
            .iter()
            .filter(|w| here.contains(&w.as_bytes()[w.len() - 8..]))
            .count()
    }

    /// A made-up password, the same in every run.
    fn word(i: u64) -> String {
        format!("{:016x}", (i + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15))
    }

    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !done() {
            assert!(std::time::Instant::now() < until, "{what}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    fn indexed(store: &Store) -> bool {
        store.search.take_in().unwrap();
        let conn = store.conn.lock();
        let last: i64 = conn
            .query_row("SELECT coalesce(MAX(id), 0) FROM entries", [], |r| r.get(0))
            .unwrap();
        search::indexed_through(&conn).unwrap() == last
    }

    #[test]
    fn a_password_taken_out_leaves_the_search_index_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("test.db")).unwrap();
        store
            .put_session(&info("chat"), &SessionInternal::default())
            .unwrap();
        let mut entries = Vec::new();
        for i in 0..3_000 {
            let text = format!("the thing is {} for number {i} today", word(i));
            entries.push(store.append("chat", said(&text)).unwrap());
            // Many small batches: the index merges its pages as in daily use.
            if i % 20 == 0 {
                wait_for("indexed", || indexed(&store));
            }
        }
        wait_for("indexed", || indexed(&store));
        let gone: Vec<u64> = (0..3_000).step_by(15).collect();
        let words: Vec<String> = gone.iter().map(|i| word(*i)).collect();
        assert_eq!(on_disk(dir.path(), &words), words.len());
        for i in &gone {
            let entry = &mut entries[*i as usize];
            entry.body = said(&format!("the thing is $NAME for number {i} today"));
            store.replace_entry("chat", entry).unwrap();
        }
        // (One can stay, see `replace_entry`: in about one run of thirty.)
        assert!(on_disk(dir.path(), &words) <= 1);
        assert!(store.search(&words[7], None, 5).unwrap().is_empty());
        assert_eq!(store.search(&word(16), None, 5).unwrap().len(), 1);
        let conn = store.conn.lock();
        conn.execute_batch(
            "INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)",
        )
        .unwrap();
    }

    #[test]
    fn an_index_from_before_is_cleaned_once_in_the_background() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let clean = |store: &Store| -> bool {
            store
                .conn
                .lock()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM meta WHERE key = 'fts_clean')",
                    [],
                    |r| r.get(0),
                )
                .unwrap()
        };
        let words: Vec<String> = (0..40).map(word).collect();
        let store = Store::open(&path).unwrap();
        assert!(clean(&store), "a new database has nothing to clean");
        store
            .put_session(&info("chat"), &SessionInternal::default())
            .unwrap();
        for w in &words {
            store
                .append("chat", said(&format!("the thing is {w}")))
                .unwrap();
        }
        wait_for("indexed", || indexed(&store));
        // As the words were taken out before: marked as gone, no more.
        store
            .conn
            .lock()
            .execute_batch(
                "PRAGMA secure_delete = ON;
                 INSERT INTO entries_fts(entries_fts, rowid, text) SELECT 'delete', id, text FROM entries;
                 UPDATE entries SET text = 'the thing is $NAME', body = replace(body, substr(text, 14), '$NAME');
                 INSERT INTO entries_fts(rowid, text) SELECT id, text FROM entries;
                 DELETE FROM meta WHERE key = 'fts_clean';
                 PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
        drop(store);
        // (Merges of its own may have taken some.)
        assert!(on_disk(dir.path(), &words) > 0);
        let store = Store::open(&path).unwrap();
        wait_for("cleaned", || clean(&store));
        assert!(on_disk(dir.path(), &words) <= 1);
        assert_eq!(store.search("thing", None, 50).unwrap().len(), 40);
    }

    #[test]
    fn codes_go_with_the_device_that_asked_for_them() {
        let s = Store::in_memory().unwrap();
        let (phone, _) = s.add_device("phone").unwrap();
        let (tablet, _) = s.add_device("tablet").unwrap();
        for chat in [None, Some("chat")] {
            let made = |by: Option<&str>| s.create_pairing_code_for(60_000, chat, by).unwrap();
            let there = || s.active_pairing_code().unwrap().is_some();
            // The server's own, and another device's, stay.
            made(None);
            let (lost, _) = s.add_device("lost").unwrap();
            assert!(s.revoke_device(&lost).unwrap());
            assert!(there());
            made(Some(&tablet));
            let (lost, _) = s.add_device("lost").unwrap();
            assert!(s.revoke_device(&lost).unwrap());
            assert!(there());
            let (lost, _) = s.add_device("lost").unwrap();
            made(Some(&lost));
            assert!(s.revoke_device(&lost).unwrap());
            assert!(!there(), "{chat:?}");
            // Nor can it ask once more while its connection closes.
            assert!(
                s.create_pairing_code_for(60_000, chat, Some(&lost))
                    .is_err()
            );
        }
        // Signed out by the command line on the server: the same.
        s.create_pairing_code_for(60_000, None, Some(&phone))
            .unwrap();
        let (again, _) = s.add_device("phone").unwrap();
        assert_eq!(s.retire_older_devices(&again).unwrap(), 1);
        assert!(s.active_pairing_code().unwrap().is_none());
    }

    #[test]
    fn rewritten_history_advances_the_snapshot_revision() {
        for private in [false, true] {
            let store = Store::in_memory().unwrap();
            let mut session = info("rewrite");
            session.private = private;
            store
                .put_session(&session, &SessionInternal::default())
                .unwrap();
            let mut entry = store
                .append(
                    "rewrite",
                    EntryBody::User {
                        content: vec![ContentPart::text("Before")],
                        author: None,
                    },
                )
                .unwrap();
            let before = store.history_revision("rewrite").unwrap();
            entry.body = EntryBody::User {
                content: vec![ContentPart::text("After")],
                author: None,
            };
            store.replace_entry("rewrite", &entry).unwrap();
            assert_eq!(store.history_revision("rewrite").unwrap(), before + 1);
            assert!(store.entries("rewrite", entry.seq).unwrap().is_empty());
            assert_eq!(
                store.entry("rewrite", entry.seq).unwrap().unwrap().body,
                entry.body
            );
        }
    }

    #[test]
    fn indexing_failure_does_not_redeliver_committed_queue_consumption() {
        let store = Store::in_memory().unwrap();
        store
            .put_session(&info("indexing"), &SessionInternal::default())
            .unwrap();
        store.put_queued("indexing", "before").unwrap();
        store
            .conn
            .lock()
            .execute_batch("DROP TABLE entries_fts;")
            .unwrap();
        let entry = store
            .append_with_queue(
                "indexing",
                EntryBody::User {
                    content: vec![ContentPart::text("once")],
                    author: None,
                },
                Some("after"),
                None,
                None,
            )
            .unwrap();
        assert_eq!(entry.seq, 1);
        assert_eq!(store.entries("indexing", 0).unwrap().len(), 1);
        assert_eq!(store.queued("indexing").unwrap().as_deref(), Some("after"));
    }

    #[test]
    fn queue_consumption_and_history_are_one_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let store = Store::open(&path).unwrap();
        store
            .put_session(&info("queued"), &SessionInternal::default())
            .unwrap();
        store.put_queued("queued", "before").unwrap();
        store.conn.lock().execute_batch("CREATE TRIGGER fail_queue BEFORE UPDATE ON session_queues BEGIN SELECT RAISE(ABORT, 'queue write failed'); END;").unwrap();
        let body = EntryBody::User {
            content: vec![ContentPart::text("accepted")],
            author: None,
        };
        assert!(
            store
                .append_with_queue("queued", body.clone(), Some("after"), None, None)
                .is_err()
        );
        assert!(store.entries("queued", 0).unwrap().is_empty());
        assert_eq!(store.queued("queued").unwrap().as_deref(), Some("before"));
        store
            .conn
            .lock()
            .execute_batch("DROP TRIGGER fail_queue;")
            .unwrap();
        store
            .append_with_queue("queued", body, Some("after"), None, None)
            .unwrap();
        drop(store);
        let restored = Store::open(&path).unwrap();
        assert_eq!(restored.entries("queued", 0).unwrap().len(), 1);
        assert_eq!(restored.queued("queued").unwrap().as_deref(), Some("after"));
    }

    #[test]
    fn session_updates_never_insert_removed_rows() {
        let s = Store::in_memory().unwrap();
        for private in [false, true] {
            let mut info = info(if private { "private" } else { "stored" });
            info.private = private;
            let mut state = SessionInternal::default();
            s.put_session(&info, &state).unwrap();
            info.title = "updated".into();
            state.system_prompt = Some("synthetic saved prompt".into());
            state.revision += 1;
            assert_eq!(
                s.update_session(&info, &state, 1).unwrap(),
                SaveOutcome::Saved
            );
            assert_eq!(
                s.get_session(&info.id).unwrap().unwrap().1.system_prompt,
                state.system_prompt
            );
            info.title = "info only".into();
            assert_eq!(
                s.update_session(&info, &state, 2).unwrap(),
                SaveOutcome::Saved
            );
            let (saved, saved_state) = s.get_session(&info.id).unwrap().unwrap();
            assert_eq!(saved.title, "info only");
            assert_eq!(saved_state.system_prompt, state.system_prompt);
            s.delete_session(&info.id).unwrap();
            assert_eq!(
                s.update_session(&info, &state, 3).unwrap(),
                SaveOutcome::Missing
            );
            assert_eq!(
                s.update_session(&info, &state, 3).unwrap(),
                SaveOutcome::Missing
            );
            assert!(s.get_session(&info.id).unwrap().is_none());
            // Deleted private sessions retain only their event audience.
            assert_eq!(s.is_private(&info.id), private);
        }
        let chats: i64 = s
            .conn
            .lock()
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(chats, 0);
        let states: i64 = s
            .conn
            .lock()
            .query_row("SELECT COUNT(*) FROM session_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(states, 0);
    }

    #[test]
    fn answer_turn_never_reads_entries_outside_its_bounds() {
        let s = Store::in_memory().unwrap();
        for (id, private) in [("stored", false), ("private", true)] {
            let mut info = info(id);
            info.private = private;
            s.put_session(&info, &SessionInternal::default()).unwrap();
            let user = |text: &str, author: Option<&str>| EntryBody::User {
                content: vec![ContentPart::text(text)],
                author: author.map(str::to_owned),
            };
            s.append(id, user("Previous question", None)).unwrap();
            let start = s
                .append(id, user("Current question", Some("chat:parent")))
                .unwrap();
            let note = s
                .append(id, user("[Check] Verify the answer.", Some("harness")))
                .unwrap();
            s.append(id, user("Next question", None)).unwrap();
            if !private {
                // Neither end of the bounded walk should even deserialize these rows.
                s.conn.lock().execute("UPDATE entries SET body = '' WHERE session_id = ?1 AND seq NOT BETWEEN ?2 AND ?3", params![id, start.seq, note.seq]).unwrap();
            }
            let turn = s.answer_turn_through(id, note.seq).unwrap();
            assert_eq!(
                turn.iter().map(|e| e.seq).collect::<Vec<_>>(),
                [start.seq, note.seq]
            );
        }
        assert_eq!(s.history_cache_stats(), (0, 0));
    }

    #[test]
    fn entries_search_and_devices() {
        let s = Store::in_memory().unwrap();
        s.put_session(&info("a"), &SessionInternal::default())
            .unwrap();
        let e1 = s
            .append(
                "a",
                EntryBody::User {
                    content: vec![ContentPart::text("deploy the kubernetes cluster")],
                    author: None,
                },
            )
            .unwrap();
        let e2 = s
            .append(
                "a",
                EntryBody::Notice {
                    level: NoticeLevel::Info,
                    text: "ok".into(),
                    learned: Vec::new(),
                },
            )
            .unwrap();
        assert_eq!((e1.seq, e2.seq), (1, 2));
        assert_eq!(s.entries("a", 1).unwrap().len(), 1);
        let hits = s.search("kubernetes", None, 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("«kubernetes»"));

        let (old, _) = s.create_pairing_code(60_000).unwrap();
        let (code, _) = s.create_pairing_code(60_000).unwrap();
        assert_eq!(
            s.active_pairing_code().unwrap().as_deref(),
            Some(code.as_str())
        );
        assert!(
            old == code || !s.consume_pairing_code(&old).unwrap(),
            "a new code replaces the old one"
        );
        assert!(s.consume_pairing_code(&code.replace('-', "")).unwrap());
        assert!(s.active_pairing_code().unwrap().is_none());
        assert!(
            !s.consume_pairing_code(&code).unwrap(),
            "codes are single use"
        );
        let (dev, token) = s.add_device("phone").unwrap();
        assert_eq!(s.authenticate(&token).unwrap(), Some(dev.clone()));
        // A machine login serves under the device's id but never as the device.
        let machine = s.machine_login(&dev).unwrap().unwrap();
        assert_eq!(s.authenticate(&machine).unwrap(), None);
        let login = s.login(&machine).unwrap().unwrap();
        assert!(login.machine && login.device == dev);
        assert!(!s.login(&token).unwrap().unwrap().machine);
        let newer = s.machine_login(&dev).unwrap().unwrap();
        assert!(s.login(&machine).unwrap().is_none(), "replaced");
        assert!(s.login(&newer).unwrap().is_some());
        let (box_id, box_token) = s.add_device_as("build box", true).unwrap();
        assert_eq!(s.authenticate(&box_token).unwrap(), None);
        assert_eq!(s.login(&box_token).unwrap().unwrap().device, box_id);
        assert!(
            s.machine_login(&box_id).unwrap().is_none(),
            "a machine can't make logins"
        );
        assert!(s.revoke_device(&dev).unwrap());
        assert_eq!(s.authenticate(&token).unwrap(), None);
        assert!(
            s.login(&newer).unwrap().is_none(),
            "revoked with its device"
        );

        s.delete_session("a").unwrap();
        assert!(s.entries("a", 0).unwrap().is_empty());
    }

    #[test]
    fn local_login_retirement_keeps_newer_issuances_and_other_names() {
        let s = Store::in_memory().unwrap();
        let (_, old) = s.add_device("desktop").unwrap();
        let (keep, token) = s.add_device("desktop").unwrap();
        let (newer, newest) = s.add_device("desktop").unwrap();
        let (_, other) = s.add_device("phone").unwrap();
        // Equal timestamps (or a clock adjustment) don't change issuance order.
        s.conn
            .lock()
            .execute("UPDATE devices SET created_at = 1", [])
            .unwrap();
        assert!(
            s.authenticate(&old).unwrap().is_some(),
            "issue does not retire"
        );
        assert_eq!(s.retire_older_devices(&keep).unwrap(), 1);
        assert!(s.authenticate(&old).unwrap().is_none());
        assert!(s.authenticate(&token).unwrap().is_some());
        assert!(s.authenticate(&newest).unwrap().is_some());
        assert!(s.authenticate(&other).unwrap().is_some());
        assert_eq!(s.retire_older_devices(&keep).unwrap(), 0, "idempotent");
        assert_eq!(s.retire_older_devices(&newer).unwrap(), 1);
        assert!(
            s.retire_older_devices(&keep).is_err(),
            "late cleanup of retired login refuses"
        );
        assert!(s.authenticate(&newest).unwrap().is_some());
    }

    #[test]
    fn local_login_retirement_never_retires_a_same_name_machine() {
        let s = Store::in_memory().unwrap();
        let (machine_id, machine_token) = s.add_device_as("desktop", true).unwrap();
        let (_, old) = s.add_device("desktop").unwrap();
        let (keep, token) = s.add_device("desktop").unwrap();
        assert_eq!(s.retire_older_devices(&keep).unwrap(), 1);
        assert!(s.authenticate(&old).unwrap().is_none());
        assert!(s.authenticate(&token).unwrap().is_some());
        let login = s.login(&machine_token).unwrap().unwrap();
        assert!(login.machine && login.device == machine_id);
    }
    #[test]
    fn unknown_or_machine_kept_login_does_not_retire_anything_or_echo_input() {
        let s = Store::in_memory().unwrap();
        let (_, old) = s.add_device("desktop").unwrap();
        let (machine, _) = s.add_device_as("desktop", true).unwrap();
        for keep in ["tsr_not-a-device-id", machine.as_str()] {
            let e = s.retire_older_devices(keep).unwrap_err().to_string();
            assert!(!e.contains(keep));
            assert!(s.authenticate(&old).unwrap().is_some());
        }
    }

    #[test]
    fn retirement_failure_rolls_back_the_whole_cleanup() {
        let s = Store::in_memory().unwrap();
        let (_, old) = s.add_device("desktop").unwrap();
        let (keep, token) = s.add_device("desktop").unwrap();
        s.conn.lock().execute_batch(
            "CREATE TRIGGER refuse_retirement BEFORE DELETE ON devices BEGIN SELECT RAISE(ABORT, 'cannot retire'); END;"
        ).unwrap();
        assert!(s.retire_older_devices(&keep).is_err());
        assert!(s.authenticate(&old).unwrap().is_some());
        assert!(s.authenticate(&token).unwrap().is_some());
    }
    /// Notes of an older Tessera (no `keep_from_agents`, `all_bots` false
    /// for "only bots I add"): every agent reads them now, and older apps
    /// see them as open to all bots.
    #[test]
    fn notes_from_before_keep_from_agents_are_readable_by_agents() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("t.db")).unwrap();
        s.conn
            .lock()
            .execute(
                "INSERT INTO notes(id, updated_at, data) VALUES ('nt_old', 2, ?1)",
                [r#"{"id":"nt_old","title":"Old","content":"From before.","version":3,"created_at":1,"updated_at":2,"by_user":true,"all_bots":false}"#],
            )
            .unwrap();
        let n = s.note("nt_old").unwrap().unwrap();
        assert!(!n.keep_from_agents && n.all_bots, "{n:?}");
        let all = s.notes().unwrap();
        assert!(all.len() == 1 && !all[0].keep_from_agents && all[0].all_bots);
    }

    /// No day that hasn't come yet: days are the device's,
    /// across midnight and the end of summer time (New York).
    #[test]
    fn usage_days_are_the_devices_own() {
        use tessera_proto::UtcOffset;
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("t.db")).unwrap();
        // (UTC instant, New York's day)
        let rows = [
            (1_791_246_600_000_i64, "2026-10-05"), // Oct 6 00:30 UTC = Oct 5 20:30 EDT
            (1_791_259_140_000, "2026-10-05"),     // 03:59 UTC = 23:59 EDT
            (1_791_259_260_000, "2026-10-06"),     // 04:01 UTC = 00:01 EDT
            (1_793_507_400_000, "2026-11-01"),     // Nov 1 04:30 UTC = 00:30 EDT
            (1_793_593_800_000, "2026-11-01"),     // Nov 2 04:30 UTC = Nov 1 23:30 EST
            (1_793_597_400_000, "2026-11-02"),     // Nov 2 05:30 UTC = 00:30 EST
        ];
        {
            let conn = s.conn.lock();
            for (ts, _) in rows {
                conn.execute(
                    "INSERT INTO usage(ts, session_id, provider, model, kind, input, output, cache_read, cache_write) \
                     VALUES (?1, 's', 'p', 'm', 'chat', 1, 0, 0, 0)",
                    [ts],
                )
                .unwrap();
            }
        }
        // Summer time ends at 06:00 UTC on Nov 1 (02:00 EDT → 01:00 EST).
        let new_york = [
            UtcOffset {
                since: 0,
                minutes: -240,
            },
            UtcOffset {
                since: 1_793_512_800_000,
                minutes: -300,
            },
        ];
        let days = |offsets: &[UtcOffset]| -> Vec<(String, u64)> {
            s.usage_groups(0, u64::MAX >> 1, offsets, false)
                .unwrap()
                .into_iter()
                .map(|g| (g.day, g.totals.requests))
                .collect()
        };
        let want: Vec<(String, u64)> = [
            ("2026-10-05", 2),
            ("2026-10-06", 1),
            ("2026-11-01", 2),
            ("2026-11-02", 1),
        ]
        .into_iter()
        .map(|(d, n)| (d.to_string(), n))
        .collect();
        assert_eq!(days(&new_york), want);
        // In UTC the same requests fall on other days (what the server's own zone showed).
        let utc = [UtcOffset {
            since: 0,
            minutes: 0,
        }];
        let in_utc = days(&utc);
        assert_eq!(in_utc[0], ("2026-10-06".to_string(), 3));
        // One offset alone (no change in the period) works too; ahead of UTC as well.
        let tokyo = [UtcOffset {
            since: 0,
            minutes: 540,
        }];
        assert_eq!(days(&tokyo)[0], ("2026-10-06".to_string(), 3));
        // By hour: the hour that comes twice when summer time ends counts once.
        let hours: Vec<_> = s
            .usage_groups(1_793_496_400_000, 1_793_596_400_000, &new_york, true)
            .unwrap()
            .into_iter()
            .map(|g| g.day)
            .collect();
        assert_eq!(hours, ["2026-11-01 00", "2026-11-01 23"]);
        assert_eq!(
            usage::day_sql(&new_york, false),
            "date((ts + (CASE WHEN ts >= 1793512800000 THEN -18000000 ELSE -14400000 END)) / 1000, 'unixepoch')"
        );
    }

    #[test]
    fn usage_upgrades_and_the_old_insert_still_works() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        drop(Store::open(&path).unwrap());
        let old_insert = "INSERT INTO usage(ts, provider, model, kind, input, output, cache_read, cache_write, cost, api_cost) \
                          VALUES (100, 'p', 'm', 'chat', 2, 1, 0, 0, 0.01, NULL)";
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("ALTER TABLE usage DROP COLUMN fast")
            .unwrap();
        conn.execute(old_insert, []).unwrap();
        drop(conn);

        let store = Store::open(&path).unwrap();
        let rows = store.usage_groups(0, 100, &[], false).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].fast);
        assert_eq!(rows[0].totals.cost_usd, Some(0.01));
        // A downgrade inserts by name and can still read the old columns.
        let conn = Connection::open(&path).unwrap();
        conn.execute(old_insert, []).unwrap();
        assert_eq!(
            conn.query_row("SELECT SUM(input) FROM usage", [], |r| r.get::<_, u64>(0))
                .unwrap(),
            4
        );
        assert_eq!(
            store.usage_groups(0, 100, &[], false).unwrap()[0]
                .totals
                .requests,
            2
        );
    }

    #[test]
    fn usage_already_in_chats_is_counted_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let reply = |input: u64, cost: Option<f64>| EntryBody::Assistant {
            content: Vec::new(),
            model: ModelRef {
                provider: "p".into(),
                model: "m".into(),
            },
            usage: Usage {
                input,
                // A reply stopped before it began used nothing.
                output: if input == 0 { 0 } else { 5 },
                cache_read: 0,
                cache_write: 0,
                cost_usd: cost,
            },
            stop: StopReason::Stop,
            error: None,
            author: None,
        };
        {
            let s = Store::open(&path).unwrap();
            let mut review = info("r");
            review.kind = SessionKind::Subagent;
            review.title = "Memory review".into();
            for i in [info("a"), review] {
                s.put_session(&i, &SessionInternal::default()).unwrap();
            }
            s.append("a", reply(100, Some(0.5))).unwrap();
            s.append("a", reply(0, None)).unwrap();
            s.append("r", reply(40, None)).unwrap();
        }
        // As if these chats were from before the usage table existed.
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("DELETE FROM usage; DELETE FROM meta WHERE key = 'usage_backfilled';")
            .unwrap();
        drop(conn);
        for _ in 0..2 {
            let s = Store::open(&path).unwrap();
            let groups = s.usage_groups(0, u64::MAX >> 1, &[], false).unwrap();
            let kinds: Vec<(&str, u64, u64)> = groups
                .iter()
                .map(|g| (g.kind.as_str(), g.totals.requests, g.totals.input))
                .collect();
            assert_eq!(kinds.len(), 2, "{kinds:?}");
            assert!(
                kinds.contains(&("chat", 1, 100)) && kinds.contains(&("memory", 1, 40)),
                "{kinds:?}"
            );
            let chat = groups.iter().find(|g| g.kind == "chat").unwrap();
            assert_eq!(chat.totals.cost_usd, Some(0.5));
        }
        // New responses are recorded as they happen, never for private chats.
        let s = Store::open(&path).unwrap();
        let m = ModelRef {
            provider: "p".into(),
            model: "m".into(),
        };
        let u = Usage {
            input: 1,
            ..Default::default()
        };
        s.record_usage(&UsageRecord {
            session_id: Some("a"),
            model: &m,
            kind: "title",
            usage: &u,
            api_cost: None,
            fast: false,
        })
        .unwrap();
        let mut p = info("secret");
        p.private = true;
        s.put_session(&p, &SessionInternal::default()).unwrap();
        s.record_usage(&UsageRecord {
            session_id: Some("secret"),
            model: &m,
            kind: "chat",
            usage: &u,
            api_cost: None,
            fast: false,
        })
        .unwrap();
        let total: u64 = s
            .usage_groups(0, u64::MAX >> 1, &[], false)
            .unwrap()
            .iter()
            .map(|g| g.totals.requests)
            .sum();
        assert_eq!(total, 3);
    }

    fn said(text: &str) -> EntryBody {
        EntryBody::User {
            content: vec![ContentPart::text(text)],
            author: None,
        }
    }

    fn texts(entries: &[Entry]) -> Vec<String> {
        entries
            .iter()
            .map(|e| match &e.body {
                EntryBody::User { content, .. } => plain_text(content),
                _ => String::new(),
            })
            .collect()
    }

    /// The kept histories follow every change made through the store, and
    /// what another process writes to the database.
    #[test]
    fn kept_histories_stay_in_step() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let s = Store::open(&path).unwrap();
        s.put_session(&info("a"), &SessionInternal::default())
            .unwrap();
        s.put_session(&info("b"), &SessionInternal::default())
            .unwrap();
        for t in ["one", "two", "three"] {
            s.append("a", said(t)).unwrap();
        }
        let first = s.history("a").unwrap();
        assert_eq!(texts(&first), ["one", "two", "three"]);
        // Read once, then shared rather than parsed again.
        assert!(std::sync::Arc::ptr_eq(&first, &s.history("a").unwrap()));
        s.append("a", said("four")).unwrap();
        assert_eq!(
            texts(&s.history("a").unwrap()),
            ["one", "two", "three", "four"]
        );
        // What was handed out earlier doesn't change under its reader.
        assert_eq!(first.len(), 3);
        assert_eq!(texts(&s.entries("a", 2).unwrap()), ["three", "four"]);
        // A rewind.
        s.truncate_entries("a", 2).unwrap();
        assert_eq!(texts(&s.history("a").unwrap()), ["one", "two"]);
        s.append("a", said("again")).unwrap();
        assert_eq!(texts(&s.entries("a", 0).unwrap()), ["one", "two", "again"]);
        // A rewritten entry.
        s.replace_entry(
            "a",
            &Entry {
                client_id: None,
                seq: 1,
                ts: 1,
                body: said("ONE"),
            },
        )
        .unwrap();
        assert_eq!(texts(&s.history("a").unwrap())[0], "ONE");
        // Another process writing to the same database.
        let other = Store::open(&path).unwrap();
        other.append("a", said("from elsewhere")).unwrap();
        assert_eq!(
            texts(&s.history("a").unwrap()),
            ["ONE", "two", "again", "from elsewhere"]
        );
        s.append("a", said("here")).unwrap();
        assert_eq!(
            texts(&other.entries("a", 0).unwrap()).last().unwrap(),
            "here"
        );
        // A tail of a history not kept is read on its own.
        s.append("b", said("b1")).unwrap();
        s.append("b", said("b2")).unwrap();
        assert_eq!(texts(&s.entries("b", 1).unwrap()), ["b2"]);
        // A deleted session.
        s.delete_session("a").unwrap();
        assert!(s.history("a").unwrap().is_empty());
    }

    #[test]
    fn kept_histories_have_a_budget() {
        if history_cache_budget() == 0 {
            return; // a machine under 1 GB keeps none
        }
        let mut h = Histories::default();
        let big = |n: u64| {
            std::sync::Arc::new(vec![Entry {
                client_id: None,
                seq: n,
                ts: 0,
                body: said("x"),
            }])
        };
        let third = history_cache_budget() / 3 + 1;
        h.insert("a", big(1), third);
        h.insert("b", big(1), third);
        assert!(h.get("a").is_some());
        // Over budget: the least recently used goes ("b"; "a" was just read).
        h.insert("c", big(1), third);
        assert!(h.map.contains_key("a") && h.map.contains_key("c"));
        assert!(!h.map.contains_key("b"));
        assert!(h.bytes <= history_cache_budget());
        // Growing past the budget alone: not kept at all.
        h.appended(
            "c",
            &Entry {
                client_id: None,
                seq: 2,
                ts: 0,
                body: said("y"),
            },
            history_cache_budget(),
            None,
        );
        assert!(!h.map.contains_key("c"));
        // An entry that doesn't follow the kept history: it is dropped.
        h.appended(
            "a",
            &Entry {
                client_id: None,
                seq: 5,
                ts: 0,
                body: said("z"),
            },
            1,
            None,
        );
        assert!(!h.map.contains_key("a"));
        assert_eq!(h.bytes, 0);
    }
}
