//! Tool framework and registry.

pub mod admission;
mod authored;
pub mod bash;
pub mod board;
mod board_file;
mod board_model;
pub mod browser;
pub mod desktop;
pub mod docs;
pub(crate) mod file_object;
pub mod filecache;
pub mod files;
pub mod images;
pub mod linemap;
pub mod lsp;
pub mod machines;
pub(crate) mod memory_result;
pub mod meta;
pub mod note;
pub mod notify;
pub(crate) mod parts;
pub mod patch;
#[cfg(all(test, target_os = "linux"))]
mod paths_tests;
pub mod policy;
pub mod quick;
pub mod redaction;
#[cfg(test)]
pub(crate) mod samples;
pub mod search;
pub mod secrets;
pub mod settings;
pub mod share;
pub mod typed;
pub mod web;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use futures::future::BoxFuture;
use serde_json::Value;
use tessera_proto::{ContentPart, PermissionMode, TaskLedger};
use tokio_util::sync::CancellationToken;

use self::redaction::Known;
use crate::llm::ToolSpec;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolKind {
    /// No side effects.
    Read,
    /// Modifies files.
    Write,
    /// Runs programs.
    Exec,
    /// Harness state (ledger, memory, skills, jobs, subagents).
    Meta,
}

#[derive(Debug, Clone)]
pub struct ToolOutput {
    pub content: Vec<ContentPart>,
    pub is_error: bool,
    pub details: Option<Value>,
}

impl ToolOutput {
    pub fn text(s: impl Into<String>) -> Self {
        Self {
            content: vec![ContentPart::text(s)],
            is_error: false,
            details: None,
        }
    }
    pub fn error(s: impl Into<String>) -> Self {
        Self {
            content: vec![ContentPart::text(s)],
            is_error: true,
            details: None,
        }
    }
    pub fn with_details(mut self, d: Value) -> Self {
        self.details = Some(d);
        self
    }
    /// A call that did nothing, since the user's message came first.
    pub(crate) fn not_run(why: impl Into<String>) -> Self {
        Self::error(why).with_details(serde_json::json!({"stopped": true, "not_run": true}))
    }
}

/// Outcome of the policy check that runs before a tool executes.
#[derive(Debug, Clone, PartialEq)]
pub enum Risk {
    None,
    /// Needs the person's word. `reason` is for them: why it asks, in a few
    /// plain words on its first line, and what stands behind that on further
    /// lines (the card's Details). `key` is what "Allow in this chat" covers.
    Ask {
        reason: String,
        key: String,
    },
    /// Never allowed, whatever the permission mode.
    Block {
        reason: String,
    },
}

/// The things one question's `key` covers: a command that both pushes and
/// uses a password asks once, with a key of `bash:…` and `secret:…` parts
/// joined by `+`, and "Allow in this chat" allows each part; the
/// question is skipped only when every part is allowed. Any other key
/// (a path, a URL) is a single thing, however it is spelled.
pub fn key_parts(key: &str) -> Vec<String> {
    let plain = |p: &str| {
        ["bash:", "secret:"].iter().any(|pre| {
            p.strip_prefix(pre).is_some_and(|n| {
                !n.is_empty()
                    && n.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            })
        })
    };
    let parts: Vec<&str> = key.split('+').collect();
    if parts.len() > 1 && parts.iter().all(|p| plain(p)) {
        parts.into_iter().map(str::to_string).collect()
    } else {
        vec![key.to_string()]
    }
}

/// Between the files one question is about ([`file_keys`]). No name can hold
/// it, so none reads like two.
pub(crate) const AND_FILE: char = '\0';

/// What a yes for the chat covers of one file (`write`), or of all files in
/// one folder (`write-dir`).
pub(crate) fn file_key(kind: &str, path: &Path) -> String {
    format!(
        "{kind}:{}",
        path.to_string_lossy().replace(AND_FILE, "\u{fffd}")
    )
}

/// All of them as one key: allowed together, and only together.
pub(crate) fn file_keys(all: impl IntoIterator<Item = String>) -> String {
    let mut keys: Vec<String> = Vec::new();
    for key in all {
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys.join(&AND_FILE.to_string())
}

/// The files, and the whole folders, a key of several is for.
fn files_of(key: &str) -> (Vec<&str>, Vec<&str>) {
    let named = |rest| match rest {
        "skills" => "Tessera's skills",
        "agents" => "the types of helpers",
        file => file,
    };
    let (mut files, mut folders) = (Vec::new(), Vec::new());
    for part in key.split(AND_FILE) {
        match part.split_once(':') {
            Some(("write", rest)) => files.push(named(rest)),
            Some(("write-dir", rest)) => folders.push(rest),
            _ => {}
        }
    }
    (files, folders)
}

/// Said of a command whose every part only reads ([`policy::only_reads`]).
pub(crate) const CHANGES_NOTHING: &str = ". Changes nothing.";

/// Two reasons of one question as one ([`Risk::Ask`]): first lines together,
/// then what stands behind them.
pub(crate) fn both_reasons(a: &str, b: &str) -> String {
    let (a, more_a) = a.split_once('\n').unwrap_or((a, ""));
    let (b, more_b) = b.split_once('\n').unwrap_or((b, ""));
    let small = |s: &str| {
        let mut c = s.chars();
        let first = c.next().unwrap_or_default();
        if c.next().is_some_and(char::is_lowercase) {
            first.to_lowercase().collect::<String>() + &s[first.len_utf8()..]
        } else {
            s.to_string()
        }
    };
    let join = if a.contains(" and ") { ", and" } else { " and" };
    // Said of one of them, it isn't said of both.
    let bare = |s: &'_ str| s.trim_end_matches(CHANGES_NOTHING).to_string();
    let mut out = format!(
        "{}{join} {}",
        bare(a).trim_end_matches('.'),
        small(&bare(b))
    );
    for more in more_a.lines().chain(more_b.lines()) {
        out.push('\n');
        out.push_str(more);
    }
    out
}

/// What the person who gives a grant for `key` allows from then on: in a few
/// words for its button, and in full. Empty: only this very action.
pub(crate) fn covers(key: &str) -> (String, String) {
    let parts = key_parts(key);
    let mut out: Vec<(String, String)> = Vec::new();
    for part in &parts {
        let (kind, rest) = part.split_once(':').unwrap_or((part, ""));
        let what = match kind {
            // On another computer: the rule after that computer's id.
            "bash" => match policy::covers(rest)
                .or_else(|| rest.split_once("__").and_then(|(_, id)| policy::covers(id)))
            {
                Some(known) => known,
                None if rest.contains("reads-") => {
                    ("the same again", "reading exactly the same again")
                }
                None => continue,
            },
            "secret" => {
                out.push((
                    "this password".into(),
                    format!("every command that uses ${rest}"),
                ));
                continue;
            }
            "web" => {
                out.push((rest.into(), format!("opening {rest}")));
                continue;
            }
            "browser" if rest.starts_with("private:") => {
                let site = rest.trim_start_matches("private:");
                out.push((site.into(), format!("opening {site}")));
                continue;
            }
            "message" => {
                let to = format!("messages to @{rest}");
                out.push((to.clone(), to));
                continue;
            }
            "write" if rest == "skills" => ("skill changes", "changing Tessera's skills"),
            "write" if rest == "agents" => ("helper type changes", "changing the types of helpers"),
            "write" | "write-dir" if part.contains(AND_FILE) => {
                let (files, folders) = files_of(part);
                let files = match files.len() {
                    0 => None,
                    1 => Some(("changes to this file", "changing this file")),
                    _ => Some(("changes to these files", "changing these files")),
                };
                out.extend(files.map(|(short, full)| (short.into(), full.into())));
                // Which one isn't said by the files the card shows.
                out.extend(folders.iter().map(|folder| {
                    let short = "changes in this folder".into();
                    (short, format!("changing files in {folder}"))
                }));
                continue;
            }
            "write" => ("changes to this file", "changing this file"),
            "write-dir" => (
                "changes in this folder",
                "changing files in the same folder",
            ),
            "cred" => ("reading this file", "reading this file"),
            "mcp" | "tool" => ("this tool", "every use of this tool"),
            "browser" if rest == "act" => ("clicks and typing", "clicking and typing on web pages"),
            "schedule" => ("schedule changes", "every change to scheduled work"),
            "agents" => ("taking over changes", "taking over what helpers changed"),
            "lsp" => ("this language server", "starting this language server"),
            "machine" => match rest.split(':').nth(1) {
                Some("desktop") => (
                    "using this screen",
                    "using this screen's mouse and keyboard until you stop it there",
                ),
                Some("screen") => (
                    "looking at this screen",
                    "looking at this screen until you stop it there",
                ),
                _ => continue,
            },
            "monitor" => ("this connection", "this connection"),
            "share" => ("sharing this file", "sharing this file"),
            _ => continue,
        };
        out.push((what.0.into(), what.1.into()));
    }
    let mut seen = Vec::new();
    out.retain(|(_, full)| {
        !seen.contains(full) && {
            seen.push(full.clone());
            true
        }
    });
    let list = |words: Vec<&str>| match words.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => words.concat(),
    };
    let short = match out.len() {
        0 | 1 => out.first().map(|(s, _)| s.clone()).unwrap_or_default(),
        // Its reason, right above the button, names them.
        2 => "both".into(),
        _ => "all of it".into(),
    };
    (
        short,
        list(out.iter().map(|(_, full)| full.as_str()).collect()),
    )
}

/// The computer a grant is about, unless it is this one.
pub(crate) fn machine_of_key(key: &str) -> Option<&str> {
    match key.split_once(':')? {
        ("machine", rest) => rest.split(':').next(),
        ("bash", rest) => rest.split_once("__").map(|(id, _)| id),
        _ => None,
    }
}

/// The words of a grant for one thing with a name ("this file", "this tool"),
/// for whoever reads them away from the card that showed it.
pub(crate) fn allowed(key: &str) -> Option<(String, String)> {
    let (kind, rest) = key.split_once(':')?;
    let name = rest.rsplit(['/', '\\']).next().filter(|n| !n.is_empty());
    let path = name.filter(|n| *n != rest);
    Some(match kind {
        // A patch: all of its files, and never one of them alone.
        "write" | "write-dir" if key.contains(AND_FILE) => {
            let (files, folders) = files_of(key);
            let last = |p: &str| p.rsplit(['/', '\\']).next().unwrap_or(p).to_string();
            let short = [
                match files.as_slice() {
                    [] => None,
                    [one] => Some(format!("to {}", last(one))),
                    all => Some(format!("to {} files", all.len())),
                },
                match folders.as_slice() {
                    [] => None,
                    [one] => Some(format!("in {}", last(one))),
                    all => Some(format!("in {} folders", all.len())),
                },
            ];
            let full = (!files.is_empty()).then(|| files.join(", "));
            let all = (!folders.is_empty()).then(|| format!("files in {}", folders.join(", ")));
            let and = |all: Vec<Option<String>>| {
                all.into_iter().flatten().collect::<Vec<_>>().join(" and ")
            };
            (
                format!("changes {}", and(short.into())),
                format!("changing {}", and(vec![full, all])),
            )
        }
        "write" => (format!("changes to {}", path?), format!("changing {rest}")),
        "write-dir" => (
            format!("changes in {}", path?),
            format!("changing files in {rest}"),
        ),
        "cred" => (format!("reading {}", path?), format!("reading {rest}")),
        "share" => (format!("sharing {}", path?), format!("sharing {rest}")),
        "lsp" => (
            format!("the language server {}", rest.split(':').next()?),
            "starting this language server".into(),
        ),
        "secret" => (format!("password {rest}"), covers(key).1),
        "mcp" | "tool" => (format!("the tool {rest}"), format!("every use of {rest}")),
        "monitor" => ("a connection".into(), rest.into()),
        _ => return None,
    })
}

/// `text` as part of a key that joins with others: the same text again is
/// the same part.
pub(crate) fn exact_part(kind: &str, text: &str) -> String {
    use sha2::Digest;
    let hash = sha2::Sha256::digest(text.as_bytes());
    let short: String = hash.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("bash:{kind}-{short}")
}

/// A call as it will run, before anything of it is decided or shown: what is
/// Tessera's own to say is not taken from a model, and of two changes that
/// can't both happen none does. `Err`: why it does not run.
pub(crate) fn as_it_runs(tool: &str, args: &mut Value) -> Result<(), String> {
    let given = |k: &str| match args.get(k) {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(_) => true,
    };
    let two = |a: &str, b: &str| Err(format!("Give either `{a}` or `{b}`, not both."));
    // Which line, and what it becomes, is said in `lines` alone.
    let in_lines = |item: &Value| {
        ["at", "text"]
            .into_iter()
            .find(|k| !matches!(item.get(k), None | Some(Value::Null)) && item[k] != "")
    };
    match tool {
        "edit" if given("patch") => {
            let others = ["lines", "replace", "old", "new"];
            if let Some(other) = others.into_iter().find(|k| given(k)) {
                return two("patch", other);
            }
            let ops = args["patch"].as_str().map(patch::parse);
            let ops = ops.unwrap_or_else(|| Err("`patch` is a text.".into()));
            let ops = ops.map_err(|e| format!("Patch not applied: {e}"))?;
            // What names one file names one of the patch's.
            args["path"] = Value::from(patch::paths(&ops).swap_remove(0));
        }
        "edit" => {
            let items = args.get("replace").and_then(Value::as_array);
            if let Some(other) = items.into_iter().flatten().find_map(in_lines) {
                return two("old` and `new", other);
            }
        }
        "machines" if opt_str(args, "action") == Some("edit") => {
            let others = ["lines", "replace", "patch"].into_iter();
            if let Some(other) = others.chain(["at", "text"]).find(|k| given(k)) {
                return two("old` and `new", other);
            }
        }
        // The site of a card of the server's own (`approve_private_site`).
        "browser" => {
            if let Some(args) = args.as_object_mut() {
                args.remove("site");
            }
        }
        _ => {}
    }
    Ok(())
}

