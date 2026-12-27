//! `machines`: the user's other computers that run `tessera node` (a desktop
//! with a fast CPU, a laptop…). List them, run commands there, read and
//! change files there, within what each machine allows.
//!
//! Every machine decides for itself (its scope is set only on that
//! computer and checked there on every action); this tool only checks the
//! reported scope first so a refusal comes before an approval, checks who
//! may use the machine (any chat, or only certain bots: the session's
//! acting bot, which subagents and scheduled duties carry) and how far that
//! bot may go there (its own access: none, read only, or as the machine
//! allows), and asks the user as the machine's "Ask first" choice and the
//! chat's mode say (the stricter wins). Approval cards name the machine:
//! "on Desktop: cargo build".

use std::sync::Arc;

use base64::Engine;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tessera_proto::{
    AdminAccess, ContentPart, DesktopOp, MachineAccess, MachineAsk, MachineInfo, MachinePreset,
    NodeAction, NodeImage, PermissionMode,
};
use tokio_util::sync::CancellationToken;

use super::{
    Approve, Risk, Tool, ToolCtx, ToolKind, ToolOutput, arg_str, opt_bool, opt_str, opt_u64,
};
use crate::auth::{SecretPlace, SecretUse};

/// One action for a machine, as the engine sends it.
#[derive(Clone)]
pub struct MachineCall {
    pub session_id: String,
    /// The machine's id.
    pub machine: String,
    pub action: NodeAction,
    /// The user approved it in the chat.
    pub approved: bool,
    /// What a command prints, for the agent,
    pub progress: Arc<dyn Fn(&str) + Send + Sync>,
    /// and as the person watching sees it (`redaction::Watched`).
    pub shown: Arc<dyn Fn(&str) + Send + Sync>,
    pub cancel: CancellationToken,
    /// Stored secrets a `run` gets there (only what this chat may use on
    /// this machine).
    pub env: tessera_proto::SecretEnv,
    /// The machine's count of its user's Stops when this was asked for.
    pub stops: Option<u32>,
}

/// A refusal before dispatch is known; silence after dispatch is not.
pub enum MachineCallError {
    NotSent(String),
    NoAnswer(String),
}

impl From<String> for MachineCallError {
    fn from(reason: String) -> Self {
        Self::NotSent(reason)
    }
}

impl From<&str> for MachineCallError {
    fn from(reason: &str) -> Self {
        reason.to_owned().into()
    }
}

impl MachineCallError {
    pub(crate) fn into_text(self) -> String {
        match self {
            Self::NotSent(text) | Self::NoAnswer(text) => text,
        }
    }
}

const ACTIONS: &[&str] = &["list", "run", "read", "ls", "write", "edit", "screenshot"];
/// For a command that was cut at the limit set there: it would be cut again.
pub(super) const OUTLIVE: &str =
    "Work that takes longer has to outlive its command: `docs scheduling`";
const BROWSER_GUIDE: &str = "With Web views on, use `browser open` with `on` set to this machine and `show` the tab. The user can choose ‘Show on <computer>’s screen’ in the tile, then ‘Back to the tile’ for agent control. See `docs browser`.";

pub struct Machines;

impl Tool for Machines {
    fn name(&self) -> &'static str {
        "machines"
    }
    fn description(&self) -> String {
        "The user's other computers. `list` shows what each allows. Use its own paths (absolute or `~/…`). \
         After `timeout` seconds a `run` continues as a `job`; the machine's own limit still applies. \
         `read` returns text or pictures. To add a file or folder directly under `~`, use `write`, not `run`. `screenshot` needs desktop control. `docs machines`."
            .into()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ACTIONS},
                "machine": {"type": "string", "description": "Name or id (else only or last used)"},
                "command": {"type": "string"},
                "description": {"type": "string", "description": super::bash::ABOUT_COMMAND},
                "cwd": {"type": "string", "description": "Working folder for run (default ~); must be allowed there"},
                "admin": {"type": "boolean", "description": "Allows explicit sudo outside the sandbox if enabled on that computer"},
                "timeout": {"type": "integer", "description": "Seconds to wait (default 120, max 3600)"},
                "window": {"type": "string", "description": "Screenshot window ID on Linux; omit for the screen"},
                "path": {"type": "string"},
                "offset": {"type": "integer"},
                "limit": {"type": "integer"},
                "content": {"type": "string"},
                "old": {"type": "string"},
                "new": {"type": "string"},
                "all": {"type": "boolean"}
            },
            "required": ["action"]
        })
    }
    fn kind(&self) -> ToolKind {
        // Reads and changes in one tool: the permission mode is applied per
        // action below (read-only chats still list and read).
        ToolKind::Meta
    }
    fn concurrent(&self, args: &Value) -> bool {
        matches!(opt_str(args, "action"), Some("list" | "read" | "ls"))
    }
    fn summary(&self, args: &Value) -> String {
        let action = opt_str(args, "action").unwrap_or("list");
        let machine = opt_str(args, "machine").unwrap_or("machine");
        match opt_str(args, "command").or(opt_str(args, "path")) {
            Some(t) if action != "list" => {
                format!("on {machine}: {}", crate::util::one_line(t, 100))
            }
            _ if action == "screenshot" => format!("Take a screenshot on {machine}"),
            _ => action.to_string(),
        }
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> Risk {
        let action = opt_str(args, "action").unwrap_or("");
        let changes = matches!(action, "run" | "write" | "edit");
        if changes && ctx.host.permission(&ctx.session_id) == PermissionMode::ReadOnly {
            return Risk::Block {
                reason: "This chat is read-only: machines can be listed and read, not changed."
                    .into(),
            };
        }
        if action == "run"
            && let Some(cmd) = opt_str(args, "command")
            && let block @ Risk::Block { .. } = super::policy::assess_command(cmd)
        {
            return block;
        }
        Risk::None
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            match run(&args, ctx).await {
                Ok(out) => out,
                Err(e) => e,
            }
        })
    }
}