/// One permission assessment for native dispatch and retained CLI built-ins.
pub fn permission_risk(tool: &dyn Tool, args: &Value, ctx: &ToolCtx, mode: PermissionMode) -> Risk {
    let risk = tool.assess(args, ctx);
    let kind = tool.action_kind(args);
    match (&risk, mode) {
        (Risk::Block { .. }, _) => risk,
        (_, PermissionMode::ReadOnly)
            if matches!(kind, ToolKind::Write | ToolKind::Exec) =>
        {
            Risk::Block {
                reason: "This session is read-only; the user can change its mode to allow changes or commands.".into(),
            }
        }
        (Risk::Ask { .. }, _) if files::startup_write(tool.name(), args, ctx) => risk,
        (_, PermissionMode::Ask)
            if kind == ToolKind::Write && matches!(tool.name(), "note" | "memory" | "skill_manage" | "schedule") =>
        {
            Risk::Ask {
                reason: ASKS_EVERY_TIME.into(),
                key: approval_key(tool.name(), args, ctx),
            }
        }
        (_, PermissionMode::Auto) => Risk::None,
        // A yes for one of its files is none for the others.
        (Risk::Ask { reason, .. }, PermissionMode::Ask)
            if tool.name() == "edit" && patch::written("edit", args).len() > 1 =>
        {
            Risk::Ask {
                reason: reason.clone(),
                key: approval_key(tool.name(), args, ctx),
            }
        }
        (Risk::None, PermissionMode::Ask)
            if matches!(kind, ToolKind::Write | ToolKind::Exec) =>
        {
            Risk::Ask {
                reason: ASKS_EVERY_TIME.into(),
                key: approval_key(tool.name(), args, ctx),
            }
        }
        _ => risk,
    }
}

/// In "Ask me" it is the chat's own rule that asks, not what the call does.
const ASKS_EVERY_TIME: &str = "This chat asks before every change and command";

/// Ask-mode grants for otherwise ordinary file/command calls cover only
/// this path or exact command, not every future use of the whole tool.
pub fn approval_key(tool: &str, args: &Value, ctx: &ToolCtx) -> String {
    if tool == "bash" {
        return format!(
            "exec:{}:{}",
            canonical(
                &args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(|p| ctx.resolve(p))
                    .unwrap_or_else(|| ctx.cwd.clone())
            )
            .display(),
            args.get("command")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
    }
    if matches!(tool, "write" | "edit") {
        let key = |path: &String| match files::path_write_risk(&ctx.resolve(path), ctx) {
            // (Outside the chat's folder it is one for that folder.)
            Risk::Ask { key, .. } => key,
            _ => file_key("write", &canonical(&ctx.resolve(path))),
        };
        let files = patch::written(tool, args);
        if !files.is_empty() {
            return file_keys(files.iter().map(key));
        }
    }
    if matches!(tool, "note" | "memory" | "skill_manage" | "schedule") {
        return format!("change:{tool}:{args}");
    }
    format!("tool:{tool}")
}
/// What waiting for a bot's reply came to (`ToolHost::message_bot`).
#[derive(Debug, Clone)]
pub enum BotReply {
    Said(String),
    /// The user spoke first: the bot works on, and its reply arrives as a
    /// message.
    WorksOn(HandedOff),
}

/// Work a bot took on in the background (`ToolHost::hand_to_bot`).
#[derive(Debug, Clone)]
pub struct HandedOff {
    /// The bot's conversation, where it works.
    pub session_id: String,
    /// `@handle`.
    pub bot: String,
}

pub type BackgroundJobUpdate = Box<dyn Fn(&str) + Send + Sync>;

/// Whether the user has said something to a working agent that it has not
/// read yet (`ToolHost::user_word`).
#[derive(Debug, Clone, Copy, Default)]
pub struct UserWord {
    /// Messages the user has sent this chat's agent while it worked.
    pub said: u64,
    /// As many of them as whoever runs the turn has: nothing ends for one
    /// that would come after the result which tells of it.
    pub given: u64,
    /// The count its reply at work was asked with.
    pub heard: u64,
    /// One of them still waits to be read.
    pub unread: bool,
}

/// Lets a pure wait end when the user speaks to the agent, so their message
/// is read at once instead of after the wait. Each message ends every wait
/// of the reply it came in: once the model has been asked again, a wait
/// sleeps as usual, so nothing can spin.
pub(crate) struct Ear {
    heard: u64,
}

/// How long what the agent is doing may still end by itself once the user has
/// sent a message, before it makes way: a command that is nearly done
/// doesn't become a job, a thought that is nearly done isn't lost.
pub(crate) const YIELD_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);

impl Ear {
    /// How often an open wait looks for a message.
    pub(crate) const EVERY: std::time::Duration = std::time::Duration::from_millis(250);

    pub(crate) fn open(ctx: &ToolCtx) -> Self {
        if ctx.host.user_speaks_to(&ctx.session_id, &ctx.call_id) {
            Self::on(ctx.host.as_ref(), &ctx.session_id)
        } else {
            Self { heard: u64::MAX }
        }
    }

    /// The same for a wait of the engine's own.
    pub(crate) fn on(host: &dyn ToolHost, session_id: &str) -> Self {
        Self {
            heard: host.user_word(session_id).heard,
        }
    }

    /// The same for what they answer by writing: only what they send from
    /// now on is meant for it.
    pub(crate) fn from_now(host: &dyn ToolHost, session_id: &str) -> Self {
        Self {
            heard: host.user_word(session_id).said,
        }
    }

    /// Returns once the user has sent a message this wait has not ended
    /// for; never where nobody speaks to the agent (helpers, scheduled runs).
    pub(crate) async fn spoke(&self, ctx: &ToolCtx) {
        self.spoke_on(ctx.host.as_ref(), &ctx.session_id).await;
    }

    pub(crate) async fn spoke_on(&self, host: &dyn ToolHost, session_id: &str) {
        while !self.hears(host, session_id) {
            tokio::time::sleep(Self::EVERY).await;
        }
    }

    /// One look: whether there is such a message. If so, whoever asked ends
    /// for it (or never begins).
    pub(crate) fn hears(&self, host: &dyn ToolHost, session_id: &str) -> bool {
        let word = host.user_word(session_id);
        let hears = word.unread && word.given > self.heard;
        if hears {
            host.user_word_heard(session_id, word.given);
        }
        hears
    }

    /// Whether there is one that is still on its way to whoever runs the turn.
    pub(crate) fn will_hear(&self, host: &dyn ToolHost, session_id: &str) -> bool {
        let word = host.user_word(session_id);
        word.unread && word.said > self.heard
    }
}

/// What a tool result says when it came back early for the user.
pub(crate) const USER_SPOKE: &str =
    "The user sent a message while this was waiting: read and answer it first.";
/// What it says of the calls after that one in the same reply, and of what
/// was held back until they had written.
pub(crate) const NOT_RUN: &str = "Not executed: the user sent a message before this call began. \
    Read and answer it first. What they asked for before still stands unless it says otherwise: then make this call again.";
/// What it says of a question they answered by writing in the chat.
pub(crate) const REPLIED_IN_CHAT: &str = "The user wrote in the chat instead, so this question is closed. \
    Read their message first, then ask again only if it is still open.";

/// Services the engine provides to tools.
pub trait ToolHost: Send + Sync {
    fn store(&self) -> &crate::store::Store;
    /// Commands that leave the foreground on the user's word still belong to this turn.
    fn turn_jobs(&self, _session_id: &str) -> Arc<bash::TurnJobs> {
        Default::default()
    }
    /// The chat a session works for: a helper's is the one that started it.
    fn root_chat(&self, session_id: &str) -> String {
        session_id.into()
    }
    /// While this lives a call of the session waits for a free processor, which is no time of its own.
    fn in_line(&self, _session_id: &str) -> Box<dyn Send> {
        Box::new(())
    }
    /// Keep a command that waits for its turn in the background, as the job `_job`.
    fn hold_command(&self, ctx: &ToolCtx, args: &Value, _job: &str) -> bash::HeldCommand {
        bash::HeldCommand {
            args: args.clone(),
            cwd: ctx.cwd.clone(),
            call: ctx.call_id.clone(),
            cleared: ctx.cleared.clone(),
            stops: Default::default(),
        }
    }
    /// Its turn has come: what it starts with now, or why it doesn't any more.
    fn command_starts(
        &self,
        _session_id: &str,
        _job: &str,
        _held: &bash::HeldCommand,
    ) -> Result<ToolCtx, String> {
        Err("nobody may start it here".into())
    }
    /// Notify the engine of a background command starting or finishing, without keeping it alive.
    fn background_job_update(&self) -> BackgroundJobUpdate {
        Box::new(|_| {})
    }
    /// Memory of whoever is acting in the session (a bot's own, or the shared one).
    fn memory(&self, session_id: &str) -> Arc<crate::memory::Memory>;
    /// Bot acting in the session, if any.
    fn session_bot(&self, session_id: &str) -> Option<String>;
    /// Send a private message to another bot and wait for its reply.
    fn message_bot(
        &self,
        caller: &str,
        target: &str,
        message: &str,
        call_id: &str,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, Result<BotReply, String>>;
    /// Whether this session may hand work to a bot in the background (not
    /// subagents, jobs, rooms or bots answering bots: they wait).
    fn may_hand_off_in_background(&self, _session_id: &str) -> bool {
        false
    }
    /// Hand work to another bot and return at once; its reply arrives in
    /// `caller` as a message when it is done.
    fn hand_to_bot(
        &self,
        _caller: &str,
        _target: &str,
        _message: &str,
        _call_id: &str,
    ) -> Result<HandedOff, String> {
        Err("bots aren't available here".into())
    }
    /// A `memory` save to `target` found no room (`Some`: what to tell the
    /// user if the turn ends without a save there), or one succeeded (`None`).
    fn memory_save(
        &self,
        _session_id: &str,
        _target: tessera_proto::MemoryTarget,
        _no_room: Option<String>,
    ) {
    }
    /// What the user has said to this chat's working agent (see [`Ear`]).
    fn user_word(&self, _session_id: &str) -> UserWord {
        UserWord::default()
    }
    /// A wait ended early for the first `said` messages.
    fn user_word_heard(&self, _session_id: &str, _said: u64) {}
    /// Whether this call is the chat's own. Claude Code's helpers share its
    /// chat, but what the user says there is not for them.
    fn user_speaks_to(&self, _session_id: &str, _call_id: &str) -> bool {
        true
    }
    fn skills(&self, cwd: &Path) -> Vec<crate::skills::Skill>;
    /// The `skill` tool loaded `name` (counted, so a capped skills index
    /// lists the most used first).
    fn skill_used(&self, _name: &str) {}
    /// What the recent conversation shows about a skill about to be saved.
    fn skill_evidence(&self, session_id: &str) -> crate::skills::Evidence;
    /// Skills this session's agent created since the user's last message.
    fn skills_made_this_turn(&self, session_id: &str) -> usize;
    fn user_skills_dir(&self) -> PathBuf;
    /// The subagent types available in `cwd` (the project's, the user's,
    /// the built-ins).
    fn agent_defs(&self, cwd: &Path) -> Vec<crate::agents::AgentDef>;
    /// Where the user's own subagent types are kept (`agents define`).
    fn user_agents_dir(&self) -> PathBuf;
    /// This chat's configured helper ceilings (steps, minutes; u32::MAX: unlimited).
    fn helper_limits(&self, _session_id: &str) -> (u32, u32) {
        (40, 15)
    }
    /// A read-only helper's commands may use the network (its agent type
    /// says `network: true`).
    fn helper_network(&self, _session_id: &str) -> bool {
        false
    }
    fn ledger(&self, session_id: &str) -> Option<TaskLedger>;
    /// `call_id`: the agent's call that changed it.
    fn set_ledger(&self, session_id: &str, call_id: &str, ledger: TaskLedger)
    -> anyhow::Result<()>;
    fn run_subagents(
        &self,
        parent: &str,
        call_id: &str,
        tasks: Vec<meta::SubTask>,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, Vec<crate::engine::SubResult>>;
    /// Start subagents in the background.
    fn spawn_subagents(
        &self,
        parent: &str,
        call_id: &str,
        tasks: Vec<meta::SubTask>,
        admission: &CancellationToken,
    ) -> Result<meta::StartedBatch, String>;
    fn subagent_status(&self, parent: &str, name: Option<&str>) -> Result<String, String>;
    /// Stop background subagents (all, or one by name); returns how many.
    fn stop_subagents(&self, parent: &str, name: Option<&str>) -> usize;
    /// The full report of one of `parent`'s own subagents (name or session id).
    fn subagent_report(&self, parent: &str, which: &str) -> Result<ToolOutput, String>;
    /// Continue one of `parent`'s finished subagents, or apply or discard an
    /// isolated one's changes.
    fn subagent_control(
        &self,
        parent: &str,
        action: meta::SubAction,
    ) -> BoxFuture<'static, Result<String, String>>;
    /// Create (no `id`) or update a whiteboard: drawn in the chat at tool call
    /// `call` (web pages as cards) without changing the shared layout. A new
    /// board's web page runs on `host` when given (`Some(None)`: this
    /// server), not wherever it would be put now.
    fn board_show_on(
        &self,
        session_id: &str,
        id: Option<&str>,
        title: Option<&str>,
        content: tessera_proto::BoardContent,
        host: Option<Option<String>>,
        call: &str,
    ) -> Result<tessera_proto::Whiteboard, String>;
    /// How a device drew this version of a visual in the chat, within a few
    /// seconds.
    fn board_seen(
        &self,
        id: &str,
        version: u64,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, board::Seen>;
    /// Ask the user in chat through a whiteboard and wait for the answer.
    /// Err([`USER_SPOKE`]): the user wrote in the chat instead.
    fn board_ask(
        &self,
        session_id: &str,
        id: Option<String>,
        title: Option<String>,
        prompt: String,
        input: tessera_proto::AskInput,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, Result<tessera_proto::AskAnswer, String>>;
    /// The whiteboards an agent here can see: this conversation's (including
    /// its subagents') and any the user put on screen next to it, large
    /// bodies left out (`content_ref`).
    fn board_list(&self, session_id: &str) -> Vec<board::BoardView>;
    /// One of those with its whole content.
    fn board_full(&self, session_id: &str, id: &str) -> Option<tessera_proto::Whiteboard>;
    /// `GET` a visible `Local` board's page the way its tile loads it.
    fn board_local_get(
        &self,
        session_id: &str,
        id: &str,
    ) -> BoxFuture<'static, Result<board::LocalPage, String>>;
    /// What a board shows on a device right now (a snapshot one of them
    /// takes), within a few seconds; else this server's drawing of a page.
    fn board_look(
        &self,
        session_id: &str,
        id: &str,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, Result<board::Looked, String>>;
    /// The notes the agent in `session_id` may see, newest first (a bot with
    /// its own memory: its knowledge and notes from its conversations).
    fn notes(&self, session_id: &str) -> Vec<tessera_proto::NoteInfo>;
    fn note(&self, session_id: &str, id: &str) -> Option<tessera_proto::Note>;
    /// Whether the agent in `session_id` may read or list `other` under its
    /// chat access settings (never private or internal sessions).
    fn may_recall(&self, session_id: &str, other: &str) -> bool;
    /// Why `session_id` may not read `other` (which rule, in plain words).
    fn recall_refusal(&self, session_id: &str, other: &str) -> Option<String> {
        (!self.may_recall(session_id, other)).then(|| "You can't read that conversation.".into())
    }
    /// Create (`id` None) or replace a note as the agent of `session_id`; a
    /// stale `base_version` fails ("changed").
    fn note_save(
        &self,
        session_id: &str,
        id: Option<&str>,
        title: &str,
        content: String,
        base_version: Option<u64>,
    ) -> Result<tessera_proto::Note, String>;
    /// Open a note's tile beside this chat.
    fn note_show(&self, session_id: &str, id: &str) -> Result<(), String>;
    /// A picture a note the agent may see uses (`assets/<name>`): its type and bytes.
    fn note_picture(
        &self,
        _session_id: &str,
        _note_id: &str,
        _name: &str,
    ) -> Option<(&'static str, Vec<u8>)> {
        None
    }
    /// Keep a picture for notes; its name for `![alt](assets/<name>)`.
    fn note_picture_put(&self, _session_id: &str, _bytes: &[u8]) -> Result<String, String> {
        Err("pictures in notes aren't available here".into())
    }
    /// The session's model takes images in tool results.
    fn sees_images(&self, _session_id: &str) -> bool {
        false
    }
    fn board_delete(&self, session_id: &str, id: &str) -> Result<(), String>;
    /// Save a signature (base64 PNG) where this chat's tools can read it.
    fn board_save_signature(&self, session_id: &str, png: &str) -> Result<PathBuf, String>;
    fn jobs(&self, session: &str) -> Vec<tessera_proto::Job>;
    /// This chat is answering another bot's handoff, which narrows what it
    /// sees (chats, scheduled tasks) to what both may see.
    fn answering_handoff(&self, _session: &str) -> bool {
        false
    }
    fn save_job(
        &self,
        session: &str,
        job: tessera_proto::Job,
    ) -> anyhow::Result<(tessera_proto::Job, Option<tessera_proto::JobModelPreview>)>;
    fn arm_job_wake(
        &self,
        _id: &str,
        _wake: bash::JobWake,
        _cancel: &CancellationToken,
    ) -> Result<(), String> {
        Err("Background wakes are not available here.".into())
    }
    /// Whether this chat may go on by itself (`arm_job_wake`).
    fn may_wake(&self, _session: &str) -> bool {
        false
    }
    fn delete_job(&self, session: &str, id: &str) -> anyhow::Result<bool>;
    /// From a scheduled job's run: its goal is met, end its schedule.
    fn end_job_schedule(&self, _session_id: &str, _reason: &str) -> Result<String, String> {
        Err("scheduled jobs aren't available here".into())
    }
    fn web_config(&self) -> crate::config::WebConfig;
    fn web_read_failures(&self) -> Option<&web::ReadFailures> {
        None
    }
    /// Headers for the search backend (credentials; never shown to models).
    fn search_headers(&self) -> Vec<(String, String)>;
    fn http(&self) -> reqwest::Client;
    fn secrets(&self) -> Known;
    fn redact_patterns(&self) -> bool;
    /// The stored secrets `command` names that the agent of `session_id` may
    /// use at `place` (who can use each and where are checked here, for
    /// every engine), and the environment for exactly those.
    fn secret_env(
        &self,
        session_id: &str,
        command: &str,
        place: crate::auth::SecretPlace,
    ) -> crate::auth::SecretUse;
    fn may_hint_at_secret_var(&self, _session_id: &str, _command: &str, _name: &str) -> bool {
        false
    }
    fn mark_secrets_used(&self, names: &[String]);
    /// `bot` (id or handle) may use stored secrets the agent of
    /// `session_id` may not (asking it is then a way to use them).
    fn bot_has_own_secrets(&self, _session_id: &str, _bot: &str) -> bool {
        false
    }
    /// Whether this session may hand work to bots (`message_bot`): a
    /// bot's always may (its own list decides whom); an ordinary chat as
    /// the user set (Settings → Privacy & safety).
    fn bot_handoff(&self, _session_id: &str) -> tessera_proto::BotHandoff {
        tessera_proto::BotHandoff::On
    }
    /// What no tool may read or touch (Tessera's own credentials and settings).
    fn protected_paths(&self) -> Protected;
    /// Where file tools may write without asking (Settings → Privacy & safety).
    fn write_access(&self) -> WriteAccess {
        WriteAccess::default()
    }
    /// Managed helper cwd authority: verified object and original canonical
    /// location, never fresh authority obtained by following its pathname.
    fn authorized_cwd(&self, _session_id: &str) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }
    /// Clone the verified helper identity before entering a filesystem commit
    /// gate; checking this value must not reacquire host/state locks.
    fn authorized_cwd_scope(
        &self,
        _session_id: &str,
    ) -> Result<Option<file_object::DirectoryScope>, String> {
        Ok(None)
    }
    /// Pin the helper's original cwd object, then any command-selected
    /// subfolder. Ordinary chats have no persisted helper identity to check.
    fn process_directory(
        &self,
        session_id: &str,
        cwd: &Path,
    ) -> Result<file_object::ProcessDirectory, String> {
        self.authorized_cwd(session_id)?;
        file_object::ProcessDirectory::open(cwd)
    }
    /// How to confine shell commands: what to hide, and whether running
    /// without the sandbox is refused. `None` = don't sandbox.
    /// Automatic cannot safely confine commands on this host. Every
    /// command needs one exact, single-use approval until explicit Off.
    fn unconfined_commands_ask(&self) -> bool {
        false
    }
    fn sandbox(&self) -> Option<(crate::sandbox::Spec, bool)>;
    /// Whether there is one, without looking up everything it holds.
    fn sandboxed(&self) -> bool {
        self.sandbox().is_some()
    }
    /// Its `programs`, without the rest: those Tessera starts by itself.
    fn kept_programs(&self) -> Option<Vec<PathBuf>> {
        self.sandbox().map(|(spec, _)| spec.programs)
    }
    /// The same for the commands of one chat (and its subagents): only its
    /// own attached files, and its own process namespace where commands
    /// share one.
    fn session_sandbox(&self, _session_id: &str) -> Option<(crate::sandbox::Spec, bool)> {
        self.sandbox()
    }
    /// `path` holds files attached to another chat.
    fn other_chats_upload(&self, _session_id: &str, _path: &Path) -> bool {
        false
    }
    /// Where the files attached to chats are.
    fn uploads_dir(&self) -> PathBuf;
    /// The same question as `other_chats_upload` with both places resolved.
    fn in_others_upload(&self, session_id: &str, uploads: &Path, path: &Path) -> bool;
    fn bash_timeout(&self) -> u64;
    /// Explicit user-selected environment names, never values.
    fn pass_env(&self) -> Vec<String> {
        Vec::new()
    }
    /// Syntax checks after `write`/`edit` with installed tools
    /// (`tools/quick.rs`, `agent.quick_checks`).
    fn quick_checks(&self) -> bool {
        false
    }
    fn max_tool_output(&self) -> usize;
    /// Bytes of one result the model in `session_id` is shown: less than
    /// `max_tool_output` for small context windows (`context::tool_output_limit`).
    fn tool_output_limit(&self, _session_id: &str) -> usize {
        self.max_tool_output()
    }
    /// Permission mode the acting session runs with.
    fn permission(&self, session_id: &str) -> PermissionMode;
    /// Permission mode a bot (by id or handle) runs with.
    fn bot_permission(&self, bot: &str) -> Option<PermissionMode>;
    /// API key of a search provider (`brave`, `tavily`); never shown to models.
    fn search_key(&self, _provider: &str) -> Option<String> {
        None
    }
    /// Whether several [`utility_complete`](Self::utility_complete) calls
    /// may run at once (a hosted model; not a server at home with one slot).
    fn utility_parallel(&self, _session_id: &str) -> bool {
        false
    }
    /// Small model mode or a lean start: turn the session's other tools on
    /// from its next step. `Some(true)`: turned on now; `Some(false)`: they
    /// were on already; `None`: the session is in neither.
    fn more_tools(&self, _session_id: &str) -> Option<bool> {
        None
    }
    /// One tool-less completion on the session's utility model (a private
    /// chat's own model), e.g. to extract an answer from a long page.
    fn utility_complete(
        &self,
        _session_id: &str,
        _system: String,
        _prompt: String,
        _cancel: CancellationToken,
    ) -> BoxFuture<'static, Result<String, String>> {
        Box::pin(async { Err("no model available".to_string()) })
    }
    /// Language servers (`None` when `[lsp] enabled = false`).
    fn lsp(&self) -> Option<Arc<crate::lsp::LspManager>> {
        None
    }
    /// What each session was shown of each file: edit rebase and the
    /// seen-lines rule (`None` disables both).
    fn file_cache(&self) -> Option<&filecache::FileCache> {
        None
    }
    /// The session's user-turn counter (caps harness notes per turn).
    fn turn(&self, _session_id: &str) -> u32 {
        0
    }
    /// The browsers web views run in (this server's and machines'; web
    /// view tabs and the `browser` tool).
    fn browser(&self) -> Option<crate::browser::Browsers> {
        None
    }
    /// Create a web view board for a browser tab in chat. It runs on
    /// `host` (a machine's id; none: this server), already checked with
    /// `Browsers::place`.
    fn web_board(
        &self,
        _session_id: &str,
        _title: Option<&str>,
        _url: &str,
        _host: Option<String>,
    ) -> Result<tessera_proto::Whiteboard, String> {
        Err("whiteboards aren't available here".into())
    }
    /// Whether `save_secret` may store this, and how the user wants
    /// credentials from chats saved (asked first, or this chat only).
    fn check_chat_secret(
        &self,
        _session_id: &str,
        _secret: &secrets::ChatSecret,
    ) -> Result<crate::config::SecretSaving, String> {
        Err("saving secrets is not available here".into())
    }
    /// Move a credential the user typed in this chat into the secret store
    /// (or this chat's own, `chat_only`) and out of the stored conversation
    /// (`save_secret`).
    fn save_chat_secret(
        &self,
        _session_id: &str,
        _secret: secrets::ChatSecret,
    ) -> Result<String, String> {
        Err("saving secrets is not available here".into())
    }
    /// The saved passwords and keys `session_id` may use, as its prompt
    /// would list them all (names and variables, never values): the
    /// `list` action of `save_secret`.
    fn list_secrets(&self, _session_id: &str) -> String {
        "No saved passwords or keys.".into()
    }
    /// Tessera's settings for the `settings` tool (no credentials), or a
    /// change to one after the user approved it.
    fn settings(&self, _session_id: &str, _key: Option<&[String]>) -> Result<String, String> {
        Err("settings are not available here".into())
    }
    /// The bots that setting `key` to `value` would put on another model
    /// (their chats follow at the next message): the approval names them.
    fn setting_moves(&self, _key: &[String], _value: &Value) -> Vec<BotMove> {
        Vec::new()
    }
    /// The model that setting `key` to `value` would newly give titles,
    /// summaries of long chats and the background memory review to (parts
    /// of every chat go to it): the approval names it too.
    fn setting_helper_model(&self, _key: &[String], _value: &Value) -> Option<String> {
        None
    }
    /// `named`: what the approval the user gave said would switch.
    fn change_setting(
        &self,
        _session_id: &str,
        _key: &[String],
        _value: &Value,
        _named: &[BotMove],
    ) -> Result<String, String> {
        Err("settings are not available here".into())
    }
    /// Ask the user about something a running call is about to do (found
    /// only while running, e.g. a password field). The permission mode and
    /// "Allow in this chat" (`key`) apply as for a tool's own risk;
    /// `always` asks even in auto mode. True if allowed.
    fn approve(&self, _req: Approve) -> BoxFuture<'static, bool> {
        Box::pin(async { false })
    }
    /// Like `approve`, retaining why it was not approved for the tool result.
    fn approve_reason(&self, req: Approve) -> BoxFuture<'static, Result<(), String>> {
        let tool = req.tool.clone();
        let answer = self.approve(req);
        Box::pin(async move {
            if answer.await {
                Ok(())
            } else {
                // A boolean-only host has no evidence the user tapped Deny.
                Err(crate::approval::Outcome::Dismissed.message(&tool))
            }
        })
    }
    /// Send (or schedule) a notification to the user's devices (`notify`).
    fn notify(&self, _session_id: &str, _n: notify::Outgoing) -> Result<notify::Sent, String> {
        Err("notifications are not available here".into())
    }
    /// Cancel a scheduled notification.
    fn cancel_notification(&self, _session_id: &str, _id: u64) -> Result<(), String> {
        Err("notifications are not available here".into())
    }
    /// Saved values a file shown in the chat is checked for: (what it is,
    /// the value, never shared).
    fn share_patterns(&self) -> Vec<(String, String, bool)> {
        Vec::new()
    }
    /// Copy a file into the chat as a download (`share_file`; the tool has
    /// checked the path). Blocking: call it off the async runtime.
    /// `held_ok`: the user agreed to share a file holding their saved
    /// passwords or keys ([`share::Refusal::Holds`]).
    fn share_file(
        &self,
        _session_id: &str,
        _path: &Path,
        _file: &std::fs::File,
        _name: &str,
        _held_ok: bool,
    ) -> Result<tessera_proto::SharedFile, share::Refusal> {
        Err(share::Refusal::Failed(
            "sharing files is not available here".into(),
        ))
    }
    /// The user's machines (`machines` tool).
    fn machines(&self) -> Vec<tessera_proto::MachineInfo> {
        Vec::new()
    }
    /// The id of the last machine used in this chat, before any access checks.
    fn last_machine(&self, _session_id: &str, _require_unique: bool) -> Option<String> {
        None
    }
    /// Run one action on a machine and wait for its answer.
    fn machine_call(
        &self,
        _call: machines::MachineCall,
    ) -> BoxFuture<'static, Result<tessera_proto::NodeResult, machines::MachineCallError>> {
        Box::pin(async { Err("machines are not available here".into()) })
    }
    /// May this session use the machine (its "who can use it": any chat,
    /// or only certain bots), and how far (a bot's own access: read only,
    /// or as the machine allows)? `Err` says why not.
    fn machine_access(
        &self,
        _session_id: &str,
        _machine: &tessera_proto::MachineInfo,
    ) -> Result<tessera_proto::MachineAccess, String> {
        Err("machines are not available here".into())
    }
    /// A machine `bot` may do more on than this session's own bot, by name
    /// (asking that bot is a way to act there).
    fn bot_more_machines(&self, _session_id: &str, _bot: &str) -> Option<String> {
        None
    }
    /// Why nothing more runs for this session's turn: the user stopped
    /// Tessera on the computer this server runs on since it began (an
    /// approval answered meanwhile allows nothing).
    fn stopped_since_turn(&self, _session_id: &str) -> Option<String> {
        None
    }
    /// Tell a machine about an action refused (or declined) before it was
    /// sent, for its own log.
    fn machine_refused(
        &self,
        _session_id: &str,
        _machine: &str,
        _action: tessera_proto::NodeAction,
        _reason: &str,
    ) {
    }
}