/// The machines this chat may use (`read_only`: the ids where its bot may
/// only read), and how many more it may not.
fn list(machines: &[MachineInfo], read_only: &[String], hidden: usize) -> String {
    if machines.is_empty() {
        if hidden > 0 {
            return format!(
                "No machine this chat may use ({hidden} not open to it). Who may use a machine is set on that computer; a bot's own access is in its settings (Machines)."
            );
        }
        return "No machines yet. A computer becomes one when the user turns it on there: \
                `tessera node enable` in its terminal, or Settings → Devices in its desktop app \
                (see `docs machines`)."
            .into();
    }
    let mut out = String::new();
    for m in machines {
        let state = if !m.online {
            format!("offline (last seen {})", crate::jobs::fmt_time(m.last_seen))
        } else if m.paused {
            "online, paused".into()
        } else if m.running > 0 {
            format!("online, {} action(s) running", m.running)
        } else {
            "online".into()
        };
        out.push_str(&format!("{} ({}) · {} · {state}\n", m.name, m.os, m.id));
        if read_only.contains(&m.id) {
            out.push_str(
                "  this bot may only read here (files and folders); no commands or changes\n",
            );
        }
        if m.preset != MachinePreset::Custom {
            out.push_str(&format!(
                "  {}: {}\n",
                crate::node::preset_name(m.preset),
                crate::node::preset_sentence_with_sandbox(
                    m.preset,
                    &m.os,
                    m.scope.commands && m.sandbox_ok
                )
            ));
        }
        if let Some(h) = &m.home {
            out.push_str(&format!("  home: {h} (~)\n"));
        }
        if m.scope.folders.is_empty() {
            out.push_str("  folders: none allowed yet\n");
        }
        for f in &m.scope.folders {
            out.push_str(&format!(
                "  {} {}\n",
                if f.write { "read-write" } else { "read-only " },
                f.path
            ));
        }
        let commands = match (m.scope.commands, m.sandbox_ok) {
            (false, _) => "off".to_string(),
            (true, true) => "on".to_string(),
            (true, false) => format!("on, but refused there (sandbox {})", m.sandbox),
        };
        out.push_str(&format!(
            "  commands: {commands}{} · asks first: {} · limit {} per action\n",
            if m.scope.desktop {
                " with the desktop session (desktop control: startup files may change)"
            } else {
                ""
            },
            match m.scope.ask {
                MachineAsk::Always => "every action",
                MachineAsk::Risky => "risky actions",
                MachineAsk::Chat => "as this chat's mode says",
            },
            crate::node::human_secs(m.scope.timeout_secs)
        ));
        if m.scope.webviews {
            out.push_str("  web views can run here\n");
        }
        match m.scope.admin {
            AdminAccess::Off if !may_have_admin(m) => {
                out.push_str("  administrator: not available on its system yet\n")
            }
            AdminAccess::Off => out.push_str("  administrator: off — no Tessera elevation; admin:true is refused. Approval or a saved password cannot enable it; only the user can change this on that computer\n"),
            AdminAccess::Ask => out.push_str(
                "  administrator: on (`run` with `admin: true`; each one asks the user first)\n",
            ),
            AdminAccess::Chat => out.push_str(
                "  administrator: on (`run` with `admin: true`; asks as this chat's mode says)\n",
            ),
        }
    }
    if hidden > 0 {
        out.push_str(&format!("({hidden} more not open to this chat.)\n"));
    }
    out.trim_end().to_string()
}

/// The named machine, the only one, or the chat's last machine if online.
fn pick<'a>(
    machines: &'a [MachineInfo],
    args: &Value,
    only_one: bool,
    last: Option<&str>,
) -> Result<&'a MachineInfo, ToolOutput> {
    let names = || {
        machines
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };
    match opt_str(args, "machine").map(str::trim) {
        Some(want) => machines
            .iter()
            .find(|m| m.id == want)
            .or_else(|| machines.iter().find(|m| m.name.eq_ignore_ascii_case(want)))
            .ok_or_else(|| {
                ToolOutput::error(format!(
                    "No machine `{want}`. Machines: {}.",
                    if machines.is_empty() {
                        "none".into()
                    } else {
                        names()
                    }
                ))
            }),
        None if machines.len() == 1 && only_one => Ok(&machines[0]),
        None if machines.is_empty() => Err(ToolOutput::error(list(machines, &[], 0))),
        None => machines
            .iter()
            .find(|m| m.online && Some(m.id.as_str()) == last)
            .ok_or_else(|| ToolOutput::error(format!("Say which machine: {}.", names()))),
    }
}

fn action_of(action: &str, args: &Value) -> Result<NodeAction, ToolOutput> {
    let s = |k: &str| arg_str(args, k).map(str::to_string);
    Ok(match action {
        "run" => NodeAction::Run {
            command: s("command")?,
            cwd: opt_str(args, "cwd").unwrap_or("~").to_string(),
            timeout_secs: None,
            admin: opt_bool(args, "admin").unwrap_or(false),
        },
        "read" => NodeAction::Read {
            path: s("path")?,
            offset: opt_u64(args, "offset"),
            limit: opt_u64(args, "limit"),
        },
        "screenshot" => NodeAction::Desktop {
            desktop: DesktopOp::Capture {
                window: match args.get("window") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        v.as_str()
                            .filter(|w| !w.is_empty() && w.len() <= 128)
                            .ok_or_else(|| {
                                ToolOutput::error("`window` must be a non-empty window ID.")
                            })?
                            .to_string(),
                    ),
                },
            },
            look: false,
        },
        "ls" => NodeAction::List { path: s("path")? },
        "write" => NodeAction::Write {
            path: s("path")?,
            content: args
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolOutput::error("Missing required string argument `content`."))?
                .to_string(),
        },
        "edit" => NodeAction::Edit {
            path: s("path")?,
            old: s("old")?,
            new: args
                .get("new")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolOutput::error("Missing required string argument `new`."))?
                .to_string(),
            all: opt_bool(args, "all").unwrap_or(false),
        },
        other => {
            return Err(ToolOutput::error(format!(
                "Unknown action `{other}`; one of: {}.",
                ACTIONS.join(", ")
            )));
        }
    })
}