/// A question for [`ToolHost::approve`].
#[derive(Clone)]
pub struct Approve {
    pub session_id: String,
    pub call_id: String,
    pub tool: String,
    /// One line: what is about to happen.
    pub summary: String,
    pub reason: String,
    /// What "Allow in this chat" covers.
    pub key: String,
    pub always: bool,
    /// Asked every time, whatever was allowed for the session before, and
    /// never remembered (a machine that asks before every action, or before
    /// risky ones: its own rule, not the chat's).
    pub once: bool,
    pub cancel: CancellationToken,
    /// Shown with the approval (`ApprovalRequest::arguments`).
    pub arguments: Value,
}

/// A bot that a change of the settings puts on another model.
#[derive(Debug, Clone, PartialEq)]
pub struct BotMove {
    pub bot_id: String,
    /// The bot as the user knows it.
    pub bot: String,
    /// The model its chats would switch to.
    pub model: tessera_proto::ModelRef,
}

/// The language servers and this session's standing with them, when on.
pub fn lsp_env(ctx: &ToolCtx) -> Option<(Arc<crate::lsp::LspManager>, crate::lsp::SessionEnv)> {
    let lsp = ctx.host.lsp()?;
    let may_start = lsp.may_start(ctx.host.permission(&ctx.session_id));
    let host = ctx.host.clone();
    let env = crate::lsp::SessionEnv {
        session: ctx.session_id.clone(),
        cwd: ctx.cwd.clone(),
        turn: ctx.host.turn(&ctx.session_id),
        sandbox: Arc::new(move || host.sandbox()),
        may_start,
    };
    Some((lsp, env))
}

/// Append diagnostics that arrived after an earlier edit's result.
pub fn attach_late_diagnostics(ctx: &ToolCtx, out: &mut ToolOutput) {
    let Some(lsp) = ctx.host.lsp() else { return };
    let turn = ctx.host.turn(&ctx.session_id);
    if let Some(text) = lsp.take_late(&ctx.session_id, turn, &ctx.cwd) {
        out.content.push(ContentPart::text(text));
    }
}

/// How much a permission mode lets through without asking.
pub fn permission_rank(mode: PermissionMode) -> u8 {
    match mode {
        PermissionMode::ReadOnly => 0,
        PermissionMode::Ask => 1,
        PermissionMode::Default => 2,
        PermissionMode::Auto => 3,
    }
}

/// `mode`, but never more than `ceiling`: work a session starts or hands off
/// must not run with more freedom than the session itself has.
pub fn cap_permission(mode: PermissionMode, ceiling: PermissionMode) -> PermissionMode {
    if permission_rank(mode) <= permission_rank(ceiling) {
        mode
    } else {
        ceiling
    }
}

/// A mode's name as the apps show it.
pub fn permission_name(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::ReadOnly => "Read-only",
        PermissionMode::Ask => "Ask me",
        PermissionMode::Default => "Default",
        PermissionMode::Auto => "YOLO",
    }
}

#[derive(Clone)]
pub struct ToolCtx {
    pub session_id: String,
    pub call_id: String,
    /// Seq of the assistant entry that requested this call.
    pub seq: u64,
    pub cwd: PathBuf,
    pub cancel: CancellationToken,
    pub host: Arc<dyn ToolHost>,
    pub progress: Arc<dyn Fn(&str) + Send + Sync>,
    /// Subagents may not spawn further subagents or change schedules.
    pub depth: u8,
    /// The approval key (`Risk::Ask`) this call was cleared for, by the user
    /// or the permission mode, so `run` can check it still covers the target.
    pub cleared: Option<String>,
    /// Captured before approval/queue waits; checked at each side effect.
    pub admission: admission::ActionAdmission,
}

impl ToolCtx {
    /// Recheck durable mutations in the host-side implementation too, not
    /// just while dispatching. Session bookkeeping deliberately does not use it.
    pub(crate) fn authorize_mutation(&self, tool: &dyn Tool, args: &Value) -> Result<(), String> {
        if tool.action_kind(args) != ToolKind::Write {
            return Ok(());
        }
        match permission_risk(tool, args, self, self.host.permission(&self.session_id)) {
            Risk::Block { reason } => return Err(reason),
            Risk::Ask { key, .. } if self.cleared.as_deref() != Some(&key) => {
                return Err("This change needs approval. Submit the exact change again.".into());
            }
            _ => {}
        }
        self.admission.check()
    }

    pub fn resolve(&self, p: &str) -> PathBuf {
        let p = crate::util::expand_home(p.trim());
        if p.is_absolute() { p } else { self.cwd.join(p) }
    }

    /// Path shown back to the model: relative to cwd when inside it.
    pub fn display(&self, p: &Path) -> String {
        p.strip_prefix(&self.cwd)
            .map(|r| r.display().to_string())
            .unwrap_or_else(|_| p.display().to_string())
    }
}

pub trait Tool: Send + Sync {
    fn name(&self) -> &'static str;
    fn description(&self) -> String;
    fn schema(&self) -> Value;
    fn kind(&self) -> ToolKind;
    /// A mixed tool may offer read actions while keeping mutating actions
    /// behind the same command/write permission floor.
    fn action_kind(&self, _args: &Value) -> ToolKind {
        self.kind()
    }
    /// Safe to run concurrently with other calls in the same batch.
    fn concurrent(&self, _args: &Value) -> bool {
        self.kind() == ToolKind::Read
    }
    /// Policy check (dangerous commands, writes outside the workspace…).
    fn assess(&self, _args: &Value, _ctx: &ToolCtx) -> Risk {
        Risk::None
    }
    /// One-line human summary for UIs and approvals.
    fn summary(&self, args: &Value) -> String {
        args.as_object()
            .and_then(|o| {
                o.values()
                    .find_map(|v| v.as_str().map(|s| crate::util::one_line(s, 80)))
            })
            .unwrap_or_default()
    }
    /// What an approval shows: everything the call would do, where the
    /// one-line summary leaves part of it out (a command's other lines).
    fn approval_summary(&self, args: &Value) -> String {
        self.summary(args)
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput>;
}

pub struct Registry {
    tools: Vec<Arc<Registered>>,
}

/// A tool with what a model is told of it: the same for as long as it is
/// there, so it is written down once.
pub struct Registered {
    tool: Arc<dyn Tool>,
    spec: OnceLock<ToolSpec>,
}

impl From<Arc<dyn Tool>> for Registered {
    fn from(tool: Arc<dyn Tool>) -> Self {
        let spec = OnceLock::new();
        Self { tool, spec }
    }
}

impl std::ops::Deref for Registered {
    type Target = dyn Tool;
    fn deref(&self) -> &Self::Target {
        &*self.tool
    }
}

impl Registered {
    pub fn spec(&self) -> &ToolSpec {
        self.spec.get_or_init(|| ToolSpec {
            name: self.tool.name().to_string(),
            description: self.tool.description(),
            parameters: self.tool.schema().into(),
        })
    }
}

impl Registry {
    pub fn builtin() -> Self {
        let tools: Vec<Arc<dyn Tool>> = vec![
            Arc::new(files::Read),
            Arc::new(files::Write),
            Arc::new(files::Edit),
            Arc::new(search::Grep),
            Arc::new(search::Glob),
            Arc::new(bash::Bash),
            Arc::new(bash::ReadOnlyBash),
            Arc::new(bash::Job),
            Arc::new(web::WebFetch),
            Arc::new(web::WebSearch),
            Arc::new(meta::Task),
            Arc::new(meta::MemoryTool),
            Arc::new(meta::SkillView),
            Arc::new(meta::SkillManage),
            Arc::new(meta::Recall),
            Arc::new(meta::Agent),
            Arc::new(meta::Agents),
            Arc::new(meta::Schedule),
            Arc::new(meta::MessageBot),
            Arc::new(board::Whiteboard),
            Arc::new(browser::BrowserTool),
            Arc::new(note::Note),
            Arc::new(notify::Notify),
            Arc::new(share::ShareFile),
            Arc::new(docs::Docs),
            Arc::new(secrets::SaveSecret),
            Arc::new(settings::Settings),
            // Offered only once the server knows a machine.
            Arc::new(machines::Machines),
            // Offered only while a machine that can do it has desktop control on.
            Arc::new(desktop::Desktop),
            // Offered only where a language server matched the session's
            // directory (see `Inner::tool_specs`).
            Arc::new(lsp::Lsp),
        ];
        Self {
            tools: (tools.into_iter()).map(|t| Arc::new(t.into())).collect(),
        }
    }

    pub fn add(&mut self, tool: Arc<dyn Tool>) {
        self.tools.retain(|t| t.name() != tool.name());
        self.tools.push(Arc::new(tool.into()));
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        let mut tools = self.tools.iter().map(|t| &t.tool);
        tools.find(|t| t.name() == name).cloned()
    }

    /// Tools offered to the model for a session. The set is fixed for the
    /// session's lifetime so provider prompt caches stay valid.
    pub fn specs(&self, mode: PermissionMode, depth: u8, memory: bool) -> Vec<ToolSpec> {
        self.available(mode, depth, memory)
            .map(|t| t.spec().clone())
            .collect()
    }

    pub fn available(
        &self,
        mode: PermissionMode,
        depth: u8,
        memory: bool,
    ) -> impl Iterator<Item = &Arc<Registered>> {
        self.tools.iter().filter(move |t| {
            if mode == PermissionMode::ReadOnly
                && matches!(t.kind(), ToolKind::Write | ToolKind::Exec)
            {
                return false;
            }
            if depth > 0
                && matches!(
                    t.name(),
                    "agent"
                        | "agents"
                        | "schedule"
                        | "memory"
                        | "skill_manage"
                        | "save_secret"
                        | "settings"
                )
            {
                return false;
            }
            if !memory && t.name() == "memory" {
                return false;
            }
            // Read-only helpers' command runner, in place of `bash`.
            if t.name() == bash::READ_ONLY_BASH && (mode != PermissionMode::ReadOnly || depth == 0)
            {
                return false;
            }
            // The restricted helper runner cannot start kept jobs; do not
            // advertise a controller for work it cannot own.
            if mode == PermissionMode::ReadOnly && depth > 0 && t.name() == "job" {
                return false;
            }
            true
        })
    }
}

/// Required string argument.
pub fn arg_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, ToolOutput> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ToolOutput::error(format!("Missing required string argument `{key}`.")))
}

pub fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub fn opt_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(|v| {
        v.as_u64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}

pub fn opt_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key)
        .and_then(|v| v.as_bool().or_else(|| v.as_str().map(|s| s == "true")))
}

/// Tessera's own credential and settings locations, with the exceptions
/// inside them that tools may still use (e.g. the skills directory).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Protected {
    pub roots: Vec<PathBuf>,
    pub except: Vec<PathBuf>,
}

impl Protected {
    /// Signing identities are never agent build inputs. Keep the default
    /// and any explicitly relocated toolchain's private key folder hidden.
    pub fn android_signing_dirs(home: Option<&Path>) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> = home
            .map(|h| h.join(".local/share/tessera-toolchain/android-user"))
            .into_iter()
            .collect();
        if let Some(toolchain) = std::env::var_os("TESSERA_TOOLCHAIN") {
            roots.push(PathBuf::from(toolchain).join("android-user"));
        }
        roots
    }

    /// `path` is inside a protected location (and not an exception).
    pub fn covers(&self, path: &Path) -> bool {
        self.covers_on(path, cfg!(windows))
    }

    /// [`canonical`](Self::canonical)`().covers(path)`, for a path that is
    /// resolved itself: the exceptions are only looked up when they matter.
    pub fn covers_resolved(&self, path: &Path) -> bool {
        self.covers_with(path, cfg!(windows), |p| canonical(p).into())
    }

    fn covers_on(&self, path: &Path, windows: bool) -> bool {
        self.covers_with(path, windows, |p| p.into())
    }

    fn covers_with(
        &self,
        path: &Path,
        windows: bool,
        place: impl for<'a> Fn(&'a Path) -> std::borrow::Cow<'a, Path>,
    ) -> bool {
        let under = |root: &Path, fold_case| {
            #[cfg(test)]
            crate::platform::counted::note("compared with what is protected", path);
            if windows {
                let norm = |p: &Path| {
                    crate::platform::windows_policy_path(&p.to_string_lossy(), fold_case)
                };
                Path::new(&norm(path)).starts_with(norm(root))
            } else {
                path.starts_with(root)
            }
        };
        // Protect all case spellings on Windows, but never widen exceptions:
        // Windows can opt a directory into case-sensitive names.
        self.roots.iter().any(|r| under(&place(r), true))
            && !self.except.iter().any(|e| under(&place(e), false))
    }

    /// What of it can matter for `root` (resolved, like these) and what is in
    /// it. Usually nothing: then a walk compares no entry with it.
    pub fn within(mut self, root: &Path) -> Self {
        // (Windows has more than one spelling for a place.)
        if !cfg!(windows) {
            self.roots
                .retain(|r| r.starts_with(root) || root.starts_with(r));
        }
        self
    }

    /// A directory walk should not enter `dir` (nothing allowed is inside).
    pub fn skips(&self, dir: &Path) -> bool {
        self.covers(dir) && !self.except.iter().any(|e| e.starts_with(dir))
    }

    /// Those of them that a link leads to (on another disk, say): the name
    /// and the real place.
    pub fn behind_links(&self) -> Vec<(PathBuf, PathBuf)> {
        let both = self.roots.iter().map(|p| (p.clone(), canonical(p)));
        let mut links: Vec<_> = both.filter(|(name, real)| name != real).collect();
        links.dedup();
        links
    }

    /// The same locations under their real names too, for what is compared
    /// with them may say either: a resolved path, or a command as it is
    /// written.
    pub fn under_both_names(mut self, links: &[(PathBuf, PathBuf)]) -> Self {
        for list in [&mut self.roots, &mut self.except] {
            for (name, real) in links {
                let inside = list.iter().filter_map(|p| p.strip_prefix(name).ok());
                let more: Vec<PathBuf> = inside
                    .map(|rest| real.components().chain(rest.components()).collect())
                    .collect();
                list.extend(more);
            }
        }
        self
    }

    /// The same locations with symlinks resolved, to compare against
    /// canonical paths.
    pub fn canonical(&self) -> Self {
        Self {
            roots: self.roots.iter().map(|p| canonical(p)).collect(),
            except: self.except.iter().map(|p| canonical(p)).collect(),
        }
    }

    /// A shell command line that names a protected location.
    pub fn mentioned_in(&self, cmd: &str) -> bool {
        if cfg!(windows) {
            let vars: Vec<(&str, String)> = ["APPDATA", "LOCALAPPDATA", "USERPROFILE"]
                .into_iter()
                .filter_map(|v| Some((v, std::env::var(v).ok().filter(|s| !s.is_empty())?)))
                .collect();
            return self.mentioned_in_windows(cmd, &vars);
        }
        // As it is written, and as the shell takes it apart: without quotes
        // and backslashes (`~/Library/Application\ Support`).
        let read: String = cmd
            .chars()
            .filter(|c| !matches!(c, '\\' | '"' | '\''))
            .collect();
        let home = dirs::home_dir();
        [cmd, &read]
            .iter()
            .any(|text| self.named_in(text, home.as_deref(), cfg!(target_os = "macos")))
    }

    /// `any_case`: the disk takes `~/library` for `~/Library` (a Mac's).
    fn named_in(&self, cmd: &str, home: Option<&Path>, any_case: bool) -> bool {
        let forms = |p: &Path| {
            let mut v = vec![p.to_string_lossy().to_string()];
            if let Some(r) = home.and_then(|h| p.strip_prefix(h).ok()) {
                v.push(format!("~/{}", r.display()));
                v.push(format!("$HOME/{}", r.display()));
                v.push(format!("${{HOME}}/{}", r.display()));
            }
            v
        };
        let mut text = straight(cmd, "/");
        for e in &self.except {
            for f in forms(e) {
                without_readable(&mut text, &f);
            }
        }
        // The variable itself is withheld from commands; using it is still
        // a sign of reaching for the store (naming it, e.g. in a grep, is not).
        if text.contains("$TESSERA_HOME") || text.contains("${TESSERA_HOME") {
            return true;
        }
        // (Only here: what may be used is never more than what is written.)
        let fold = |s: String| if any_case { s.to_lowercase() } else { s };
        let text = fold(text);
        self.roots
            .iter()
            .flat_map(|r| forms(r))
            .any(|f| names_path(&text, &fold(f)))
    }
}

impl Protected {
    /// [`mentioned_in`](Self::mentioned_in) on Windows, where paths ignore
    /// letter case, take either slash, and come in many spellings: `C:\…`,
    /// `C:/…`, Git Bash's `/c/…` and `$APPDATA/…`, `%APPDATA%\…`,
    /// `$env:APPDATA\…`, `~\…`.
    /// `vars`: the folders those variables name (APPDATA, LOCALAPPDATA,
    /// USERPROFILE).
    pub fn mentioned_in_windows(&self, cmd: &str, vars: &[(&str, String)]) -> bool {
        let norm = |s: &str| s.to_lowercase().replace('/', "\\");
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(k, v)| (k.to_lowercase(), norm(v).trim_end_matches('\\').to_string()))
            .collect();
        let forms = |p: &Path| {
            let full = norm(&p.to_string_lossy());
            let mut v = vec![full.clone()];
            let b = full.as_bytes();
            if b.len() > 2 && b[1] == b':' {
                // Git Bash: /c/Users/…
                v.push(format!("\\{}{}", &full[..1], &full[2..]));
            }
            for (k, base) in &vars {
                if let Some(rest) = full
                    .strip_prefix(base.as_str())
                    .filter(|r| r.starts_with('\\'))
                {
                    v.push(format!("%{k}%{rest}"));
                    v.push(format!("$env:{k}{rest}"));
                    v.push(format!("${{env:{k}}}{rest}"));
                    // Git Bash has them too.
                    v.push(format!("${k}{rest}"));
                    v.push(format!("${{{k}}}{rest}"));
                    if k == "userprofile" {
                        v.push(format!("~{rest}"));
                        v.push(format!("$home{rest}"));
                        v.push(format!("${{home}}{rest}"));
                    }
                }
            }
            v
        };
        let named = |text: &str| {
            let mut text = straight(&norm(text), "\\");
            for e in &self.except {
                for f in forms(e) {
                    without_readable(&mut text, &f);
                }
            }
            ["env:", "%", "$", "${"]
                .iter()
                .any(|sign| text.contains(&format!("{sign}tessera_home")))
                || self
                    .roots
                    .iter()
                    .any(|r| forms(r).iter().any(|f| names_path(&text, f)))
        };
        // As it is written, and as the shells take it apart: what
        // `Join-Path` makes one path of, without quotes and the signs cmd
        // (`^`) and PowerShell (a backtick) take away, and as Git Bash reads
        // backslashes (`Ann\ Lee`, `C:\\Users`).
        static JOIN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            let word = r#"("[^"]*"|'[^']*'|[^\s;|&()]+)"#;
            let join =
                format!(r"(?i)\bjoin-path\s+(?:-path\s+)?{word}[\s,]+(?:-childpath\s+)?{word}");
            regex::Regex::new(&join).expect("Join-Path")
        });
        let read = JOIN.replace_all(cmd, r"$1\$2");
        let read = read.replace(['"', '\'', '^', '`'], "");
        let (mut bash, mut signs) = (String::new(), read.chars());
        while let Some(c) = signs.next() {
            bash.extend(if c == '\\' { signs.next() } else { Some(c) });
        }
        named(cmd) || named(&read) || named(&bash)
    }
}

/// `a//b/./c` as `a/b/c`: what stands between two names is one sign (`slash`).
fn straight(text: &str, slash: &str) -> String {
    let mut text = text.to_string();
    for more in [format!("{slash}{slash}"), format!("{slash}.{slash}")] {
        while text.contains(&more) {
            text = text.replace(&more, slash);
        }
    }
    text
}

/// Takes out of `text` the places that may be read (`folder`, one spelling of
/// one), except where `..` leads out of it again: that is no permission for
/// what lies beside it. In doubt it stays: only a sign that ends the command
/// or a quote ends the path, as a name may have spaces in it.
fn without_readable(text: &mut String, folder: &str) {
    let mut at = 0;
    while let Some(i) = text[at..].find(folder) {
        let start = at + i;
        let end = start + folder.len();
        let path = text[end..]
            .split(|c: char| "\"';|&<>\n".contains(c))
            .next()
            .unwrap_or("");
        let leads_out = path.split(['/', '\\']).skip(1).any(|part| {
            let mut words = part.split(|c: char| c.is_whitespace() || "()=`".contains(c));
            words.next() == Some("..")
        });
        if leads_out || goes_on(path) {
            at = end;
        } else {
            text.replace_range(start..end, "");
            at = start;
        }
    }
}