/// `path` lies in `folder` (lexically; `/` separated, as reported).
fn inside(path: &str, folder: &str) -> bool {
    let folder = folder.trim_end_matches('/');
    path == folder || path.starts_with(&format!("{folder}/"))
}

/// The reported scope's verdict, so plain refusals come before asking the
/// user (the machine checks again, for real). Paths with `~` or `..` are
/// left to the machine.
fn precheck(m: &MachineInfo, action: &NodeAction) -> Result<(), String> {
    if !m.online {
        return Err(format!("{} is offline right now.", m.name));
    }
    if m.paused {
        return Err(format!(
            "{} is paused; the user can resume it in Settings → Devices.",
            m.name
        ));
    }
    if m.scope.stopped {
        return Err(format!(
            "The user stopped Tessera on {} (its Stop bar or Stop key): it does nothing until they resume it on that computer. Don't retry; tell the user.",
            m.name
        ));
    }
    let target = action.target();
    let (path, write) = match action {
        NodeAction::Desktop {
            desktop: DesktopOp::Capture { .. },
            ..
        } => return capture_precheck(m),
        NodeAction::Desktop { .. } => return desktop_precheck(m),
        NodeAction::Run { cwd, admin, .. } => {
            if *admin && m.scope.admin == AdminAccess::Off {
                return Err(no_admin(m));
            }
            if !m.scope.commands {
                return Err(format!(
                    "Commands are off on {}. Only the user can turn them on, on that computer (Work in folders or Full access: `tessera node preset`, or Settings → Devices in its desktop app).",
                    m.name
                ));
            }
            if !m.sandbox_ok {
                return Err(format!(
                    "{} can't run commands: they need its sandbox, which is {}.",
                    m.name, m.sandbox
                ));
            }
            (cwd.as_str(), false)
        }
        a => (target.as_ref(), a.changes()),
    };
    if !path.starts_with('/') || path.split('/').any(|c| c == "..") {
        return Ok(());
    }
    let rule = m
        .scope
        .folders
        .iter()
        .filter(|f| inside(path, &f.path))
        .max_by_key(|f| f.path.len());
    match rule {
        None => Err(format!(
            "{path} is outside the folders {} allows ({}). Only the user can allow more, on that computer.",
            m.name,
            if m.scope.folders.is_empty() {
                "none yet".to_string()
            } else {
                m.scope
                    .folders
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        )),
        Some(f) if write && !f.write => Err(format!(
            "{} is read-only on {}. Only the user can make it read-write, on that computer.",
            f.path, m.name
        )),
        _ => Ok(()),
    }
}

/// A desktop action as the approval shows it: what gets typed exactly,
/// with Enter and Tab visible (they can send a message or run a command).
fn desktop_approval(op: &tessera_proto::DesktopOp) -> String {
    match op {
        tessera_proto::DesktopOp::Type { text } => {
            let shown: String = text
                .replace("\r\n", "\n")
                .chars()
                .map(|c| match c {
                    '\n' | '\r' => "⏎".to_string(),
                    '\t' => "⇥".to_string(),
                    c => c.to_string(),
                })
                .collect();
            // All of it (typing takes at most 5,000 characters): what is
            // approved is exactly what gets typed.
            format!("type “{shown}”")
        }
        other => other.describe(),
    }
}

fn feature(m: &MachineInfo, name: &str) -> bool {
    m.features.iter().flatten().any(|f| f == name)
}

/// Its system can have administrator commands. (An older one doesn't say.)
fn may_have_admin(m: &MachineInfo) -> bool {
    m.features.is_none() || feature(m, "admin")
}

/// Why nothing runs there as its administrator, and what to do instead.
fn no_admin(m: &MachineInfo) -> String {
    if may_have_admin(m) {
        format!(
            "Administrator commands are off on {0}. Only the user can turn them on, on that computer (Settings → Devices → This computer → Administrator, or `tessera node admin on`). Otherwise give the user the exact command to run there.",
            m.name
        )
    } else {
        format!(
            "Administrator commands aren't available on {}'s system yet. Give the user the exact command to run there.",
            m.name
        )
    }
}

fn capture_precheck(m: &MachineInfo) -> Result<(), String> {
    if !m.os.starts_with("linux") && !m.os.starts_with("windows") {
        return Err(format!(
            "Screenshots aren't supported on {} ({}).",
            m.name, m.os
        ));
    }
    if !feature(m, "desktop_capture") {
        return Err(format!(
            "Update Tessera on that computer ({}) to take screenshots.",
            m.name
        ));
    }
    desktop_permission(m)
}

/// Plain reasons a desktop action can't happen there, before anyone is asked.
fn desktop_precheck(m: &MachineInfo) -> Result<(), String> {
    if !feature(m, "desktop") {
        return Err(if m.os.starts_with("windows") {
            format!(
                "Update Tessera on that computer ({0}) to use desktop actions, then turn on desktop control.",
                m.name
            )
        } else {
            format!(
                "Desktop actions aren't available on {} ({}) yet. With desktop control on there, its commands get the desktop session and can use the desktop's own tools (for example grim, ydotool, hyprctl).",
                m.name, m.os
            )
        });
    }
    desktop_permission(m)
}

fn desktop_permission(m: &MachineInfo) -> Result<(), String> {
    if !m.scope.desktop {
        return Err(format!(
            "Desktop control is off on {0}. Only the user can turn it on, on that computer (Settings → Devices → This computer → Desktop control, or `tessera node preset desktop`).",
            m.name
        ));
    }
    Ok(())
}

fn tries_visible_browser(command: &str) -> bool {
    // A hint for direct launches, not a command parser or a sandbox rule.
    let mut words = command.split_whitespace();
    let Some(program) =
        words.find(|w| !w.contains('=') && !matches!(*w, "exec" | "env" | "command"))
    else {
        return false;
    };
    let prog = program
        .trim_matches(['\'', '"'])
        .rsplit('/')
        .next()
        .unwrap_or("");
    matches!(
        prog,
        "chromium"
            | "chromium-browser"
            | "chrome"
            | "google-chrome"
            | "google-chrome-stable"
            | "brave-browser"
            | "firefox"
            | "firefox-esr"
            | "microsoft-edge"
            | "microsoft-edge-stable"
    ) && !words.any(|arg| {
        matches!(
            arg,
            "-headless" | "--headless" | "--version" | "--help" | "-h"
        ) || arg.starts_with("--headless=")
    })
}

fn checked_picture(image: &NodeImage) -> Result<(u32, u32), String> {
    use super::images;
    let invalid = |why| format!("The machine's picture can't be shown: {why}.");
    if image.data.len() > images::MAX_BYTES.div_ceil(3) * 4 {
        return Err(invalid("it is too large"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&image.data)
        .map_err(|_| invalid("it is not a valid picture response"))?;
    images::size_for_mime(&bytes, &image.mime).map_err(|why| {
        format!(
            "The machine's picture can't be shown: {why}. {}",
            images::SHRINK_HINT
        )
    })
}

fn old_binary(m: &MachineInfo, result: &tessera_proto::NodeResult) -> bool {
    !feature(m, "picture_read")
        && result.ok
        && result.image.is_none()
        && result.output.contains(" is a binary file (")
        && result.output.ends_with("); not shown.")
}

async fn run(args: &Value, ctx: &ToolCtx) -> Result<ToolOutput, ToolOutput> {
    let action = opt_str(args, "action").unwrap_or("list");
    if !ACTIONS.contains(&action) {
        return Err(ToolOutput::error(format!(
            "Unknown action `{action}`; one of: {}.",
            ACTIONS.join(", ")
        )));
    }
    let node_action = (action != "list")
        .then(|| action_of(action, args))
        .transpose()?;
    act(args, ctx, node_action, true).await
}

/// `node_action` on the machine `args` names, asked and refused as that
/// machine and this chat say (`None`: list the machines). The `desktop`
/// tool's actions come here too.
pub(super) async fn act(
    args: &Value,
    ctx: &ToolCtx,
    node_action: Option<NodeAction>,
    default_to_last: bool,
) -> Result<ToolOutput, ToolOutput> {
    // Only the machines this chat may use (its bot, if any, decides), and
    // the ones where that bot may only read.
    let all = ctx.host.machines();
    let total = all.len();
    let named = opt_str(args, "machine").map(str::trim).map(str::to_string);
    let mut refused_here: Option<(MachineInfo, String)> = None;
    let mut read_only: Vec<String> = Vec::new();
    let machines: Vec<MachineInfo> = all
        .into_iter()
        .filter(|m| match ctx.host.machine_access(&ctx.session_id, m) {
            Ok(level) => {
                if level == MachineAccess::ReadOnly {
                    read_only.push(m.id.clone());
                }
                true
            }
            Err(why) => {
                if named
                    .as_deref()
                    .is_some_and(|n| m.id == n || m.name.eq_ignore_ascii_case(n))
                {
                    refused_here = Some((m.clone(), why));
                }
                false
            }
        })
        .collect();
    let Some(node_action) = node_action else {
        return Ok(ToolOutput::text(list(
            &machines,
            &read_only,
            total - machines.len(),
        )));
    };
    if let Some((m, why)) = refused_here {
        let why = format!("{}: {why}; continue without it.", m.name);
        ctx.host
            .machine_refused(&ctx.session_id, &m.id, node_action, &why);
        return Err(ToolOutput::error(why));
    }
    if machines.is_empty() && total > 0 {
        return Err(ToolOutput::error(list(&machines, &[], total)));
    }
    let changes = matches!(opt_str(args, "action"), Some("run" | "write" | "edit"));
    // One machine in all is no guess: it needs no name and no notice. Among
    // several, a command that changes things defaults only for a chat that
    // has used exactly one of them.
    let last = (default_to_last && named.is_none() && total > 1)
        .then(|| ctx.host.last_machine(&ctx.session_id, changes))
        .flatten();
    let m = pick(
        &machines,
        args,
        !default_to_last || total == 1,
        last.as_deref(),
    )?;
    let out = act_on_machine(args, ctx, node_action, m, read_only.contains(&m.id)).await;
    if last.is_none() {
        return out;
    }
    let prefix = |mut out: ToolOutput| {
        out.content
            .insert(0, ContentPart::text(format!("On {}:", m.name)));
        out
    };
    out.map(prefix).map_err(prefix)
}

async fn act_on_machine(
    args: &Value,
    ctx: &ToolCtx,
    node_action: NodeAction,
    m: &MachineInfo,
    read_only: bool,
) -> Result<ToolOutput, ToolOutput> {
    let node_action = match node_action {
        NodeAction::Desktop {
            desktop: DesktopOp::Capture { window },
            ..
        } if m.os.starts_with("windows") => {
            if window.is_some() {
                return Err(ToolOutput::error(
                    "Window screenshots are not supported on Windows; omit `window` for the main screen.",
                ));
            }
            NodeAction::Desktop {
                desktop: DesktopOp::Screenshot { screen: None },
                look: false,
            }
        }
        action => action,
    };
    let mode = ctx.host.permission(&ctx.session_id);
    // Refused here: the machine still hears of it, for its own log.
    let refuse = |why: String| {
        ctx.host
            .machine_refused(&ctx.session_id, &m.id, node_action.clone(), &why);
        let outcome = crate::approval::Outcome::Rule(why);
        crate::approval::audit(
            &ctx.session_id,
            "machines",
            &crate::approval::Answer::rule(outcome.clone()),
        );
        ToolOutput::error(outcome.message("machines"))
    };
    if mode == PermissionMode::ReadOnly && node_action.changes() {
        return Err(refuse(
            "This chat is read-only: machines can be listed and read, not changed. The user can change the chat's mode.".into(),
        ));
    }
    // The bot may only read files there: refused before anyone is asked
    // (looking at the screen is more than reading files).
    if read_only && !node_action.only_reads_files() {
        return Err(refuse(format!(
            "{}: this bot may only read files and list folders there; its screen, commands and changes need more access, which the user can give in the bot's settings (Machines).",
            m.name
        )));
    }
    if m.os.starts_with("linux")
        && let NodeAction::Run {
            command,
            admin: false,
            ..
        } = &node_action
        && tries_visible_browser(command)
    {
        return Err(refuse(format!(
            "A regular browser window isn't supported from a machine command sandbox. {BROWSER_GUIDE}"
        )));
    }
    precheck(m, &node_action).map_err(refuse)?;
    // Stored secrets the command names: only those this chat may use on
    // this machine reach it (who and where: engine/security.rs).
    let place = SecretPlace::Machine(&m.id);
    let secrets = match &node_action {
        NodeAction::Run { command, .. } => ctx.host.secret_env(&ctx.session_id, command, place),
        _ => SecretUse::default(),
    };
    if let Some(why) = super::secrets::elsewhere(&secrets, || ctx.host.machines(), place) {
        return Err(refuse(why));
    }
    let secret_asks: Vec<String> = secrets
        .used
        .iter()
        .filter(|(_, ask, _)| *ask)
        .map(|(name, _, hosts)| {
            if hosts.is_empty() {
                format!("${name}")
            } else {
                format!("${name} (for {})", hosts.join(", "))
            }
        })
        .collect();
    let secret_reason = (!secret_asks.is_empty()).then(|| super::secrets::uses(&secret_asks));

    // Who decides: the machine's "Ask first" choice (every action by
    // default), and the chat's mode as for this server's own tools; the
    // stricter wins.
    let policy = match &node_action {
        NodeAction::Run { command, .. } => {
            let risk = super::policy::assess_command_for(command, m.os.starts_with("windows"));
            // No server-side path resolution can authorize a different
            // computer's read operands. Require its ordinary command approval,
            // each reading for itself.
            let windows = m.os.starts_with("windows");
            let reads: Vec<String> = super::parts::read(command, windows, None)
                .reads
                .iter()
                .map(|r| super::exact_part("reads", &r.key))
                .collect();
            let reading = "Reads files on another computer";
            match risk {
                block @ Risk::Block { .. } => block,
                risk if reads.is_empty() => risk,
                Risk::Ask { reason, key } => Risk::Ask {
                    reason: super::both_reasons(&reason, reading),
                    key: format!("{key}+{}", reads.join("+")),
                },
                Risk::None => Risk::Ask {
                    reason: reading.into(),
                    key: reads.join("+"),
                },
            }
        }
        _ => Risk::None,
    };
    if let Risk::Block { reason } = &policy {
        return Err(refuse(reason.clone()));
    }
    let home = m.home.as_deref().map(std::path::Path::new);
    let risky = crate::node::risky_on(
        &node_action,
        |p| {
            m.scope.desktop && crate::node::may_be_startup(p, home)
                || crate::node::may_be_git_settings(p, home)
        },
        m.os.starts_with("windows"),
    );
    // As administrator, by default each command asks, whatever the chat's mode.
    let admin = matches!(node_action, NodeAction::Run { admin: true, .. });
    let admin_asks = admin && m.scope.admin == AdminAccess::Ask;
    let machine_asks = admin_asks
        || match m.scope.ask {
            MachineAsk::Always => true,
            MachineAsk::Risky => risky.is_some() || matches!(policy, Risk::Ask { .. }),
            MachineAsk::Chat => false,
        };
    // After the user pressed Stop there, even a YOLO chat asks once (with
    // "allow for this chat") before it uses that screen again.
    let rearm = matches!(node_action, NodeAction::Desktop { .. })
        && mode == PermissionMode::Auto
        && m.scope.stops > 0;
    // Asked even in a YOLO chat (the machine's own rule, or a Stop there).
    let always = machine_asks || rearm;
    let mode_asks = match (&node_action, mode) {
        // The screen may show anything private, and a click can do anything:
        // outside YOLO chats the chat asks first (once, with "allow for
        // this chat"), whatever the machine says.
        (NodeAction::Desktop { .. }, PermissionMode::Auto) => rearm,
        (NodeAction::Desktop { .. }, _) => true,
        (_, PermissionMode::Auto | PermissionMode::ReadOnly) => false,
        (_, PermissionMode::Ask) => node_action.changes(),
        (_, PermissionMode::Default) => matches!(policy, Risk::Ask { .. }),
    };
    // A secret any chat may use asks before its first use in this chat,
    // as on this server (chats that run without asking don't).
    let secret_ask = secret_reason.is_some() && mode != PermissionMode::Auto;
    let ask = machine_asks || mode_asks || secret_ask;
    let target = node_action.target().to_string();
    let approved = if ask {
        // Why it asks, in a few words; then all that stands behind it.
        let mut short: Option<String> = match &node_action {
            NodeAction::Run { .. } if admin => Some("Runs as administrator".into()),
            NodeAction::Desktop { desktop, look } if desktop.acts() => Some(format!(
                "Uses the mouse or keyboard on {}'s screen{}",
                m.name,
                if *look {
                    " and shows it to the agent"
                } else {
                    ""
                }
            )),
            NodeAction::Desktop { .. } => Some(format!("Shows {}'s screen to the agent", m.name)),
            NodeAction::Write { .. } | NodeAction::Edit { .. } if risky.is_some() => {
                Some("Changes a file that runs when you sign in or open a terminal".into())
            }
            _ => None,
        };
        let mut more = vec![match &node_action {
            NodeAction::Run { cwd, .. } if admin => format!(
                "Runs outside the sandbox on {} in {cwd}. The command runs as the machine user and may use sudo.",
                m.name
            ),
            NodeAction::Run { cwd, .. } => format!("Runs a command on {} in {cwd}.", m.name),
            NodeAction::Read { path, .. } => format!("Reads {path} on {}.", m.name),
            NodeAction::List { path } => format!("Lists {path} on {}.", m.name),
            NodeAction::Write { path, .. } => format!("Writes {path} on {}.", m.name),
            NodeAction::Edit { path, .. } => format!("Edits {path} on {}.", m.name),
            NodeAction::Desktop { desktop, look } if desktop.acts() => format!(
                "Uses the mouse or keyboard on {}'s screen: {}.{}",
                m.name,
                desktop_approval(desktop),
                if *look {
                    " Then shows the agent the screen."
                } else {
                    ""
                }
            ),
            NodeAction::Desktop {
                desktop: DesktopOp::Capture { window },
                ..
            } => format!(
                "Takes a screenshot of {} on {} and shows it in this chat.",
                window.as_ref().map_or_else(
                    || "the desktop".into(),
                    |id| format!("window {}", crate::util::one_line(id, 128))
                ),
                m.name
            ),
            NodeAction::Desktop { desktop, .. } => format!(
                "Looks at {}'s screen{}.",
                m.name,
                match desktop.screen() {
                    n if n > 1 => format!(" (screen {n})"),
                    _ => String::new(),
                }
            ),
        }];
        match (&policy, &risky) {
            (Risk::Ask { reason: r, .. }, _) => {
                short = Some(match short {
                    Some(s) => super::both_reasons(&s, r),
                    None => r.clone(),
                });
            }
            (_, Some(r)) => more.push(r.clone()),
            _ => {}
        }
        let rule = match m.scope.ask {
            _ if admin_asks => Some("every administrator command"),
            MachineAsk::Always => Some("every action"),
            MachineAsk::Risky if machine_asks => Some("risky actions"),
            _ => None,
        }
        .map(|what| format!("{} asks before {what}", m.name));
        if rearm {
            more.push(format!(
                "Tessera was stopped on {} earlier, so each chat asks once again before using its screen.",
                m.name
            ));
        }
        more.extend(rule.iter().map(|r| format!("{r}.")));
        let mut reason = short
            .or(rule)
            .or_else(|| {
                secret_reason
                    .is_none()
                    .then(|| super::ASKS_EVERY_TIME.into())
            })
            .unwrap_or_default();
        if let Some(r) = &secret_reason {
            reason = if reason.is_empty() {
                r.clone()
            } else {
                super::both_reasons(&reason, r)
            };
        }
        for line in more {
            reason.push('\n');
            reason.push_str(&line);
        }
        let mut arguments = args.clone();
        if let Some(o) = arguments.as_object_mut() {
            o.insert("machine".into(), json!(m.name));
            o.insert("machine_id".into(), json!(m.id));
        }
        // Where the chat's own rules ask, a yes for the chat counts for each
        // part of the command, on that computer.
        let let_parts = match &policy {
            Risk::Ask { key, .. } if !machine_asks && mode == PermissionMode::Default => Some(
                super::key_parts(key)
                    .iter()
                    .map(|p| p.replacen("bash:", &format!("bash:{}__", m.id), 1))
                    .chain(
                        secrets
                            .used
                            .iter()
                            .filter(|(_, ask, _)| *ask)
                            .map(|(n, ..)| format!("secret:{n}")),
                    )
                    .collect::<Vec<_>>()
                    .join("+"),
            ),
            _ => None,
        };
        let key = match &node_action {
            // Only the secrets ask: "allow for this chat" covers them, as
            // for commands on this server.
            _ if !machine_asks && !mode_asks => {
                let names: Vec<&str> = secrets
                    .used
                    .iter()
                    .filter(|(_, ask, _)| *ask)
                    .map(|(n, ..)| n.as_str())
                    .collect();
                names
                    .iter()
                    .map(|n| format!("secret:{n}"))
                    .collect::<Vec<_>>()
                    .join("+")
            }
            NodeAction::Run { cwd, command, .. } if admin => {
                format!("machine:{}:admin:{cwd}:{command}", m.id)
            }
            NodeAction::Run { .. } if let_parts.is_some() => let_parts.unwrap_or_default(),
            NodeAction::Run { cwd, command, .. } => format!("machine:{}:run:{cwd}:{command}", m.id),
            // "Allow for this chat" covers using that screen, not one click,
            // and only until the user's next Stop there.
            NodeAction::Desktop { desktop, .. } if desktop.acts() => {
                format!("machine:{}:desktop:{}", m.id, m.scope.stops)
            }
            NodeAction::Desktop {
                desktop: DesktopOp::Capture { .. },
                ..
            } => {
                format!("machine:{}:screen:{}:{target}", m.id, m.scope.stops)
            }
            NodeAction::Desktop { .. } => format!("machine:{}:screen:{}", m.id, m.scope.stops),
            a => format!("machine:{}:{}:{}", m.id, a.name(), a.target()),
        };
        let allowed = ctx
            .host
            .approve_reason(Approve {
                session_id: ctx.session_id.clone(),
                call_id: ctx.call_id.clone(),
                tool: "machines".into(),
                summary: format!("on {}: {}", m.name, crate::util::one_line(&target, 200)),
                reason,
                key,
                always,
                cancel: ctx.cancel.clone(),
                arguments,
                // Only the machine's own rule asks every time.
                once: machine_asks,
            })
            .await;
        if let Err(why) = allowed {
            ctx.host
                .machine_refused(&ctx.session_id, &m.id, node_action.clone(), &why);
            return Err(ToolOutput::error(why));
        }
        true
    } else {
        false
    };

    if !secrets.used.is_empty() {
        let names: Vec<String> = secrets.used.iter().map(|(n, ..)| n.clone()).collect();
        ctx.host.mark_secrets_used(&names);
    }
    let command = matches!(&node_action, NodeAction::Run { .. });
    let file_read = matches!(&node_action, NodeAction::Read { .. });
    let desktop = matches!(&node_action, NodeAction::Desktop { .. });
    let screenshot = opt_str(args, "action") == Some("screenshot") && desktop;
    let call = MachineCall {
        session_id: ctx.session_id.clone(),
        machine: m.id.clone(),
        action: node_action,
        approved,
        progress: Arc::new(|_| {}),
        shown: ctx.progress.clone(),
        cancel: ctx.cancel.clone(),
        env: tessera_proto::SecretEnv(secrets.env.into_iter().collect()),
        stops: Some(m.scope.stops),
    };
    let result = if command {
        super::bash::machine_job(
            ctx,
            &m.name,
            call,
            super::bash::foreground_timeout(args, ctx),
        )
        .await
        .map_err(|mut out| {
            if let Some(details) = out.details.as_mut().filter(|d| d["background"] == true) {
                details["machine_id"] = json!(m.id);
            }
            out
        })?
    } else {
        ctx.host
            .machine_call(call)
            .await
            .map_err(|e| ToolOutput::error(e.into_text()))?
    };
    if file_read && old_binary(m, &result) {
        return Err(ToolOutput::error(format!(
            "Update Tessera on that computer ({}) to show pictures and identify binary files.",
            m.name
        )));
    }
    let mut text = if screenshot && result.ok && result.image.is_some() {
        format!("Screenshot taken on {}. {}", m.name, result.output)
    } else if result.refused {
        format!("{} refused this: {}", m.name, result.output)
    } else {
        result.output
    };
    // sudo that couldn't work: what to do instead, in plain words.
    if command
        && !result.refused
        && let Some(hint) = crate::node::admin::sudo_hint(&text, admin)
    {
        text.push('\n');
        text.push_str(hint);
        if !admin {
            text.push_str(&if m.scope.admin == AdminAccess::Off {
                format!(" {}", no_admin(m))
            } else {
                format!(
                    " {} allows administrator commands: run it again with `admin: true`.",
                    m.name
                )
            });
        }
    }
    let cut = command && !result.refused && result.exit_code.is_none();
    if cut && (text.lines().next_back()).is_some_and(|l| l.contains("[stopped: the time limit")) {
        text.push_str(&format!("\n{OUTLIVE}."));
    }
    let (text, artifact) = super::fit_output(
        &text,
        ctx,
        &format!("{}: {}", m.name, crate::util::one_line(&target, 60)),
    );
    let mut details = json!({ "machine": m.name, "machine_id": m.id, "refused": result.refused });
    if let Some(code) = result.exit_code {
        details["exit_code"] = json!(code);
    }
    if let Some(a) = artifact {
        details["artifact"] = json!(a);
    }
    let mut out = ToolOutput {
        is_error: !result.ok,
        ..ToolOutput::text(text)
    };
    // Only raster pictures from read/screen actions. Don't trust dimensions
    // or a MIME string supplied by the other computer.
    if (file_read && result.ok || desktop)
        && let Some(image) = result.image
    {
        let (image, (width, height)) =
            tokio::task::spawn_blocking(move || checked_picture(&image).map(|size| (image, size)))
                .await
                .map_err(|_| ToolOutput::error("The machine's picture could not be checked."))?
                .map_err(ToolOutput::error)?;
        details["image"] = json!({ "width": width, "height": height });
        out.content.push(ContentPart::Image {
            mime: image.mime,
            data: image.data.into(),
        });
    }
    Ok(out.with_details(details))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tessera_proto::{FolderAccess, MachineScope};

    #[test]
    fn administrator_listing_is_explicit_even_when_off() {
        let mut m = machine();
        for (access, expected) in [
            (
                AdminAccess::Off,
                "administrator: off — no Tessera elevation",
            ),
            (AdminAccess::Ask, "each one asks the user first"),
            (AdminAccess::Chat, "asks as this chat's mode says"),
        ] {
            m.scope.admin = access;
            let text = list(&[m.clone()], &[], 0);
            assert!(text.contains(expected), "{text}");
        }
        m.scope.admin = AdminAccess::Off;
        let action = action_of(
            "run",
            &json!({"command":"echo hello", "cwd":"/home/u/code", "admin":true}),
        )
        .unwrap();
        assert!(
            precheck(&m, &action)
                .unwrap_err()
                .contains("Administrator commands are off")
        );
        // Windows and a Mac have none yet, and nothing there turns them on.
        m.features = Some(vec!["terminal".into()]);
        assert!(list(&[m.clone()], &[], 0).contains("administrator: not available"));
        let why = precheck(&m, &action).unwrap_err();
        assert!(
            why.contains("aren't available on Desktop's system"),
            "{why}"
        );
        m.features = Some(vec!["admin".into()]);
        assert!(
            precheck(&m, &action)
                .unwrap_err()
                .contains("are off on Desktop")
        );
    }

    #[test]
    fn optional_working_folder_defaults_home_and_keeps_node_scope_checks() {
        let action = action_of("run", &json!({"command":"pwd"})).unwrap();
        assert!(matches!(action, NodeAction::Run { ref cwd, admin: false, .. } if cwd == "~"));
        assert!(
            !Machines.schema()["required"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "cwd")
        );
        assert!(
            Machines.schema()["properties"]["cwd"]["description"]
                .as_str()
                .unwrap()
                .contains("default ~")
        );
        assert!(precheck(&machine(), &run_in("/outside")).is_err());
        assert!(action_of("run", &json!({})).is_err());
        assert!(action_of("list", &json!({})).is_err()); // list needs no NodeAction
    }

    fn machine() -> MachineInfo {
        MachineInfo {
            id: "dev1".into(),
            name: "Desktop".into(),
            os: "linux x86_64".into(),
            version: "0.1.0".into(),
            online: true,
            last_seen: 0,
            paused: false,
            scope: MachineScope {
                folders: vec![
                    FolderAccess {
                        path: "/home/u/code".into(),
                        write: true,
                    },
                    FolderAccess {
                        path: "/home/u/docs".into(),
                        write: false,
                    },
                ],
                commands: true,
                ..Default::default()
            },
            sandbox: "on".into(),
            sandbox_ok: true,
            running: 0,
            preset: MachinePreset::Custom,
            home: Some("/home/u".into()),
            recent: Vec::new(),
            features: None,
        }
    }

    fn run_in(cwd: &str) -> NodeAction {
        NodeAction::Run {
            command: "make".into(),
            cwd: cwd.into(),
            timeout_secs: None,
            admin: false,
        }
    }

    #[test]
    fn old_nodes_get_clear_update_messages_and_desktop_control_is_still_required() {
        let mut m = machine();
        let shot = action_of("screenshot", &json!({})).ok().unwrap();
        assert!(
            precheck(&m, &shot)
                .unwrap_err()
                .contains("Update Tessera on that computer")
        );
        let binary = tessera_proto::NodeResult {
            output: "/work/picture.png is a binary file (2 KiB); not shown.".into(),
            ok: true,
            refused: false,
            exit_code: None,
            image: None,
        };
        assert!(old_binary(&m, &binary));
        m.features = Some(vec!["desktop_capture".into(), "picture_read".into()]);
        assert!(!old_binary(&m, &binary));
        assert!(
            precheck(&m, &shot)
                .unwrap_err()
                .contains("Desktop control is off")
        );
        m.scope.desktop = true;
        assert!(precheck(&m, &shot).is_ok());
        assert!(action_of("screenshot", &json!({"window": 123})).is_err());
        assert!(!shot.only_reads_files());
        assert!(!shot.changes());
        assert!(crate::node::risky(&shot, |_| false).is_some());
    }

    #[test]
    fn a_machine_cannot_label_markup_as_a_picture() {
        let mut image = NodeImage {
            mime: "image/png".into(),
            data: base64::engine::general_purpose::STANDARD.encode("<svg/>"),
            width: 1,
            height: 1,
        };
        assert!(checked_picture(&image).is_err());
        image.data = "A".repeat(super::super::images::MAX_BYTES.div_ceil(3) * 4 + 1);
        assert!(checked_picture(&image).unwrap_err().contains("too large"));
    }

    /// The security review's JPEG: a frame header of 65535 x 65535 behind
    /// bytes that only some readers skip, and a small one after it.
    #[test]
    fn a_machines_picture_whose_headers_disagree_is_refused_unread() {
        let frame = |side: u16| {
            let [hi, lo] = side.to_be_bytes();
            [
                0xff, 0xc0, 0, 17, 8, hi, lo, hi, lo, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
            ]
        };
        let scan = [0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];
        let mut crafted = vec![0xff, 0xd8, 0xff, 0x00, 0x01, 0x00];
        crafted.extend_from_slice(&frame(65535));
        crafted.extend_from_slice(&scan);
        crafted.resize(260, 0);
        crafted.extend_from_slice(&frame(8));
        crafted.extend_from_slice(&scan);
        let image = NodeImage {
            mime: "image/jpeg".into(),
            data: base64::engine::general_purpose::STANDARD.encode(&crafted),
            width: 8,
            height: 8,
        };
        assert!(
            checked_picture(&image)
                .unwrap_err()
                .contains("disagree about its size")
        );
    }

    #[test]
    fn browser_launch_hint_leaves_headless_tests_and_file_names_alone() {
        assert!(tries_visible_browser(
            "env DISPLAY=:9 /usr/bin/chromium --new-window"
        ));
        assert!(!tries_visible_browser("chromium --headless=new --dump-dom"));
        assert!(!tries_visible_browser("firefox --version"));
        assert!(!tries_visible_browser("cat ./chromium"));
    }

    #[test]
    fn the_reported_scope_refuses_before_anyone_is_asked() {
        let m = machine();
        assert!(precheck(&m, &run_in("/home/u/code/app")).is_ok());
        assert!(
            precheck(&m, &run_in("/home/u/codex")).is_err(),
            "a prefix isn't a folder"
        );
        assert!(
            precheck(
                &m,
                &NodeAction::Write {
                    path: "/home/u/docs/a".into(),
                    content: String::new()
                }
            )
            .is_err()
        );
        assert!(
            precheck(
                &m,
                &NodeAction::Read {
                    path: "/home/u/docs/a".into(),
                    offset: None,
                    limit: None
                }
            )
            .is_ok()
        );
        // `~` and `..` are for the machine to resolve.
        assert!(
            precheck(
                &m,
                &NodeAction::Read {
                    path: "~/x".into(),
                    offset: None,
                    limit: None
                }
            )
            .is_ok()
        );
        let mut off = m.clone();
        off.scope.commands = false;
        assert!(
            precheck(&off, &run_in("/home/u/code"))
                .unwrap_err()
                .contains("Only the user")
        );
        let mut paused = m.clone();
        paused.paused = true;
        assert!(precheck(&paused, &run_in("/home/u/code")).is_err());
        let mut gone = m;
        gone.online = false;
        assert!(precheck(&gone, &run_in("/home/u/code")).is_err());
    }

    #[test]
    fn an_offline_last_machine_does_not_fall_back() {
        let mut offline = machine();
        offline.online = false;
        let mut other = machine();
        other.id = "dev2".into();
        other.name = "Laptop".into();
        let machines = [offline, other];
        assert!(pick(&machines, &json!({}), false, Some("dev1")).is_err());
        assert_eq!(
            pick(
                &machines,
                &json!({"machine": "Laptop"}),
                false,
                Some("dev1")
            )
            .unwrap()
            .id,
            "dev2"
        );
    }

    #[test]
    fn machines_are_picked_by_name_or_id() {
        let ms = vec![machine()];
        assert_eq!(pick(&ms, &json!({}), true, None).unwrap().id, "dev1");
        assert_eq!(
            pick(&ms, &json!({"machine": "desktop"}), true, None)
                .unwrap()
                .id,
            "dev1"
        );
        assert!(pick(&ms, &json!({"machine": "laptop"}), true, None).is_err());
        let text = list(&ms, &[], 0);
        assert!(
            text.contains("Desktop") && text.contains("read-write /home/u/code"),
            "{text}"
        );
        assert!(!text.contains("only read here"), "{text}");
        let text = list(&ms, &["dev1".into()], 0);
        assert!(text.contains("this bot may only read here"), "{text}");
        let text = list(&[], &[], 2);
        assert!(text.contains("2 not open to it"), "{text}");
        let text = list(&ms, &[], 1);
        assert!(text.contains("1 more not open to this chat"), "{text}");
    }
}