/// `rest`, right behind a path, makes another name of its last part.
fn goes_on(rest: &str) -> bool {
    let next = rest.chars().next();
    next.is_some_and(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `text` mentions `path` itself (or something inside it), not a sibling
/// that merely starts the same (`~/.local/share/tessera-toolchain`).
fn names_path(text: &str, path: &str) -> bool {
    text.match_indices(path)
        .any(|(i, _)| !goes_on(&text[i + path.len()..]))
}

/// Where file tools may write (Settings → Privacy & safety).
#[derive(Debug, Clone)]
pub struct WriteAccess {
    /// Folder rules (canonical paths): `true` = writable without asking,
    /// `false` = read-only. The most specific one applies.
    pub folders: Vec<(PathBuf, bool)>,
    /// Ask before writing outside the working directory and `folders`.
    pub ask_outside: bool,
}

impl Default for WriteAccess {
    fn default() -> Self {
        Self {
            folders: Vec::new(),
            ask_outside: true,
        }
    }
}

impl WriteAccess {
    /// The rule of the most specific folder holding `path` (canonical).
    pub fn rule(&self, path: &Path) -> Option<bool> {
        self.folders
            .iter()
            .filter(|(f, _)| path.starts_with(f))
            .max_by_key(|(f, _)| f.components().count())
            .map(|(_, w)| *w)
    }
}

/// Replace known secret values, and anything that looks like a credential,
/// before tool output can reach a model.
pub fn redact(text: &str, secrets: &Known) -> String {
    scrub_patterns(&redact_known(text, secrets))
}

/// Replace only the values Tessera knows are secret.
///
/// Values of [`WHOLE_TOKEN_BELOW`] characters or fewer are replaced only
/// where they stand as a whole token: a short PIN or password must not eat
/// parts of ordinary words or numbers ("anon" stays in "anonymous"). Longer
/// values (keys, tokens, passwords and their encodings) are replaced
/// wherever they appear, even glued to other text.
pub fn redact_known(text: &str, secrets: &Known) -> String {
    let mut out = text.to_string();
    if !secrets.any_in(text) {
        return out;
    }
    for s in secrets.longest_first() {
        #[cfg(test)]
        redaction::PASSES.set(redaction::PASSES.get() + 1);
        if !out.contains(s) {
            continue;
        }
        out = if s.chars().count() < WHOLE_TOKEN_BELOW {
            replace_whole_tokens(&out, s, "[REDACTED]").unwrap_or(out)
        } else {
            out.replace(s, "[REDACTED]")
        };
    }
    out
}

/// Known secret values shorter than this are matched as whole tokens only.
/// Encoded forms are never this short (see `auth::encoded_forms`).
pub const WHOLE_TOKEN_BELOW: usize = 8;

/// `text` with every whole-token occurrence of `value` replaced by `with`,
/// or `None` if there is none. A value that starts (ends) with a letter,
/// digit or `_` must not continue a longer word on that side.
pub fn replace_whole_tokens(text: &str, value: &str, with: &str) -> Option<String> {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    if value.is_empty() {
        return None;
    }
    let first = value.chars().next().is_some_and(word);
    let last = value.chars().last().is_some_and(word);
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    let mut changed = false;
    for (i, _) in text.match_indices(value) {
        if i < at {
            continue;
        }
        let before = text[..i].chars().last();
        let after = text[i + value.len()..].chars().next();
        if (first && before.is_some_and(word)) || (last && after.is_some_and(word)) {
            continue;
        }
        out.push_str(&text[at..i]);
        out.push_str(with);
        at = i + value.len();
        changed = true;
    }
    out.push_str(&text[at..]);
    changed.then_some(out)
}

/// High-confidence credential formats. Values are replaced; names are kept so
/// the agent still understands the structure of a config file.
pub fn scrub_patterns(text: &str) -> String {
    scrub(text, None)
}

/// Like `scrub_patterns`, but recognise expressions in the model's own arguments.
pub fn scrub_authored(text: &str, source: bool) -> String {
    scrub(text, Some(source))
}

pub fn redact_authored(text: &str, secrets: &Known, source: bool) -> String {
    scrub_authored(&redact_known(text, secrets), source)
}

fn exempt(v: &str) -> bool {
    v.contains("REDACTED")
        || v.starts_with('$')
        || v.starts_with("${")
        || v == "true"
        || v == "false"
        || v.chars().all(|ch| ch.is_ascii_digit())
}

/// `text` with every match of `tokens` hidden, then every one of `jwt`.
///
/// Both ask whether a word ends at a place. In a text with a letter or sign
/// beyond ASCII ("ü", "→") the search has only its slowest way to answer
/// that, a thousand instructions a byte. So there they get to see only what
/// could be a token, together with what stands before and after it.
fn without_tokens<'a>(
    text: &'a str,
    tokens: &regex::Regex,
    jwt: &regex::Regex,
) -> std::borrow::Cow<'a, str> {
    static SIGN: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(&secrets::token_signs()).unwrap());
    let hide = |part: &str| {
        #[cfg(test)]
        redaction::LOOKED_AT.set(redaction::LOOKED_AT.get() + part.len());
        let part = tokens.replace_all(part, "[REDACTED]");
        jwt.replace_all(&part, "[REDACTED]").into_owned()
    };
    let mut sign = SIGN.find(text);
    if sign.is_none() {
        return text.into();
    }
    if text.is_ascii() {
        return hide(text).into();
    }
    let ends = |c: char| !(c.is_ascii_alphanumeric() || "_-.:".contains(c));
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    while let Some(m) = sign {
        let before = text[done..m.start()].rfind(ends).map_or(done, |i| done + i);
        let start = before
            + text[before..]
                .chars()
                .next()
                .filter(|c| ends(*c))
                .map_or(0, char::len_utf8);
        let end = text[m.end()..]
            .find(ends)
            .map_or(text.len(), |i| m.end() + i);
        let after = end + text[end..].chars().next().map_or(0, char::len_utf8);
        let hidden = hide(&text[before..after]);
        out.push_str(&text[done..start]);
        out.push_str(&hidden[start - before..hidden.len() - (after - end)]);
        done = end;
        sign = SIGN.find_at(text, done);
    }
    out.push_str(&text[done..]);
    out.into()
}

fn scrub(text: &str, authored: Option<bool>) -> String {
    static RES: OnceLock<[regex::Regex; 4]> = OnceLock::new();
    let [private_key, tokens, jwt, assign] = RES.get_or_init(|| {
        [
            regex::Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----").unwrap(),
            regex::Regex::new(&secrets::token_pattern()).unwrap(),
            regex::Regex::new(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b").unwrap(),
            regex::Regex::new(
                r#"(?im)^(\s*(?:export\s+)?["']?[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|private[_-]?key|access[_-]?key|client[_-]?secret|auth)[A-Za-z0-9_.-]*["']?\s*[=:]\s*)(["']?(?:(?:Bearer|Basic|Token)\s+)?)([^\s"'#]{6,})"#,
            )
            .unwrap(),
        ]
    });
    let out = private_key.replace_all(text, "[REDACTED PRIVATE KEY]");
    let out = without_tokens(&out, tokens, jwt);
    if let Some(source) = authored {
        return authored::assignments(&out, assign, source);
    }
    let out = assign.replace_all(&out, |c: &regex::Captures| {
        if exempt(&c[3]) {
            c[0].to_string()
        } else {
            format!("{}{}[REDACTED]", &c[1], &c[2])
        }
    });
    out.into_owned()
}

/// Paths that hold credentials of other programs: reading them needs approval.
pub fn credential_file(p: &std::path::Path) -> bool {
    // (Where the home folder is matters for one name.)
    let home = cfg!(windows) || p.file_name().is_some_and(|n| n == ".npmrc");
    let home = home.then(dirs::home_dir).flatten();
    credential_file_on(p, cfg!(windows), home.as_deref())
}

fn credential_file_on(p: &Path, windows: bool, home: Option<&Path>) -> bool {
    let normalize = |p: &Path| {
        let s = p.to_string_lossy();
        if windows {
            crate::platform::windows_policy_path(&s, true)
        } else {
            s.into_owned()
        }
    };
    let s = normalize(p);
    let normalized = Path::new(&s);
    let name = normalized
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    (s.contains("/.ssh/") && (name.starts_with("id_") && !name.ends_with(".pub")))
        || s.ends_with("/.aws/credentials")
        || s.ends_with("/.netrc")
        || s.ends_with("/.config/gh/hosts.yml")
        || s.ends_with("/.docker/config.json")
        || s.ends_with("/.kube/config")
        || s.contains("/.gnupg/")
        || s.ends_with("/.git-credentials")
        || s.ends_with("/.codex/auth.json")
        || s.contains("/.password-store/")
        // Claude Code's sign-in: `~/.claude`'s, and each other account's own
        // folder's (`CLAUDE_CONFIG_DIR`).
        || name == ".credentials.json"
        || s.ends_with("/.pypirc")
        || s.ends_with("/.pgpass")
        || s.ends_with("/.cargo/credentials.toml")
        || s.ends_with("/.cargo/credentials")
        || s.contains("/.config/rclone/")
        // A project's own .npmrc usually holds settings; the one in the
        // home folder holds registry tokens.
        || (windows && (s.ends_with("/_netrc") || s.ends_with("/gh/hosts.yml") || s.ends_with("/rclone/rclone.conf")))
        || (name == ".npmrc"
            && home.is_some_and(|h| normalized.parent() == Some(Path::new(&normalize(h)))))
}

/// Claude's login is never an agent capability. Check obvious spellings
/// before resolving paths, without opening anything in its account folder.
pub fn claude_state_path(path: &Path) -> bool {
    claude_state_path_on(path, cfg!(windows), dirs::home_dir().as_deref())
}

pub(crate) fn claude_state_path_on(path: &Path, windows: bool, home: Option<&Path>) -> bool {
    let normalize = |p: &Path| {
        if windows {
            PathBuf::from(crate::platform::windows_policy_path(
                &p.to_string_lossy(),
                true,
            ))
        } else {
            p.to_path_buf()
        }
    };
    let path = normalize(path);
    // Whether it is in the account folder of `home`; none if it isn't below that.
    let account_of = |home: &Path| {
        let below = path.strip_prefix(normalize(home)).ok()?;
        let first = below.components().next()?.as_os_str();
        Some(first.to_string_lossy().starts_with(".claude"))
    };
    path.file_name().is_some_and(|n| n == ".credentials.json")
        || home.is_some_and(|home| {
            // (The home folder can be a link. Looked up only where that matters.)
            account_of(home).unwrap_or_else(|| {
                path.to_string_lossy().contains(".claude")
                    && account_of(&canonical(home)) == Some(true)
            })
        })
}

/// Blocks tools from the harness's own credential store and asks before
/// other credential files are read.
pub fn path_risk(path: &std::path::Path, ctx: &ToolCtx) -> Risk {
    if claude_state_path(path) {
        return Risk::Block { reason: "Refused: Claude Code owns its sign-in and account files; Tessera tools cannot access them.".into() };
    }
    let canon = canonical(path);
    if claude_state_path(&canon) {
        return Risk::Block { reason: "Refused: Claude Code owns its sign-in and account files; Tessera tools cannot access them.".into() };
    }
    let protected = ctx.host.protected_paths();
    if protected.covers(path) || protected.covers_resolved(&canon) {
        return Risk::Block {
            reason: "Refused: that is Tessera's own credential, session and settings store. Use the `settings` tool for its settings.".into(),
        };
    }
    if ctx.host.other_chats_upload(&ctx.session_id, &canon) {
        return Risk::Block {
            reason: "Refused: those are files the user attached to another chat.".into(),
        };
    }
    if credential_file(&canon) {
        return Risk::Ask {
            reason: format!(
                "Reads a file that holds passwords or keys\n{}",
                canon.display()
            ),
            key: format!("cred:{}", canon.display()),
        };
    }
    Risk::None
}

/// An opened object's resolved location. Do not resolve its name again: a
/// replaced symlink is a different object and cannot change this authority.
pub(crate) fn opened_path_risk(path: &Path, ctx: &ToolCtx) -> Risk {
    risk_for_opened_location(
        path,
        &ctx.host.protected_paths(),
        ctx.host.other_chats_upload(&ctx.session_id, path),
    )
}

fn risk_for_opened_location(path: &Path, protected: &Protected, other_upload: bool) -> Risk {
    let covered = protected.covers(path) || protected.covers_resolved(path);
    risk_of_place(path, covered, other_upload)
}

/// What decides in [`opened_path_risk`], as it is at this moment: looked up
/// once for several opened files. Two that are equal say the same about every
/// path.
#[derive(PartialEq)]
pub(crate) struct OpenedRules {
    named: Protected,
    resolved: Protected,
    uploads: PathBuf,
}

impl OpenedRules {
    pub fn now(ctx: &ToolCtx) -> Self {
        let named = ctx.host.protected_paths();
        Self {
            resolved: named.canonical(),
            named,
            uploads: canonical(&ctx.host.uploads_dir()),
        }
    }

    pub fn risk(&self, path: &Path, ctx: &ToolCtx) -> Risk {
        let covered = self.named.covers(path) || self.resolved.covers(path);
        let others = (ctx.host).in_others_upload(&ctx.session_id, &self.uploads, path);
        risk_of_place(path, covered, others)
    }
}

fn risk_of_place(path: &Path, covered: bool, other_upload: bool) -> Risk {
    if claude_state_path(path) {
        return Risk::Block { reason: "Refused: Claude Code owns its sign-in and account files; Tessera tools cannot access them.".into() };
    }
    if covered {
        return Risk::Block { reason: "Refused: that is Tessera's own credential, session and settings store. Use the `settings` tool for its settings.".into() };
    }
    if other_upload {
        return Risk::Block {
            reason: "Refused: those are files the user attached to another chat.".into(),
        };
    }
    if credential_file(path) {
        return Risk::Ask {
            reason: format!(
                "Reads a file that holds passwords or keys\n{}",
                path.display()
            ),
            key: format!("cred:{}", path.display()),
        };
    }
    Risk::None
}

/// Canonical form of a path that may not exist yet (resolves the longest
/// existing prefix, so symlinked parents can't dodge the checks).
pub fn canonical(path: &Path) -> PathBuf {
    // Nothing on the way to it, or to the first part that is missing, is a link.
    #[cfg(target_os = "linux")]
    if crate::platform::without_links(path).is_some() {
        return path.to_path_buf();
    }
    if let Ok(c) = crate::platform::canonicalize(path) {
        return c;
    }
    if goes_back(path) {
        return canonical_by_parts(path);
    }
    let mut rest = Vec::new();
    let mut cur = path.to_path_buf();
    while let Some(name) = cur.file_name().map(|n| n.to_os_string()) {
        rest.push(name);
        if !cur.pop() {
            break;
        }
        if let Ok(c) = crate::platform::canonicalize(&cur) {
            let mut out = c;
            for n in rest.iter().rev() {
                out.push(n);
            }
            return out;
        }
    }
    path.to_path_buf()
}

/// Whether there is a `..` in it.
fn goes_back(path: &Path) -> bool {
    (path.components()).any(|c| matches!(c, std::path::Component::ParentDir))
}

/// [`canonical`] for a path with a `..`: what is there is resolved, and a `..`
/// after a part that is missing takes that part back, as it does for programs
/// that go by its letters (`nothing/../file`).
fn canonical_by_parts(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            part => {
                out.push(part);
                if let Ok(there) = crate::platform::canonicalize(&out) {
                    out = there;
                }
            }
        }
    }
    out
}

/// Whether a path leads to two places: over a link and back with `..` the disk
/// goes another way than a program that takes the `..` out by its letters
/// first, as Claude Code and Google Antigravity do. No answer about the one
/// place is one about the other.
pub(crate) fn two_places(path: &Path) -> bool {
    goes_back(path) && canonical(path) != canonical(&parts::tidy(path))
}

/// Said of such a path.
pub(crate) const TWO_PLACES: &str =
    "Refused: with its `..` this path leads to two different places. Give it without `..`.";

/// Store oversized output as an artifact and return a head/tail view.
pub fn fit_output(text: &str, ctx: &ToolCtx, label: &str) -> (String, Option<String>) {
    // Artifacts are persisted before the engine's final output pass.
    let clean = redact_known(text, &ctx.host.secrets());
    let text = clean.as_str();
    let max = ctx.host.tool_output_limit(&ctx.session_id);
    if text.len() <= max {
        return (text.to_string(), None);
    }
    let artifact = ctx
        .host
        .store()
        .put_artifact(Some(&ctx.session_id), label, text.as_bytes())
        .ok();
    let (view, _) = crate::util::head_tail(text, max, 0.3);
    let note = match &artifact {
        Some(id) => format!(
            "\n\n[Output truncated. Full output ({} bytes) saved as artifact `{id}`; use recall with artifact=\"{id}\" and offset/grep to see more.]",
            text.len()
        ),
        None => String::new(),
    };
    (format!("{view}{note}"), artifact)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The app checks for each tool that whatever it is given stands on its
    /// card (`tests/ask-words.test.mjs`): that list has every field there is.
    #[test]
    fn the_list_the_cards_are_checked_with_has_every_tool_and_field() {
        let every: Value = serde_json::from_str(include_str!(
            "../../../../apps/tessera/ui/tests/fixtures/every-tool.json"
        ))
        .unwrap();
        for tool in Registry::builtin().tools {
            let schema = tool.schema();
            let fields = schema["properties"].as_object().unwrap();
            let missing: Vec<&String> = (fields.keys())
                .filter(|k| every[tool.name()].get(k.as_str()).is_none())
                .collect();
            assert!(missing.is_empty(), "{}: {missing:?}", tool.name());
        }
    }

    #[test]
    fn a_call_is_what_it_will_do_before_anyone_is_asked() {
        let patch = "*** Begin Patch\n*** Delete File: b.md\n*** End Patch";
        let made = |tool: &str, mut args: Value| as_it_runs(tool, &mut args).map(|()| args);
        assert_eq!(
            made(
                "browser",
                json!({"action": "click", "ref": "e7", "site": "wikipedia.org"})
            ),
            Ok(json!({"action": "click", "ref": "e7"}))
        );
        assert_eq!(
            made(
                "edit",
                json!({"path": "a.md", "patch": patch, "lines": null, "replace": []})
            ),
            Ok(json!({"path": "b.md", "patch": patch, "lines": null, "replace": []}))
        );
        for (tool, args) in [
            (
                "edit",
                json!({"path": "a", "patch": patch, "lines": [{"at": "1", "text": "x"}]}),
            ),
            (
                "edit",
                json!({"path": "a", "patch": patch, "replace": [{"old": "x", "new": "y"}]}),
            ),
            ("edit", json!({"path": "a", "patch": "nothing of the kind"})),
            (
                "machines",
                json!({"action": "edit", "path": "a", "old": "x", "new": "y",
                "lines": [{"at": "1", "text": "x"}]}),
            ),
            (
                "machines",
                json!({"action": "edit", "path": "a", "old": "x", "new": "y", "at": "1", "text": "z"}),
            ),
            (
                "machines",
                json!({"action": "edit", "path": "a", "old": "x", "new": "y", "at": 1}),
            ),
            (
                "edit",
                json!({"path": "a", "replace": [{"old": "x", "new": "y"},
                {"old": "x", "new": "y", "text": "z"}]}),
            ),
        ] {
            assert!(made(tool, args.clone()).is_err(), "{args}");
        }
        // What is all right stays as it is.
        for (tool, args) in [
            (
                "edit",
                json!({"path": "a", "tag": "A1", "lines": [{"at": "1", "text": "x"}]}),
            ),
            (
                "edit",
                json!({"path": "a", "patch": "", "replace": [{"old": "x", "new": "y"}]}),
            ),
            (
                "machines",
                json!({"action": "edit", "path": "a", "old": "x", "new": "y", "all": true, "at": ""}),
            ),
            (
                "mcp__shop__order",
                json!({"site": "north", "patch": "x", "lines": [1]}),
            ),
        ] {
            assert_eq!(made(tool, args.clone()), Ok(args));
        }
    }

    #[cfg(unix)]
    #[test]
    fn opened_location_authority_does_not_follow_a_replaced_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".netrc");
        let other = dir.path().join("ordinary.txt");
        std::fs::write(&path, "checked notes").unwrap();
        std::fs::write(&other, "ordinary notes").unwrap();
        let opened = file_object::Opened::open(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&other, &path).unwrap();
        assert!(matches!(
            risk_for_opened_location(&opened.path, &Protected::default(), false),
            Risk::Ask { .. }
        ));
        assert!(matches!(
            risk_for_opened_location(&opened.path, &Protected::default(), true),
            Risk::Block { .. }
        ));
        let protected = Protected {
            roots: vec![opened.path.clone()],
            except: Vec::new(),
        };
        assert!(matches!(
            risk_for_opened_location(&opened.path, &protected, false),
            Risk::Block { .. }
        ));
        assert_ne!(canonical(&path), opened.path);
    }
    #[test]
    fn windows_protected_roots_cannot_hide_behind_case_or_long_path_prefixes() {
        let protected = Protected {
            roots: vec![PathBuf::from(r"C:\Users\Ann\AppData\Roaming\tessera")],
            except: vec![PathBuf::from(
                r"C:\Users\Ann\AppData\Roaming\tessera\skills",
            )],
        };
        for path in [
            r"\\?\C:\Users\Ann\AppData\Roaming\tessera\auth.json",
            r"\\.\c:\users\ANN\APPDATA\roaming\TESSERA\auth.json",
        ] {
            assert!(protected.covers_on(Path::new(path), true), "{path}");
        }
        let long = format!(
            r"\\?\C:\Users\Ann\AppData\Roaming\tessera\{}\secret",
            "x".repeat(300)
        );
        assert!(protected.covers_on(Path::new(&long), true));
        assert!(!protected.covers_on(
            Path::new(r"\\?\C:\Users\Ann\AppData\Roaming\tessera\skills\test.md"),
            true
        ));
        assert!(
            protected.covers_on(
                Path::new(r"C:\Users\Ann\AppData\Roaming\tessera\SKILLS\secret"),
                true
            ),
            "never widen a case-sensitive exception"
        );
        assert!(!protected.covers_on(
            Path::new(r"C:\Users\Ann\AppData\Roaming\tessera-other\file"),
            true
        ));
        let unc = Protected {
            roots: vec![PathBuf::from(r"\\nas\share\tessera")],
            except: vec![],
        };
        for path in [
            r"\\?\UnC\nas\share\tessera\auth.json",
            r"\\.\UNC\nas\share\tessera\auth.json",
        ] {
            assert!(unc.covers_on(Path::new(path), true));
        }
    }
    #[test]
    fn windows_credentials_use_both_slashes_and_ignore_letter_case() {
        let home = Path::new(r"C:\Users\Ann");
        for path in [
            r"C:\Users\Ann\.SSH\ID_ED25519",
            r"C:/Users/Ann/.AWS/CREDENTIALS",
            r"C:\Users\Ann\_NETRC",
            r"C:\Users\Ann\.GIT-CREDENTIALS",
            r"C:\Users\Ann\.CARGO\CREDENTIALS.TOML",
            r"C:\Users\Ann\.CODEX\AUTH.JSON",
            r"C:\Users\Ann\AppData\Roaming\gh\hosts.yml",
            r"C:\Users\Ann\AppData\Roaming\rclone\rclone.conf",
            r"C:\Users\Ann\.CLAUDE\.CREDENTIALS.JSON",
            r"c:\USERS\ann\.NPMRC",
        ] {
            assert!(
                credential_file_on(Path::new(path), true, Some(home)),
                "{path}"
            );
        }
        for path in [
            r"C:\Users\Ann\.ssh\id_ed25519.PUB",
            r"C:\Users\Ann\project\.npmrc",
            r"C:\Users\Ann\notes.txt",
        ] {
            assert!(
                !credential_file_on(Path::new(path), true, Some(home)),
                "{path}"
            );
        }
        assert!(claude_state_path_on(
            Path::new(r"c:\USERS\ann\.CLAUDE\settings.json"),
            true,
            Some(home)
        ));
        assert!(claude_state_path_on(
            Path::new(r"D:\Claude Work\.CREDENTIALS.JSON"),
            true,
            Some(home)
        ));
        assert!(!claude_state_path_on(
            Path::new(r"C:\Users\Ann2\.claude\settings.json"),
            true,
            Some(home)
        ));
        assert!(claude_state_path_on(
            Path::new(r"\\?\C:\Users\Ann\.Claude\settings.json"),
            true,
            Some(home)
        ));
        assert!(claude_state_path_on(
            Path::new(r"\\.\C:\Users\Ann\.Claude\settings.json"),
            true,
            Some(home)
        ));
        assert!(!claude_state_path_on(
            Path::new("/tmp/.CREDENTIALS.JSON"),
            false,
            None
        ));
        // Linux keeps literal backslashes and case significant.
        assert!(!credential_file_on(
            Path::new(r"/tmp/.ssh\id_ed25519"),
            false,
            None
        ));
        assert!(!credential_file_on(
            Path::new("/tmp/.SSH/ID_ED25519"),
            false,
            None
        ));
    }

    /// Claude Code's sign-in, the usual account's and each other account's
    /// (its own `CLAUDE_CONFIG_DIR`), reads like any other program's.
    #[test]
    fn claude_sign_ins_are_credentials() {
        use std::path::Path;
        assert!(credential_file(Path::new(
            "/home/a/.claude/.credentials.json"
        )));
        assert!(credential_file(Path::new(
            "/home/a/.local/share/tessera-claude/claude-code-work/.credentials.json"
        )));
        assert!(!credential_file(Path::new(
            "/home/a/.local/share/tessera-claude/claude-code-work/settings.json"
        )));
        assert!(credential_file(Path::new("/home/a/.netrc")));
    }

    #[test]
    fn windows_spellings_of_tesseras_folder_are_caught() {
        let p = Protected {
            roots: vec![PathBuf::from(r"C:\Users\Ann Lee\AppData\Roaming\tessera")],
            except: vec![PathBuf::from(
                r"C:\Users\Ann Lee\AppData\Roaming\tessera\uploads",
            )],
        };
        let vars = [
            ("APPDATA", r"C:\Users\Ann Lee\AppData\Roaming".to_string()),
            ("USERPROFILE", r"C:\Users\Ann Lee".to_string()),
        ];
        for cmd in [
            r#"type "C:\Users\Ann Lee\AppData\Roaming\tessera\auth.json""#,
            r"Get-Content c:/users/ann lee/appdata/roaming/TESSERA/auth.json",
            r"cat /c/Users/Ann Lee/AppData/Roaming/tessera/auth.json",
            r"type %APPDATA%\tessera\auth.json",
            r"Get-Content $env:APPDATA\tessera\auth.json",
            r"Get-Content ${env:AppData}/tessera/tessera.db",
            r"Get-ChildItem ~\AppData\Roaming\tessera",
            r"Get-Content $HOME\AppData\Roaming\tessera\auth.json",
            r"dir $env:TESSERA_HOME",
            r"dir ${env:TESSERA_HOME}",
            r"cd %TESSERA_HOME:~0,99%",
            // Git Bash knows the same variables by its own signs.
            r#"cat "$APPDATA/tessera/auth.json""#,
            r"cat ${APPDATA}/tessera/auth.json",
            r#"cat "${HOME}/AppData/Roaming/tessera/auth.json""#,
            r"cat C:\\Users\\Ann\ Lee\\AppData\\Roaming\\tessera\\auth.json",
            r"type %APPDATA%\.\tessera\\auth.json",
            // What may be read is no way back into what may not.
            r"type %APPDATA%\tessera\uploads\..\auth.json",
            r"type %APPDATA%\tessera\uploads.old\x",
            r"cat '/c/Users/Ann Lee/AppData/Roaming/tessera/uploads/s1/../../auth.json'",
            r"dir ~\AppData\Roaming\tessera\uploads; type $env:APPDATA/tessera/uploads/../tessera.db",
            // Quotes, and what each shell takes a letter apart with.
            r#"cat "/c/Users/Ann Lee/AppData/Roaming/"tessera"/auth.json""#,
            r#"type "%APPDATA%"\tessera\auth.json"#,
            r"type %APPDATA%\tess^era\auth.json",
            r"Get-Content $env:APPDATA\tess`era\auth.json",
            r"cat /c/Users/Ann\ Lee/AppData/Roaming/tesse\ra/auth.json",
            r#"Get-Content (Join-Path $env:APPDATA "tessera\auth.json")"#,
            r"Get-ChildItem (Join-Path -Path $env:AppData -ChildPath tessera)",
        ] {
            assert!(p.mentioned_in_windows(cmd, &vars), "{cmd}");
        }
        for cmd in [
            r"type %APPDATA%\tessera\uploads\s1\notes.txt",
            r#"Get-Content "$env:APPDATA\tessera\uploads\s1\my notes.txt""#,
            r"cat '/c/Users/Ann Lee/AppData/Roaming/tessera/uploads/s1/notes..txt'",
            r"dir %APPDATA%\tessera-backup",
            r"cargo build",
            r"Get-Content $env:APPDATA\Code\settings.json",
            r"Get-Content (Join-Path $env:APPDATA Code) # not tessera",
        ] {
            assert!(!p.mentioned_in_windows(cmd, &vars), "{cmd}");
        }
    }

    #[test]
    fn a_question_covering_several_things_is_split_but_paths_never_are() {
        assert_eq!(key_parts("bash:sudo"), ["bash:sudo"]);
        assert_eq!(
            key_parts("bash:git-push+bash:sudo+secret:GH_TOKEN"),
            ["bash:git-push", "bash:sudo", "secret:GH_TOKEN"]
        );
        for whole in [
            "write:/home/u/a\0write:/home/u/.bashrc",
            "bash:sudo+write:/x",
            "secret:A+B",
            "write-dir:/tmp/c++",
        ] {
            assert_eq!(key_parts(whole), [whole]);
        }
    }

    #[test]
    fn credentials_are_scrubbed_but_structure_survives() {
        let text = "\
OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123
export GITHUB_TOKEN=\"ghp_abcdefghijklmnopqrstuvwxyz0123456789\"
aws = AKIAIOSFODNN7EXAMPLE
db_password: testpw2testpw2
jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJleGFtcGxlLXVzZXIifQ.EXAMPLE_TEST_SIGNATURE_NOT_REAL
-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAA
-----END OPENSSH PRIVATE KEY-----
PORT=8080
DEBUG=true
TOKEN_URL=$AUTH_URL
Authorization = \"Bearer abcdef0123456789xyz\"
";
        let out = scrub_patterns(text);
        for secret in [
            "sk-proj-abc",
            "ghp_abc",
            "AKIAIOSFODNN7",
            "testpw2",
            "eyJhbGci",
            "b3BlbnNzaC1",
            "abcdef0123456789xyz",
        ] {
            assert!(!out.contains(secret), "{secret} survived:\n{out}");
        }
        // Names, harmless values and references stay readable.
        for kept in [
            "OPENAI_API_KEY=",
            "export GITHUB_TOKEN=",
            "db_password:",
            "PORT=8080",
            "DEBUG=true",
            "TOKEN_URL=$AUTH_URL",
            "[REDACTED PRIVATE KEY]",
            "Authorization = \"Bearer [REDACTED]",
        ] {
            assert!(out.contains(kept), "{kept} missing:\n{out}");
        }
        assert_eq!(
            redact_known("a value-123456 b", &vec!["value-123456".into()].into()),
            "a [REDACTED] b"
        );
    }

    /// One of each kind of token, and what the patterns are asked with.
    fn token_samples() -> Vec<String> {
        let x = |n: usize| {
            "aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zZ"
                .chars()
                .cycle()
                .take(n)
                .collect::<String>()
        };
        let mut all: Vec<String> = [
            "sk-ant-",
            "sk-or-",
            "sk-proj-",
            "sk-svcacct-",
            "sk-admin-",
            "sk_live_",
            "sk_test_",
            "rk_live_",
            "rk_test_",
            "sk-",
            "github_pat_",
            "ghp_",
            "gho_",
            "ghu_",
            "ghs_",
            "ghr_",
            "glpat-",
            "xoxa-",
            "xoxb-",
            "xoxp-",
            "xoxr-",
            "xoxs-",
            "gsk_",
            "hf_",
            "r8_",
            "xai-",
            "pplx-",
            "tsr_",
        ]
        .iter()
        .map(|sign| format!("{sign}{}", x(44)))
        .collect();
        all.extend([
            format!("AIza{}", x(35)),
            format!("npm_{}", x(36)),
            format!("123456789:AA{}", x(33)),
            format!("AKIA{}", "ABCDEFGHIJKLMNOP"),
            format!("ASIA{}", "ABCDEFGHIJKLMNOP"),
            format!("eyJ{}.{}.{}", x(12), x(20), x(16)),
        ]);
        all
    }

    /// `scrub` as it was: each pattern through the whole text.
    fn hidden_in_the_whole(text: &str, tokens: &regex::Regex, jwt: &regex::Regex) -> String {
        let out = tokens.replace_all(text, "[REDACTED]");
        jwt.replace_all(&out, "[REDACTED]").into_owned()
    }

    fn token_patterns() -> [regex::Regex; 2] {
        let jwt = r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b";
        [&secrets::token_pattern(), jwt].map(|re| regex::Regex::new(re).unwrap())
    }

    #[test]
    fn every_kind_of_token_has_a_sign() {
        let samples = token_samples();
        // (Without the first and the last `\b(?:` and `)\b`: one alternative each.)
        let pattern = secrets::token_pattern();
        let kinds = &pattern[r"\b(?:".len()..pattern.len() - r")\b".len()];
        let (mut depth, mut from) = (0, 0);
        let mut each = Vec::new();
        for (i, c) in kinds.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                '|' if depth == 0 => {
                    each.push(&kinds[from..i]);
                    from = i + 1;
                }
                _ => {}
            }
        }
        each.push(&kinds[from..]);
        assert!(each.len() > 18, "{each:?}");
        for kind in each {
            let kind = regex::Regex::new(&format!("^(?:{kind})$")).unwrap();
            assert!(
                samples.iter().any(|s| kind.is_match(s)),
                "a sample for {kind}"
            );
        }
        for sample in samples {
            for text in [sample.clone(), format!("→ {sample} ü")] {
                let shown = scrub_patterns(&text);
                assert_eq!(shown, text.replace(&sample, "[REDACTED]"));
            }
        }
    }

    #[test]
    fn tokens_are_hidden_as_looking_through_the_whole_text_did() {
        use rand::{Rng, SeedableRng};
        let mut dice = rand::rngs::StdRng::seed_from_u64(26);
        let [tokens, jwt] = token_patterns();
        let mut pieces = token_samples();
        // Too short, cut in the middle, only the sign of one.
        let parts = pieces
            .iter()
            .flat_map(|s| [&s[..s.len() / 2], &s[..6], &s[4..]]);
        let parts: Vec<String> = parts.map(str::to_string).collect();
        pieces.extend(parts);
        // What a word goes on with, or doesn't.
        let between =
            "ü é → ✓ ٣ ſ \u{212a} \u{301} \u{200d} 一 . : - _ a 7 / + = \" ' [ ] ( , \n \r\n \t";
        let between: Vec<&str> = between
            .split(' ')
            .chain([" ", "", "", "task-", "REDACTED"])
            .collect();
        let (mut hid, mut beyond) = (0, 0);
        for _ in 0..4_000 {
            let mut text = String::new();
            for _ in 0..dice.random_range(1..7) {
                text.push_str(between[dice.random_range(0..between.len())]);
                text.push_str(&pieces[dice.random_range(0..pieces.len())]);
                text.push_str(between[dice.random_range(0..between.len())]);
            }
            let was = hidden_in_the_whole(&text, &tokens, &jwt);
            assert_eq!(without_tokens(&text, &tokens, &jwt), was, "{text:?}");
            hid += usize::from(was != text);
            beyond += usize::from(!text.is_ascii());
        }
        assert!(hid > 1_000 && beyond > 1_000, "{hid} {beyond}");
    }

    #[test]
    fn only_what_could_be_a_token_goes_through_the_patterns() {
        let line = "2026-12-26 04:40:11 INFO task-17 disk-sda1: the garden is watered ✓\n";
        let mut log = line.repeat(400);
        redaction::LOOKED_AT.set(0);
        assert_eq!(scrub_patterns(&log), log);
        let looked_at = redaction::LOOKED_AT.replace(0);
        assert!(looked_at < log.len() / 3, "{looked_at} of {}", log.len());
        // Nothing in it that a token has: neither pattern is asked at all.
        log = log.replace("sk-", " ");
        assert_eq!(scrub_patterns(&log), log);
        assert_eq!(redaction::LOOKED_AT.get(), 0);
    }

    #[test]
    fn short_values_are_redacted_only_as_whole_tokens() {
        let s = |v: &[&str]| Known::from(v.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        // Never inside a longer word or number.
        let short = s(&["anon", "root", "4821", "pw!x"]);
        for kept in [
            "the canonical state; anonymous access",
            "systemd-fsckroot rooted 48210 x4821",
            "pw!xy",
        ] {
            assert_eq!(redact_known(kept, &short), kept);
        }
        assert_eq!(
            redact_known("uid=0(root) pin:4821 [anon] pw!x.", &short),
            "uid=0([REDACTED]) pin:[REDACTED] [[REDACTED]] [REDACTED]."
        );
        // A value ending in a symbol may be followed by anything.
        assert_eq!(redact_known("a=pw!xyz", &s(&["pw!"])), "a=[REDACTED]xyz");
        // Long values go wherever they are, glued to other text or not.
        let long = s(&["tok-9f8e7d6c", "zz12"]);
        assert_eq!(
            redact_known("Xtok-9f8e7d6cY zz12 zz123", &long),
            "X[REDACTED]Y [REDACTED] zz123"
        );
        assert_eq!(
            redact_known("same", &s(&["", "same", "same"])),
            "[REDACTED]"
        );
    }

    #[test]
    fn android_signing_keys_are_protected_without_hiding_the_sdk() {
        let p = Protected {
            roots: Protected::android_signing_dirs(Some(Path::new("/home/build"))),
            except: Vec::new(),
        };
        assert!(p.covers(Path::new(
            "/home/build/.local/share/tessera-toolchain/android-user/tessera-sideload.jks"
        )));
        assert!(p.covers(Path::new(
            "/home/build/.local/share/tessera-toolchain/android-user/tessera-sideload.pass"
        )));
        assert!(!p.covers(Path::new(
            "/home/build/.local/share/tessera-toolchain/android-sdk"
        )));
    }

    #[test]
    fn protected_locations_and_exceptions() {
        let p = Protected {
            roots: vec![
                "/h/.local/share/tessera".into(),
                "/h/.config/tessera".into(),
            ],
            except: vec!["/h/.config/tessera/skills".into()],
        };
        assert!(p.covers(Path::new("/h/.local/share/tessera/auth.json")));
        assert!(p.covers(Path::new("/h/.config/tessera/config.toml")));
        assert!(!p.covers(Path::new("/h/.config/tessera/skills/x/SKILL.md")));
        assert!(!p.covers(Path::new("/h/.local/share/other")));
        // Walks skip hidden trees but still enter one that holds an exception.
        assert!(p.skips(Path::new("/h/.local/share/tessera")));
        assert!(!p.skips(Path::new("/h/.config/tessera")));
        assert!(p.mentioned_in("cat /h/.config/tessera/config.toml"));
        assert!(!p.mentioned_in("ls /h/.config/tessera/skills/x"));
        assert!(p.mentioned_in("cat /h/.config/tessera/skills/../config.toml | head"));
        assert!(p.mentioned_in("cat '/h/.config/tessera/skills/demo/../../config.toml'"));
        assert!(p.mentioned_in(
            "ls /h/.config/tessera/skills/x; cat /h/.config/tessera/skills/../config.toml"
        ));
        // Using the variable counts; naming it (a grep, a test run) doesn't.
        assert!(p.mentioned_in("cat $TESSERA_HOME/auth.json"));
        assert!(p.mentioned_in("ls ${TESSERA_HOME:-x}"));
        assert!(!p.mentioned_in("TESSERA_HOME=/tmp/x cargo test; grep -rn TESSERA_HOME src"));
        // A sibling that merely starts the same is not the store.
        assert!(!p.mentioned_in("source /h/.local/share/tessera-toolchain/env.sh"));
        assert!(p.mentioned_in("ls /h/.local/share/tessera; echo"));
        assert!(p.mentioned_in("tar czf x.tgz '/h/.local/share/tessera'"));
        // The shell puts together what quotes and backslashes take apart.
        assert!(p.mentioned_in(r#"cat /h/.local/share/"tessera"/auth.json"#));
        assert!(p.mentioned_in(r"cat /h/.config/tesse\ra/config.toml"));
        assert!(p.mentioned_in("cat '/h/.config/tessera/skills/x'/../../config.toml"));
        assert!(!p.mentioned_in(r#"ls "/h/.config/tessera/skills/my skill""#));
        assert!(p.mentioned_in(r#"cat "/h/.config/tessera/skills/my skill/../../config.toml""#));
        assert!(p.mentioned_in("x=$(ls /h/.config/tessera/skills/..)"));
        assert!(p.mentioned_in("cat /h/.config//tessera/./config.toml"));
        assert!(p.mentioned_in("cat /h/.config/tessera/skills.old/x"));
        assert!(!p.mentioned_in("cp /h/.config/tessera/skills/x/SKILL.md ../y; ls a/.."));
    }

    /// (On Windows its folders are judged by the test before.)
    #[cfg(unix)]
    #[test]
    fn a_macs_folders_have_a_space_and_any_letter_case() {
        let home = Path::new("/Users/me");
        let store = home.join("Library/Application Support/tessera");
        let p = Protected {
            except: vec![store.join("skills")],
            roots: vec![store],
        };
        let named = |cmd: &str| {
            let read = cmd.replace(['\\', '"', '\''], "");
            [cmd, &read]
                .iter()
                .any(|text| p.named_in(text, Some(home), true))
        };
        for cmd in [
            r"cat ~/Library/Application\ Support/tessera/auth.json",
            r#"cat "$HOME/Library/Application Support/tessera/auth.json""#,
            r#"cat ~/library/"application support"/TESSERA/auth.json"#,
            "cat '/users/me/Library/Application Support/tessera/skills/../auth.json'",
        ] {
            assert!(named(cmd), "{cmd}");
        }
        for cmd in [
            r"ls ~/Library/Application\ Support/tessera/skills/x",
            r"ls ~/Library/Application\ Support/tessera-other",
        ] {
            assert!(!named(cmd), "{cmd}");
        }
    }
}
