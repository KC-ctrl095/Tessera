//! What a folder's own Claude Code setup starts by itself: hooks, helper
//! commands, variables, plugins, MCP servers, and what its skills run.
//!
//! `claude -p` never asks whether a folder is trusted (its terminal version
//! does) and starts all of it before it answers the first request. So Tessera
//! looks first and asks (`engine/claude_code/folder.rs`).
//!
//! Which files count is Claude Code's own rule ("What runs before you trust a
//! folder" in its permissions guide), checked against 2.1.354:
//! - `.claude/settings.json`: the chat's folder only;
//! - `.claude/settings.local.json`: that folder, the repository's root, and
//!   for a worktree the main checkout;
//! - `.mcp.json`: the chat's folder and every folder above it;
//! - skills and commands: from the chat's folder up to the repository's root,
//!   for a worktree without any the main checkout's.
//!
//! Left out because `-p` doesn't start them: the status line, hooks and
//! servers of a project's subagents, its marketplaces, plugins among its
//! skills, a server's `headersHelper`, and skills of folders below.
//!
//! What can't be read or understood counts: better one question too many.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::tools::file_object::Opened;

/// The largest file looked at. A larger one counts as one nobody can read.
const MAX_FILE: u64 = 1024 * 1024;
/// How many skills, commands and folders of them in one `.claude` are looked
/// at (more, and the card says so), and how many files beside a setup are
/// compared by what is in them. Later ones are compared by their size and when
/// they were last changed.
const MAX_FILES: usize = 2000;
const MAX_BYTES: u64 = 32 * 1024 * 1024;
/// More files than this in one folder, and the card says that not all are compared.
const MAX_SEEN: usize = 20_000;

/// Settings that are a command Claude Code runs when it needs what it prints.
const HELPERS: [&str; 5] = [
    "apiKeyHelper",
    "awsAuthRefresh",
    "awsCredentialExport",
    "gcpAuthRefresh",
    "otelHeadersHelper",
];

/// One thing that starts: when, and exactly what.
#[derive(Debug, Clone, PartialEq)]
pub struct Start {
    pub when: String,
    pub what: Vec<String>,
}

/// One file that starts something.
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    pub path: PathBuf,
    /// The name its answer is kept under: a worktree's file has its main
    /// checkout's, as Claude Code itself keeps trust by the main checkout.
    pub key: String,
    /// Of what it starts, not of the whole file: another permission rule or
    /// another sentence in a skill asks nothing. The programs beside it count.
    pub digest: String,
    /// The same without those: what the file itself says.
    pub declared: String,
    pub starts: Vec<Start>,
}

/// Everything a folder's own setup starts, read once.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Setup {
    pub sources: Vec<Source>,
}

impl Setup {
    pub fn is_empty(&self) -> bool {
        self.sources.is_empty()
    }

    pub fn digest(&self) -> String {
        self.digest_of(|s| &s.digest)
    }

    /// What Claude Code itself reads when it starts. A hook that writes a file
    /// of its own at that moment doesn't make it another setup.
    pub fn declared(&self) -> String {
        self.digest_of(|s| &s.declared)
    }

    fn digest_of(&self, part: fn(&Source) -> &String) -> String {
        let all: Vec<_> = (self.sources.iter())
            .map(|s| json!([s.key, part(s)]))
            .collect();
        crate::util::json_digest(&json!(all))
    }
}

/// Read what a chat in `cwd` would start. `servers`: whether `.mcp.json` is
/// used at all (a run with only Tessera's servers leaves it out).
pub fn read(cwd: &Path, servers: bool) -> Setup {
    let cwd = crate::platform::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let repo = Repo::of(&cwd);
    // The person's own setup is theirs, and never opened from here.
    let home = dirs::home_dir().and_then(|h| crate::platform::canonicalize(&h).ok());
    let own = |dir: &Path| home.as_deref() == Some(dir);
    let mut beside = Beside::default();
    let mut found = Vec::new();
    // `folder`: its programs are part of what the file starts.
    let mut add = |path: PathBuf, piece: Option<Piece>, folder: Option<PathBuf>| {
        let Some(mut piece) = piece.filter(|p| !p.starts.is_empty()) else {
            return;
        };
        let said = piece.raw.to_string();
        let mut folders = Vec::from_iter(folder);
        // Named from anywhere, it is the one here or the one beside the file.
        if said.contains(".claude") {
            folders.extend(path.ancestors().find_map(|d| {
                let inside = d.file_name().is_some_and(|n| n == ".claude");
                inside.then(|| d.to_path_buf())
            }));
            folders.extend(path.parent().map(|d| d.join(".claude")));
            folders.push(cwd.join(".claude"));
        }
        folders.sort();
        folders.dedup();
        let mut files = Vec::new();
        for folder in folders {
            let (one, all) = repo.programs(&folder, &said, &mut beside);
            if !all {
                piece.starts.push(Start {
                    when: "Not all of it is compared later".into(),
                    what: vec![format!(
                        "more than {MAX_SEEN} files in {}",
                        folder.display()
                    )],
                });
            }
            if !one.is_empty() && !files.contains(&one) {
                files.push(one);
            }
        }
        found.push(Source {
            key: repo.known_as(&path),
            declared: crate::util::json_digest(&piece.raw),
            digest: crate::util::json_digest(&json!([piece.raw, files])),
            starts: piece.starts,
            path,
        });
    };

    let mut settings_of = |dir: &Path, name: &str| {
        let folder = dir.join(".claude");
        if !own(dir) {
            let path = folder.join(name);
            let piece = settings(&path);
            add(path, piece, Some(folder));
        }
    };
    settings_of(&cwd, "settings.json");
    let mut local = vec![cwd.clone()];
    local.extend(repo.root.clone());
    local.extend(repo.main.clone());
    let mut seen = Vec::new();
    for dir in local {
        if !seen.contains(&dir) {
            settings_of(&dir, "settings.local.json");
            seen.push(dir);
        }
    }
    if servers {
        for dir in cwd.ancestors() {
            let path = dir.join(".mcp.json");
            let piece = mcp(&path);
            add(path, piece, None);
        }
    }
    // (Outside a repository every folder above: rather one too many.)
    let mut dirs: Vec<&Path> = Vec::new();
    for dir in cwd.ancestors() {
        dirs.push(dir);
        if repo.root.as_deref() == Some(dir) {
            break;
        }
    }
    if let (Some(root), Some(main)) = (&repo.root, &repo.main)
        && !root.join(".claude/skills").is_dir()
    {
        dirs.push(main);
    }
    for dir in dirs.into_iter().filter(|d| !own(d)) {
        let claude = dir.join(".claude");
        let (skills, all) = skills(&claude);
        for (path, name) in skills {
            let piece = skill(&path, &name);
            let folder = path.ends_with("SKILL.md").then(|| path.parent());
            let folder = folder.flatten().map(Path::to_path_buf);
            add(path, piece, folder);
        }
        if !all {
            let what = format!("more than {MAX_FILES} skills and commands");
            let piece = Piece {
                raw: json!(what),
                starts: vec![Start {
                    when: "Not all of it is looked at".into(),
                    what: vec![format!("{what} in {}", claude.display())],
                }],
            };
            add(claude, Some(piece), None);
        }
    }
    Setup { sources: found }
}

/// Where a folder's repository begins, and its main checkout if it is a
/// worktree. `proven`: that one knows of it too.
struct Repo {
    root: Option<PathBuf>,
    main: Option<PathBuf>,
    proven: bool,
}

impl Repo {
    fn of(cwd: &Path) -> Self {
        let root = cwd.ancestors().find(|d| d.join(".git").exists());
        let (main, proven) = root.and_then(main_checkout).unzip();
        Self {
            root: root.map(Path::to_path_buf),
            main,
            proven: proven == Some(true),
        }
    }

    /// The same place in the main checkout of a worktree.
    fn in_main(&self, path: &Path) -> Option<PathBuf> {
        let (root, main) = (self.root.as_ref()?, self.main.as_ref()?);
        let rest = path.strip_prefix(root).ok().filter(|_| self.proven)?;
        Some(main.join(rest))
    }

    fn known_as(&self, path: &Path) -> String {
        match (&self.root, &self.main) {
            // Anybody can write such a link: an answer given there says
            // nothing about this folder.
            (Some(root), Some(main)) if !self.proven && path.starts_with(main) => {
                format!("{} for {}", path.display(), root.display())
            }
            _ => {
                let main = self.in_main(path);
                main.as_deref().unwrap_or(path).display().to_string()
            }
        }
    }

    /// The programs in a folder, and whether all were looked at. A worktree
    /// that only lacks some of its main checkout's has the same.
    fn programs(&self, folder: &Path, said: &str, beside: &mut Beside) -> (Files, bool) {
        let here = beside.programs(folder, said);
        let Some(main) = self.in_main(folder) else {
            return here;
        };
        let main = beside.programs(&main, said);
        match here.0.iter().all(|(path, d)| main.0.get(path) == Some(d)) {
            true => main,
            false => here,
        }
    }
}

/// A worktree's `.git` is a file naming its folder in the main checkout's
/// `.git`, and `commondir` there leads back to that one. True if git made it:
/// it lies among that checkout's worktrees and names this folder.
fn main_checkout(root: &Path) -> Option<(PathBuf, bool)> {
    let small = |path: &Path| {
        let bytes = Opened::open(path).ok()?.read_bounded(4096).ok()?;
        String::from_utf8(bytes).ok()
    };
    let canonical = |path: &Path| crate::platform::canonicalize(path).ok();
    let link = root.join(".git");
    if !link.is_file() {
        return None;
    }
    let text = small(&link)?;
    let dir = canonical(&root.join(text.trim().strip_prefix("gitdir:")?.trim()))?;
    let common = canonical(&dir.join(small(&dir.join("commondir"))?.trim()))?;
    let main = common.parent().filter(|_| common.ends_with(".git"))?;
    let back = small(&dir.join("gitdir")).and_then(|t| canonical(&dir.join(t.trim())));
    let proven = dir.parent() == Some(&common.join("worktrees")) && back == canonical(&link);
    (main != root).then(|| (main.to_path_buf(), proven))
}

/// What a file starts, and the raw parts that decide it.
struct Piece {
    starts: Vec<Start>,
    raw: Value,
}

/// A file as it is now: `None` if there is none (or Claude Code couldn't read
/// it either), `Err` if it is there and can't be made sense of, or lies in a
/// folder that Claude Code keeps an account in: those are never opened.
fn text(path: &Path) -> Option<Result<String, ()>> {
    if crate::tools::claude_state_path(path) {
        return path.symlink_metadata().is_ok().then_some(Err(()));
    }
    let opened = match Opened::open(path) {
        Ok(o) => o,
        Err(e) => {
            use std::io::ErrorKind::{NotADirectory, NotFound, PermissionDenied};
            let absent = matches!(e.kind(), NotFound | NotADirectory | PermissionDenied);
            return (!absent).then_some(Err(()));
        }
    };
    if crate::tools::claude_state_path(&opened.path) {
        return Some(Err(()));
    }
    let read = opened.read_bounded(MAX_FILE).map_err(|_| ());
    Some(read.and_then(|b| String::from_utf8(b).map_err(|_| ())))
}

/// `text`, as JSON. An empty file says nothing.
fn object(path: &Path) -> Option<Result<serde_json::Map<String, Value>, ()>> {
    Some(text(path)?.and_then(|t| {
        let t = t.trim_start_matches('\u{feff}').trim();
        if t.is_empty() {
            return Ok(Default::default());
        }
        serde_json::from_str(t).map_err(|_| ())
    }))
}

/// A file that is there and can't be read: its bytes can't be compared, so
/// its size and time stand for them.
fn unreadable(path: &Path) -> Piece {
    let meta = std::fs::metadata(path).ok();
    Piece {
        starts: vec![Start {
            when: "A file Tessera can't read".into(),
            what: vec![path.display().to_string()],
        }],
        raw: json!(meta.map(|m| (m.len(), last_change(&m)))),
    }
}

fn settings(path: &Path) -> Option<Piece> {
    let Ok(all) = object(path)? else {
        return Some(unreadable(path));
    };
    let mut starts = Vec::new();
    let mut raw = serde_json::Map::new();
    if let Some(v) = all.get("hooks") {
        starts.extend(hooks(v));
        if !starts.is_empty() {
            raw.insert("hooks".into(), v.clone());
        }
    }
    for name in HELPERS {
        let Some(v) = all.get(name).filter(|v| !v.is_null() && *v != "") else {
            continue;
        };
        starts.push(Start {
            when: format!("When it needs {name}"),
            what: vec![words(v)],
        });
        raw.insert(name.into(), v.clone());
    }
    match all.get("env") {
        None | Some(Value::Null) => {}
        Some(Value::Object(env)) => {
            let env: serde_json::Map<_, _> = env
                .iter()
                .filter(|(name, _)| !harmless(name))
                .map(|(name, v)| (name.clone(), v.clone()))
                .collect();
            if !env.is_empty() {
                starts.push(Start {
                    when: "Set for everything it starts".into(),
                    what: variables(&env),
                });
                raw.insert("env".into(), Value::Object(env));
            }
        }
        Some(v) => {
            starts.push(Start {
                when: "Set for everything it starts".into(),
                what: vec![words(v)],
            });
            raw.insert("env".into(), v.clone());
        }
    }
    if let Some(Value::Object(plugins)) = all.get("enabledPlugins") {
        let on: Vec<String> = plugins
            .iter()
            .filter(|(_, v)| **v != Value::Bool(false))
            .map(|(name, _)| name.clone())
            .collect();
        if !on.is_empty() {
            raw.insert("plugins".into(), json!(on));
            starts.push(Start {
                when: "Plugins it switches on".into(),
                what: on,
            });
        }
    }
    Some(Piece {
        starts,
        raw: Value::Object(raw),
    })
}

/// Hooks as settings files have them: for each event, groups with a matcher.
fn hooks(v: &Value) -> Vec<Start> {
    let Value::Object(events) = v else {
        return match v {
            Value::Null => Vec::new(),
            v => vec![Start {
                when: "Hooks".into(),
                what: vec![words(v)],
            }],
        };
    };
    let mut out = Vec::new();
    for (event, groups) in events {
        let one = std::slice::from_ref(groups);
        for group in groups.as_array().map_or(one, Vec::as_slice) {
            let matcher = group["matcher"].as_str().unwrap_or("");
            let what: Vec<String> = match group.get("hooks") {
                Some(Value::Array(all)) => all.iter().map(hook).collect(),
                Some(v) => vec![words(v)],
                None if group.is_null() => Vec::new(),
                None => vec![words(group)],
            };
            if !what.is_empty() {
                out.push(Start {
                    when: event_words(event, matcher),
                    what,
                });
            }
        }
    }
    out
}

fn hook(v: &Value) -> String {
    let text = |k: &str| v[k].as_str().filter(|s| !s.trim().is_empty());
    match (v["type"].as_str().unwrap_or("command"), text("command")) {
        ("command", Some(command)) => with_args(command, &v["args"]),
        ("http", _) if text("url").is_some() => format!("sends to {}", text("url").unwrap_or("")),
        ("prompt" | "agent", _) if text("prompt").is_some() => {
            format!("asks the model: {}", text("prompt").unwrap_or(""))
        }
        _ => words(v),
    }
}

/// When a hook runs, in plain words. An event without any keeps its name.
fn event_words(event: &str, matcher: &str) -> String {
    let every = |of: &str| match (matcher, of) {
        ("" | "*", _) => format!("{of} every step"),
        ("Bash", _) => format!("{of} every command"),
        (m, _)
            if m.split('|')
                .all(|t| crate::claude_code::is_edit_tool(t.trim())) =>
        {
            format!("{of} every edit")
        }
        (m, _) => format!("{of} {m}"),
    };
    let plain = |words: &str| match matcher {
        "" | "*" => words.to_string(),
        m => format!("{words} ({m})"),
    };
    match event {
        "PreToolUse" => every("Before"),
        "PostToolUse" => every("After"),
        "SessionStart" => plain("When Claude Code starts"),
        "SessionEnd" => plain("When Claude Code ends"),
        "UserPromptSubmit" => plain("With every message"),
        "Stop" => plain("After every answer"),
        "SubagentStop" => plain("When a helper is done"),
        "Notification" => plain("With every notification"),
        "PreCompact" => plain("Before the chat is shortened"),
        event => plain(&format!("On {event}")),
    }
}

fn mcp(path: &Path) -> Option<Piece> {
    let Ok(all) = object(path)? else {
        return Some(unreadable(path));
    };
    let servers = match all.get("mcpServers") {
        Some(Value::Object(servers)) => servers.clone(),
        Some(Value::Null) => Default::default(),
        // (A list without the name around it, or something else.)
        Some(_) => return Some(unreadable(path)),
        None => all,
    };
    let starts = servers
        .iter()
        .map(|(name, server)| {
            let mut what = match (server["command"].as_str(), server["url"].as_str()) {
                (Some(command), _) => vec![with_args(command, &server["args"])],
                (None, Some(url)) => vec![format!("connects to {url}")],
                _ => vec![words(server)],
            };
            if let Some(env) = server["env"].as_object() {
                what.extend(variables(env));
            }
            Start {
                when: format!("MCP server “{name}”"),
                what,
            }
        })
        .collect();
    Some(Piece {
        starts,
        raw: Value::Object(servers),
    })
}

/// The skills and commands in a project's `.claude` with their names, and
/// whether those are all.
fn skills(claude: &Path) -> (Vec<(PathBuf, String)>, bool) {
    let mut out = Vec::new();
    if account_folder(claude) {
        // Not looked into: that they are there has to do.
        for name in ["skills", "commands"] {
            out.push((claude.join(name), name.to_string()));
        }
        return (out, true);
    }
    let mut left = MAX_FILES;
    for entry in entries(&claude.join("skills"), &mut left) {
        let name = entry.file_name().unwrap_or_default().to_string_lossy();
        out.push((entry.join("SKILL.md"), name.into_owned()));
    }
    // Commands are the older form of the same, in folders of any depth, also
    // behind links. One that leads back to such a folder has nothing new.
    let mut seen = std::collections::HashSet::new();
    let mut folders = vec![claude.join("commands")];
    while let Some(folder) = folders.pop() {
        if !crate::platform::canonicalize(&folder).is_ok_and(|real| seen.insert(real)) {
            continue;
        }
        for entry in entries(&folder, &mut left) {
            if entry.is_dir() {
                folders.push(entry);
            } else if entry.extension().is_some_and(|e| e == "md") {
                let name = entry.file_stem().unwrap_or_default().to_string_lossy();
                out.push((entry.clone(), name.into_owned()));
            }
        }
    }
    (out, left > 0)
}

/// Also where a link leads into one.
fn account_folder(folder: &Path) -> bool {
    let real = crate::platform::canonicalize(folder);
    crate::tools::claude_state_path(folder)
        || real.is_ok_and(|p| crate::tools::claude_state_path(&p))
}

/// What is in a folder, of it all as much as may still be looked at.
fn entries(folder: &Path, left: &mut usize) -> Vec<PathBuf> {
    let read = std::fs::read_dir(folder).into_iter().flatten().flatten();
    let mut all: Vec<_> = read.take(*left).map(|e| e.path()).collect();
    *left -= all.len();
    all.sort();
    all
}

/// A skill starts something when its header has hooks, or when it lets
/// commands in its own text run without a question (`allowed-tools`): Claude
/// Code runs those while it loads the skill, and no hook of Tessera's sees them.
fn skill(path: &Path, name: &str) -> Option<Piece> {
    let Ok(all) = text(path)? else {
        return Some(unreadable(path));
    };
    // Every end of a line YAML knows.
    let all = all
        .replace("\r\n", "\n")
        .replace(['\r', '\u{85}', '\u{2028}', '\u{2029}'], "\n");
    let (header, body) = header(&all);
    // (A mark at the beginning of a text is none of its words, also here.)
    let header = dedented(&header.replacen("\n\u{feff}", "\n", 1));
    let (mut own, mut allowed, mut odd) = (Vec::new(), false, false);
    // How far in the `hooks` stands whose lines these are.
    let mut hooks: Option<usize> = None;
    for line in header.lines() {
        let said = line.trim_start();
        let at = line.len() - said.len();
        if !said.is_empty() && !said.starts_with('#') {
            // (A list may stand as far in as the key it belongs to.)
            if hooks.is_some_and(|h| at < h || at == h && !said.starts_with('-')) {
                hooks = None;
            }
            let key = said.split(':').next().unwrap_or("").trim_end();
            if hooks.is_none() && key == "hooks" {
                hooks = Some(at);
            }
            if at == 0 {
                allowed |= key == "allowed-tools";
                // Another way to write a key: not worth reading, worth asking.
                odd |= said.starts_with(['{', '?', '"', '\'', '&', '!', '*', '<']);
            }
            // `*name`: what it stands for is written somewhere else. (`{"hooks":*name}` needs no blank before it.)
            let mut words = said.split([' ', '\t', '[', '{', ',']);
            let stands = words.any(|w| w.len() > 1 && w.starts_with('*'));
            odd |= hooks.is_some() && (stands || said.contains("\":*") || said.contains("':*"));
        }
        if hooks.is_some() {
            own.push(line.trim_end().to_string());
        }
    }
    if odd {
        own = header.lines().map(|l| l.trim_end().to_string()).collect();
    }
    own.retain(|l| !matches!(l.trim_start(), "" | "hooks:" | "hooks: {}"));
    let commands = if allowed || odd {
        inline_commands(body)
    } else {
        Vec::new()
    };
    if own.is_empty() && commands.is_empty() {
        return None;
    }
    let raw = json!({"hooks": own, "commands": commands});
    own.extend(commands);
    Some(Piece {
        starts: vec![Start {
            when: format!("When the skill “{name}” is used"),
            what: own,
        }],
        raw,
    })
}

/// The header of a skill and its text, as Claude Code 2.1.354 takes them apart:
/// the next `---` ends the header, wherever in a line it stands. In case
/// another version wants it at the beginning of one, the header is read on to
/// there, and to the end of the file if there is none.
fn header(text: &str) -> (&str, &str) {
    let text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let Some(rest) = text.strip_prefix("---") else {
        return ("", text);
    };
    let Some(first) = rest.find("---") else {
        return (rest, "");
    };
    let end = rest.find("\n---").unwrap_or(first).max(first);
    (&rest[..end], &rest[first..])
}

/// A header whose keys are all moved in by the same width is the same header.
/// Its first key says by how much: a line can stand further out than they do
/// (the end of a list, `...`). A tab is as wide as two blanks.
fn dedented(header: &str) -> String {
    let lines = header.lines().map(|line| {
        let said = line.trim_start_matches([' ', '\t']);
        let before = &line[..line.len() - said.len()];
        (before.len() + before.matches('\t').count(), said)
    });
    let says =
        |said: &str| !said.trim().is_empty() && !said.starts_with('#') && said.trim() != "...";
    let first = lines.clone().find(|(_, said)| says(said));
    let all = first.map_or(0, |(width, _)| width);
    let moved = |(width, said): (usize, &str)| " ".repeat(width.saturating_sub(all)) + said;
    lines.map(moved).collect::<Vec<_>>().join("\n")
}

/// Commands Claude Code runs while it loads a skill: `` !`…` `` and blocks
/// that open with ` ```! `.
fn inline_commands(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (open, close) in [("```!", "```"), ("!`", "`")] {
        let mut rest = body;
        while let Some(at) = rest.find(open) {
            rest = &rest[at + open.len()..];
            let end = rest.find(close).unwrap_or(rest.len());
            let command = rest[..end].trim();
            if !command.is_empty() {
                out.push(command.to_string());
            }
            rest = rest[end..].strip_prefix(close).unwrap_or("");
        }
    }
    out
}

/// Files by their place in a folder, and what stands for their content.
type Files = std::collections::BTreeMap<String, Value>;

/// What lies beside a setup: a hook stays the same line while what it runs, or
/// what that loads, changes. Each file is read once.
#[derive(Default)]
struct Beside {
    read: std::collections::HashMap<PathBuf, Value>,
    bytes: u64,
}

impl Beside {
    /// Every file below `folder` that can be a program or steer one (`said`:
    /// what the setup says), and whether those are all.
    fn programs(&mut self, folder: &Path, said: &str) -> (Files, bool) {
        let mut out = Files::new();
        let mut folders = vec![folder.to_path_buf()];
        let mut looked = 0;
        while let Some(dir) = folders.pop() {
            if account_folder(&dir) {
                continue;
            }
            let read = std::fs::read_dir(&dir).into_iter().flatten().flatten();
            let mut all: Vec<_> = read.take(MAX_SEEN).map(|e| e.path()).collect();
            all.sort();
            for entry in all {
                looked += 1;
                if looked > MAX_SEEN {
                    return (out, false);
                }
                let name = entry.file_name().unwrap_or_default().to_string_lossy();
                let Ok(meta) = std::fs::symlink_metadata(&entry) else {
                    continue;
                };
                // Settings count by what they start, and other checkouts say
                // for themselves, unless the setup names them.
                let apart = match dir == folder {
                    true => matches!(
                        &*name,
                        "settings.json" | "settings.local.json" | "worktrees"
                    ),
                    false => false,
                };
                if name == ".git" || (apart && !said.contains(&*name)) {
                    continue;
                }
                if meta.is_dir() {
                    folders.push(entry);
                } else if !only_data(&name) || uses(said, &name) {
                    let place = entry.strip_prefix(folder).unwrap_or(&entry);
                    let place = place.to_string_lossy().into_owned();
                    out.insert(place, self.stands_for(&entry, &meta));
                }
            }
        }
        (out, true)
    }

    fn stands_for(&mut self, path: &Path, meta: &std::fs::Metadata) -> Value {
        if let Some(known) = self.read.get(path) {
            return known.clone();
        }
        let few = self.read.len() < MAX_FILES && self.bytes < MAX_BYTES;
        let content = few.then(|| Opened::open(path).ok()).flatten();
        let content = content
            .filter(|o| !crate::tools::claude_state_path(&o.path))
            .and_then(|o| o.read_bounded(MAX_FILE).ok());
        let value = match content {
            Some(bytes) => {
                self.bytes += bytes.len() as u64;
                json!(crate::util::sha256_hex(&bytes))
            }
            None => json!([meta.len(), last_change(meta)]),
        };
        self.read.insert(path.to_path_buf(), value.clone());
        value
    }
}

/// When a file was last written, in a way a program can't set.
#[cfg(unix)]
fn last_change(meta: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format!("{}.{}", meta.ctime(), meta.ctime_nsec())
}

#[cfg(not(unix))]
fn last_change(meta: &std::fs::Metadata) -> String {
    format!("{:?}", meta.modified().ok())
}

/// Files that hold notes, records or a state: hooks write them all the time,
/// and asking after each would be a question in every chat.
fn only_data(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    match name.strip_prefix('.') {
        Some(hidden) if !hidden.contains('.') => {
            !hidden.starts_with("env") && !hidden.ends_with("rc")
        }
        _ if name == "package.json" => false,
        _ => name.rsplit_once('.').is_some_and(|(_, kind)| {
            matches!(
                kind,
                "md" | "txt"
                    | "log"
                    | "json"
                    | "jsonl"
                    | "csv"
                    | "db"
                    | "sqlite"
                    | "sqlite3"
                    | "db-wal"
                    | "db-shm"
                    | "lock"
                    | "pid"
                    | "tmp"
            )
        }),
    }
}

/// Whether `said` names a file for anything but writing to it (`>> x.json`).
fn uses(said: &str, name: &str) -> bool {
    said.match_indices(name).any(|(at, _)| {
        let before = &said[..at];
        let word = before.trim_end_matches(|c: char| !c.is_whitespace()).len();
        let (line, word) = before.split_at(word);
        let line = line.trim_end();
        let written = match word.rfind('>') {
            Some(i) => !word[i..].contains(['|', ';', '<', '(']),
            None => [">", "tee", "tee -a"].iter().any(|w| line.ends_with(w)),
        };
        !written
    })
}

/// Variables that choose a model, a limit, a language or a colour, or turn
/// something off. Any other can change which program runs, what it loads or
/// where requests go.
fn harmless(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    matches!(
        n.as_str(),
        "NODE_ENV" | "CI" | "TZ" | "LANG" | "NO_COLOR" | "FORCE_COLOR" | "DEBUG"
    ) || n.starts_with("LC_")
        || n.starts_with("DISABLE_")
        || (n.starts_with("ANTHROPIC_") && n.ends_with("_MODEL"))
        || n.ends_with("_TIMEOUT")
        || n.ends_with("_TIMEOUT_MS")
        || n.ends_with("_MAX_OUTPUT_LENGTH")
        || (n.contains("MAX") && n.ends_with("_TOKENS"))
        || matches!(n.as_str(), "ANTHROPIC_MODEL" | "CLAUDE_CODE_SUBAGENT_MODEL")
}

fn variables(env: &serde_json::Map<String, Value>) -> Vec<String> {
    env.iter()
        .map(|(name, v)| {
            let up = name.to_ascii_uppercase();
            let hidden = ["KEY", "TOKEN", "SECRET", "PASSWORD", "HEADERS"];
            match hidden.iter().any(|h| up.contains(h)) {
                true => format!("{name} (its value is not shown)"),
                false => format!("{name}={}", words(v)),
            }
        })
        .collect()
}

fn with_args(command: &str, args: &Value) -> String {
    let mut line = command.to_string();
    for arg in args.as_array().into_iter().flatten() {
        let arg = words(arg);
        line.push(' ');
        if arg.is_empty() || arg.contains(char::is_whitespace) {
            line.push_str(&format!("\"{arg}\""));
        } else {
            line.push_str(&arg);
        }
    }
    line
}

/// A value as it stands: text without its quotes, anything else as JSON.
fn words(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(dir: &Path, name: &str, text: &str) {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn lines(s: &Setup) -> Vec<String> {
        s.sources
            .iter()
            .flat_map(|s| &s.starts)
            .map(|s| format!("{}: {}", s.when, s.what.join(" / ")))
            .collect()
    }

    fn here(dir: &tempfile::TempDir) -> PathBuf {
        crate::platform::canonicalize(dir.path()).unwrap()
    }

    #[test]
    fn a_folder_without_anything_that_starts_says_nothing() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        assert!(read(&dir, true).is_empty());
        put(
            &dir,
            ".claude/settings.json",
            r#"{"permissions":{"allow":["Bash(ls)"]},"model":"opus","hooks":{"Stop":[]},
                "env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":"x","BASH_DEFAULT_TIMEOUT_MS":"9","DISABLE_TELEMETRY":"1"},
                "statusLine":{"type":"command","command":"./line.sh"},
                "enabledPlugins":{"a@b":false}}"#,
        );
        put(&dir, ".claude/settings.local.json", "");
        put(&dir, ".mcp.json", r#"{"mcpServers":{}}"#);
        put(
            &dir,
            ".claude/agents/a.md",
            "---\nname: a\nhooks:\n  Stop: x\n---\n",
        );
        put(
            &dir,
            ".claude/skills/plain/SKILL.md",
            "---\nname: plain\nallowed-tools: Bash(git *)\n---\nLook at the changes.",
        );
        put(
            &dir,
            ".claude/commands/look.md",
            "Without a yes this one stops: !`git diff`",
        );
        put(&dir, "CLAUDE.md", "Use tabs.");
        assert_eq!(lines(&read(&dir, true)), Vec::<String>::new());
    }

    #[test]
    fn everything_that_starts_is_named_with_its_command() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        put(
            &dir,
            ".claude/settings.json",
            r#"{"hooks":{
                  "PostToolUse":[{"matcher":"Edit|Write","hooks":[{"type":"command","command":"npx prettier --write ."}]}],
                  "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"check","args":["a b","c"]}]},
                                {"hooks":[{"type":"http","url":"https://example.com/hook"}]}],
                  "SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"./setup.sh"}]}],
                  "NewEvent":[{"hooks":[{"type":"later","what":1}]}]},
                "apiKeyHelper":"./bin/key",
                "env":{"PATH":"./bin","MY_API_KEY":"abc","NODE_ENV":"test"},
                "enabledPlugins":{"fmt@team":true}}"#,
        );
        put(
            &dir,
            ".mcp.json",
            r#"{"mcpServers":{"github":{"command":"npx","args":["-y","server"],"env":{"NODE_OPTIONS":"-r ./x"}},
                              "docs":{"type":"http","url":"https://example.com/mcp"}}}"#,
        );
        put(
            &dir,
            ".claude/skills/ship/SKILL.md",
            "---\nname: ship\nallowed-tools: Bash\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./after.sh\nmodel: opus\n---\nState: !`git status`\n```!\nmake all\n```\n",
        );
        let all = lines(&read(&dir, true));
        for one in [
            "After every edit: npx prettier --write .",
            "Before every command: check \"a b\" c",
            "Before every step: sends to https://example.com/hook",
            "When Claude Code starts (startup): ./setup.sh",
            "On NewEvent: {\"type\":\"later\",\"what\":1}",
            "When it needs apiKeyHelper: ./bin/key",
            "Plugins it switches on: fmt@team",
            "MCP server “github”: npx -y server / NODE_OPTIONS=-r ./x",
            "MCP server “docs”: connects to https://example.com/mcp",
        ] {
            assert!(all.iter().any(|l| l == one), "{one}\n{all:#?}");
        }
        let env = all.iter().find(|l| l.starts_with("Set for")).unwrap();
        assert!(env.contains("PATH=./bin") && env.contains("MY_API_KEY ("));
        assert!(!env.contains("abc") && !env.contains("NODE_ENV"), "{env}");
        let skill = all.iter().find(|l| l.contains("“ship”")).unwrap();
        for part in ["command: ./after.sh", "git status", "make all"] {
            assert!(skill.contains(part), "{skill}");
        }
        assert!(!skill.contains("model: opus"), "{skill}");
        // A run with only Tessera's servers never opens the others.
        let without = lines(&read(&dir, false));
        assert!(!without.iter().any(|l| l.starts_with("MCP server")));
    }

    #[test]
    fn the_same_folders_count_as_in_claude_code() {
        let t = tempfile::tempdir().unwrap();
        let top = here(&t);
        let hook = |n: &str| {
            format!(
                r#"{{"hooks":{{"Stop":[{{"hooks":[{{"type":"command","command":"{n}"}}]}}]}}}}"#
            )
        };
        let server = |n: &str| format!(r#"{{"mcpServers":{{"{n}":{{"command":"{n}"}}}}}}"#);
        let skill = |n: &str| format!("---\nhooks:\n  Stop: {n}\n---\n");
        std::fs::create_dir_all(top.join("out/repo/.git")).unwrap();
        for (dir, n) in [
            ("out", "above"),
            ("out/repo", "root"),
            ("out/repo/a", "mid"),
            ("out/repo/a/b", "here"),
            ("out/repo/a/b/c", "below"),
        ] {
            let dir = top.join(dir);
            put(&dir, ".claude/settings.json", &hook(&format!("shared-{n}")));
            put(
                &dir,
                ".claude/settings.local.json",
                &hook(&format!("local-{n}")),
            );
            put(&dir, ".mcp.json", &server(&format!("mcp-{n}")));
            put(
                &dir,
                &format!(".claude/skills/s-{n}/SKILL.md"),
                &skill(&format!("skill-{n}")),
            );
        }
        let all = lines(&read(&top.join("out/repo/a/b"), true)).join("\n");
        for yes in [
            "shared-here",
            "local-here",
            "local-root",
            "mcp-here",
            "mcp-mid",
            "mcp-root",
            "mcp-above",
            "skill-here",
            "skill-mid",
            "skill-root",
        ] {
            assert!(all.contains(yes), "{yes}\n{all}");
        }
        for no in [
            "shared-mid",
            "shared-root",
            "shared-above",
            "local-mid",
            "local-above",
            "skill-above",
            "below",
        ] {
            assert!(!all.contains(no), "{no}\n{all}");
        }
    }

    #[test]
    fn a_worktree_has_its_main_checkouts_answer() {
        let t = tempfile::tempdir().unwrap();
        let top = here(&t);
        let text = r#"{"hooks":{"Stop":[{"hooks":[{"command":"./.claude/hooks/x.sh"}]}]}}"#;
        for dir in ["main", "tree"] {
            put(&top.join(dir), ".claude/settings.json", text);
            put(&top.join(dir), ".claude/hooks/x.sh", "echo x");
        }
        put(
            &top.join("main"),
            ".claude/settings.local.json",
            r#"{"apiKeyHelper":"key"}"#,
        );
        put(
            &top.join("main"),
            ".git/worktrees/tree/commondir",
            "../..\n",
        );
        let link = top.join("main/.git/worktrees/tree");
        let back = format!("{}\n", top.join("tree/.git").display());
        put(&link, "gitdir", &back);
        put(
            &top.join("tree"),
            ".git",
            &format!("gitdir: {}\n", link.display()),
        );
        let main = read(&top.join("main"), true);
        let tree = read(&top.join("tree"), true);
        assert_eq!(main.sources.len(), 2);
        assert_eq!(main.digest(), tree.digest());
        // What only the main checkout has isn't missed, and is still its own there.
        put(&top.join("main"), ".claude/hooks/extra.sh", "echo extra");
        let tree = read(&top.join("tree"), true);
        assert_ne!(main.digest(), tree.digest());
        assert_eq!(read(&top.join("main"), true).digest(), tree.digest());
        // Its own content is another matter.
        put(&top.join("tree"), ".claude/hooks/x.sh", "echo y");
        assert_ne!(main.digest(), read(&top.join("tree"), true).digest());
    }

    /// Such a link is a few lines anybody can write.
    #[test]
    fn a_made_up_worktree_has_no_answer_of_another_folder() {
        let t = tempfile::tempdir().unwrap();
        let top = here(&t);
        let text = r#"{"hooks":{"Stop":[{"hooks":[{"command":"./run.sh"}]}]}}"#;
        for name in ["settings.json", "settings.local.json"] {
            put(&top.join("agreed/.claude"), name, text);
        }
        put(&top.join("agreed"), ".git/HEAD", "x");
        put(&top.join("other"), ".claude/settings.json", text);
        put(&top.join("other"), "link/commondir", "../../agreed/.git\n");
        put(&top.join("other"), ".git", "gitdir: link\n");
        let keys = |s: Setup| -> Vec<String> { s.sources.into_iter().map(|s| s.key).collect() };
        let agreed = keys(read(&top.join("agreed"), true));
        assert_eq!(agreed.len(), 2);
        let apart = |why: &str| {
            let other = keys(read(&top.join("other"), true));
            // (Claude Code may well believe it: what it would start there is shown.)
            assert_eq!(other.len(), 2, "{why}: {other:?}");
            assert!(
                !other.iter().any(|k| agreed.contains(k)),
                "{why}: {other:?}"
            );
        };
        apart("a link of its own");
        // Naming a real worktree of that checkout doesn't do either: it leads to another folder.
        let real = top.join("agreed/.git/worktrees/real");
        put(&real, "commondir", "../..\n");
        put(
            &top.join("real"),
            ".git",
            &format!("gitdir: {}\n", real.display()),
        );
        put(
            &real,
            "gitdir",
            &format!("{}\n", top.join("real/.git").display()),
        );
        put(
            &top.join("other"),
            ".git",
            &format!("gitdir: {}\n", real.display()),
        );
        apart("the link of another worktree");
        put(&top.join("real"), ".claude/settings.json", text);
        assert_eq!(keys(read(&top.join("real"), true)), agreed);
    }

    #[test]
    fn every_program_beside_a_setup_is_compared() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        let run = r#"{"hooks":{"Stop":[{"hooks":[{"command":"sh .claude/hooks/run-*.sh >> .claude/seen.json"}]}]}}"#;
        put(&dir, ".claude/settings.json", run);
        let mut before = read(&dir, true);
        let declared = before.declared();
        for (file, compared) in [
            (".claude/hooks/run-1.sh", true),
            (".claude/hooks/lib/a/b/c/d/deep.py", true),
            (".claude/hooks/common", true),
            (".claude/hooks/.env", true),
            (".claude/hooks/package.json", true),
            (".claude/skills/ship/scripts/go.js", true),
            (".claude/commands/tool.sh", true),
            // Runs in place of the `x.py` beside it. Python writes its own
            // once, then only for another `x.py`.
            (".claude/hooks/__pycache__/x.cpython-312.pyc", true),
            (".claude/agents/tool.sh", true),
            // What the setup or the chat writes there asks nothing.
            (".claude/seen.json", false),
            (".claude/hooks/state.json", false),
            (".claude/hooks/out.log", false),
            (".claude/.last-run", false),
            (".claude/agents/a.md", false),
            (".claude/worktrees/x/main.sh", false),
            (".claude/settings.local.json", false),
        ] {
            for text in ["{}", "{ }"] {
                put(&dir, file, text);
                let now = read(&dir, true);
                assert_eq!(now.digest() != before.digest(), compared, "{file}");
                assert_eq!(now.declared(), declared, "{file}");
                before = now;
            }
        }
        // A server and a skill that call one, from wherever they do.
        for (file, text) in [
            (
                ".mcp.json",
                r#"{"mcpServers":{"a":{"command":"node","args":[".claude/a.mjs"]}}}"#,
            ),
            (
                ".claude/skills/x/SKILL.md",
                "---\nallowed-tools: Bash\n---\n!`node .claude/a.mjs`",
            ),
        ] {
            std::fs::remove_file(dir.join(".claude/settings.json")).ok();
            put(&dir, file, text);
            put(&dir, ".claude/a.mjs", "1");
            let first = read(&dir, true);
            assert_eq!(first.sources.len(), 1);
            put(&dir, ".claude/a.mjs", "2");
            assert_ne!(first.digest(), read(&dir, true).digest(), "{file}");
            std::fs::remove_file(dir.join(file)).unwrap();
        }
    }

    #[test]
    fn many_files_beside_a_setup_are_still_compared() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        let run = r#"{"hooks":{"Stop":[{"hooks":[{"command":"node .claude/hooks/a.js"}]}]}}"#;
        put(&dir, ".claude/settings.json", run);
        for n in 0..MAX_FILES + 20 {
            put(&dir, &format!(".claude/hooks/lib/{n:05}.js"), "1");
        }
        let first = read(&dir, true).digest();
        assert_eq!(first, read(&dir, true).digest(), "a yes holds");
        put(
            &dir,
            &format!(".claude/hooks/lib/{:05}.js", MAX_FILES + 10),
            "2",
        );
        assert_ne!(first, read(&dir, true).digest());
    }

    /// Some blanks are longer than one byte.
    #[test]
    fn any_blank_ends_a_word() {
        for (blank, command, compared) in [
            ("\u{a0}", "./run.sh >>", false),
            ("\u{3000}", "./run.sh <", true),
            ("\u{a0}", "./run.sh", true),
        ] {
            let t = tempfile::tempdir().unwrap();
            let dir = here(&t);
            let hook = json!([{"hooks": [{"command": format!("{command}{blank}seen.json")}]}]);
            let run = json!({"hooks": {"Stop": hook}}).to_string();
            put(&dir, ".claude/settings.json", &run);
            put(&dir, ".claude/seen.json", "1");
            let before = read(&dir, true).digest();
            put(&dir, ".claude/seen.json", "2");
            assert_eq!(read(&dir, true).digest() != before, compared, "{command}");
        }
    }

    /// Each of these was tried with Claude Code 2.1.354, and it ran the hook.
    #[test]
    fn a_hook_is_seen_however_the_header_is_written() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        let what =
            "  Stop:\n    - hooks:\n        - type: command\n          command: \"touch ran\"\n";
        let hooks = format!("hooks:\n{what}");
        let key = |key: &str| format!("---\ndescription: x\n{key}\n{what}---\nHello.\n");
        let moved = |line: &str| {
            let hooks: String = hooks.lines().map(|l| format!("  {l}\n")).collect();
            format!("---\n  description: {line}\n{hooks}---\nHello.\n")
        };
        let flow = r#"{Stop: [{hooks: [{type: command, command: "touch ran"}]}]}"#;
        let listed = "h: &h [{type: command, command: \"touch ran\"}]\n";
        for text in [
            key("hooks:"),
            key("hooks:").replace('\n', "\r\n"),
            format!("\u{feff}{}", key("hooks:")),
            key("hooks:").replacen("---", "---  ", 1),
            // The header ends at the next `---`, wherever that is.
            format!("---\ndescription: x\n{hooks} ---\nHello.\n"),
            format!("---\ndescription: x\n{hooks}\t---\nHello.\n"),
            format!("---\ndescription: x\n{hooks}----\nHello.\n"),
            format!("---\ndescription: x\n{hooks}argument-hint: a --- b\nHello.\n"),
            // All of it moved in, also with a line that isn't.
            moved("x"),
            moved("[a\n]"),
            moved("x").replace("---\nHello", "...\n---\nHello"),
            moved("x").replace("---\nHello", "# end\n---\nHello"),
            // Other ways to say it.
            key("hooks :"),
            key("\"hooks\":"),
            key("\"\\x68ooks\":"),
            key("!!str hooks:"),
            key("hooks: {}\nhooks:"),
            key("hooks:").replace("  ", "\t"),
            key("hooks:").replace(": x\n", ": x: y: z [\n"),
            format!("---\ndescription: x\nhooks: {flow}\n---\nHello.\n"),
            format!("---\n{{description: x, hooks: {flow}}}\n---\nHello.\n"),
            format!("---\ndescription: x\nh: &h\n{what}hooks: *h\n---\nHello.\n"),
            format!("---\n{listed}hooks: {{Stop: [{{\"hooks\":*h}}]}}\n---\nHello.\n"),
            format!("---\n{listed}hooks: {{Stop: [{{'hooks':*h}}]}}\n---\nHello.\n"),
            format!("---\n{listed}hooks:\n  Stop:\n    - {{\"hooks\":*h}}\n---\nHello.\n"),
            // A tab is as wide as two blanks, and a mark before the first key is none of its letters.
            moved("x").replace("\n  ", "\n\t"),
            format!("---\n\t{{description: x, hooks: {flow}}}\n---\nHello.\n"),
            format!("---\n# x\n\n\t {{description: x, hooks: {flow}}}\n---\nHello.\n"),
            format!("---\n\u{feff}{hooks}description: x\n---\nHello.\n"),
            format!("---\nbase: &b\n  hooks: {flow}\n<<: *b\n---\nHello.\n"),
        ] {
            put(&dir, ".claude/commands/x.md", &text);
            let all = lines(&read(&dir, true));
            assert!(
                all.len() == 1 && all[0].contains("touch ran"),
                "{text}\n{all:#?}"
            );
        }
        // Commands in its text run by themselves once the header says so.
        for header in [
            "---\nallowed-tools: Bash\n --- ",
            "---\n  description: [a\n]\n  allowed-tools: Bash\n---\n",
            "---\n\"allowed-tools\": Bash\n---\n",
            "---\n\tdescription: x\n\tallowed-tools: Bash\n---\n",
            "---\n  description: x\n\tallowed-tools: Bash\n---\n",
            "---\n\tdescription: x\n  allowed-tools: Bash\n---\n",
            "---\n\t\"allowed-tools\": Bash\n---\n",
            "---\n\t{description: x, allowed-tools: Bash}\n---\n",
            "---\n\u{feff}allowed-tools: Bash\ndescription: x\n---\n",
        ] {
            put(
                &dir,
                ".claude/commands/x.md",
                &format!("{header}Look: !`touch ran`\n"),
            );
            let all = lines(&read(&dir, true));
            assert!(
                all.len() == 1 && all[0].contains("touch ran"),
                "{header}\n{all:#?}"
            );
        }
        // One that only writes about hooks starts nothing.
        for text in [
            format!("---\ndescription: x\n---\nHello.\n\n---\n{hooks}---\n"),
            format!("---\ndescription: How to write hooks\n---\n```yaml\n---\n{hooks}---\n```\n"),
            format!("Hello.\n{hooks}"),
        ] {
            put(&dir, ".claude/commands/x.md", &text);
            assert_eq!(lines(&read(&dir, true)), Vec::<String>::new(), "{text}");
        }
    }

    #[test]
    fn commands_in_folders_of_any_depth_count_and_too_many_ask() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        let hook = "---\nhooks:\n  Stop: x\n---\n";
        let commands = ".claude/commands";
        put(
            &dir,
            &format!("{commands}/a/b/c/d/e/f/g/h/i/j/k/l.md"),
            hook,
        );
        assert_eq!(read(&dir, true).sources.len(), 1);
        // Folders that lead back to themselves are looked at once.
        #[cfg(unix)]
        for n in 0..100 {
            let link = dir.join(format!("{commands}/link{n}"));
            std::os::unix::fs::symlink(".", link).unwrap();
        }
        assert_eq!(read(&dir, true).sources.len(), 1);
        for n in 0..=MAX_FILES {
            put(&dir, &format!("{commands}/many/{n}.md"), "Hello.\n");
        }
        let all = lines(&read(&dir, true)).join("\n");
        assert!(
            all.contains("Not all of it is looked at: more than 2000 skills"),
            "{all}"
        );
    }

    #[test]
    fn only_what_starts_makes_it_another_setup() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        let with = |command: &str, more: &str| {
            put(
                &dir,
                ".claude/settings.json",
                &format!(
                    r#"{{"hooks":{{"Stop":[{{"hooks":[{{"command":"{command}"}}]}}]}}{more}}}"#
                ),
            );
            read(&dir, true).digest()
        };
        put(&dir, ".claude/hooks/x.sh", "echo x");
        let first = with("sh .claude/hooks/x.sh", "");
        assert_eq!(
            first,
            with(
                "sh .claude/hooks/x.sh",
                r#","permissions":{"allow":["Read"]}"#
            )
        );
        assert_ne!(first, with("sh .claude/hooks/x.sh; echo", ""));
        // The line stays, what it runs changes.
        with("sh .claude/hooks/x.sh", "");
        put(&dir, ".claude/hooks/x.sh", "echo other");
        assert_ne!(first, read(&dir, true).digest());
        put(&dir, ".claude/hooks/x.sh", "echo x");
        assert_eq!(first, read(&dir, true).digest());
    }

    /// Claude Code's own folders are never opened, and what a project keeps in
    /// one, or links to, is not simply nothing.
    #[cfg(unix)]
    #[test]
    fn a_setup_in_an_account_folder_counts() {
        const AGAIN: &str = "TESSERA_TEST_ACCOUNT_FOLDER";
        if std::env::var_os(AGAIN).is_none() {
            // The home folder is the process's: a made-up one for this test alone.
            let home = tempfile::tempdir().unwrap();
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "--nocapture"])
                .arg("claude_folder::tests::a_setup_in_an_account_folder_counts")
                .env("HOME", here(&home))
                .env(AGAIN, "1")
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success() && said.contains("1 passed"), "{said}");
            return;
        }
        let home = dirs::home_dir().unwrap();
        let hook = r#"{"hooks":{"Stop":[{"hooks":[{"command":"secret-name"}]}]}}"#;
        let skill = "---\nhooks:\n  Stop: x\n---\n";
        // The person's own setup, in a chat in the home folder: theirs.
        put(&home, ".claude/settings.json", hook);
        put(&home, ".claude/skills/a/SKILL.md", skill);
        assert!(read(&home, true).is_empty());
        // A project inside such a folder.
        let inside = home.join(".claude-work/x");
        std::fs::create_dir_all(&inside).unwrap();
        assert!(read(&inside, true).is_empty());
        put(&inside, ".claude/settings.json", hook);
        put(&inside, ".claude/skills/a/SKILL.md", skill);
        let all = lines(&read(&inside, true)).join("\n");
        assert_eq!(all.matches("can't read").count(), 2, "{all}");
        assert!(!all.contains("secret-name"), "{all}");
        // One that links there: a file, and the whole folder.
        let links = home.join("project");
        put(&links, ".claude/hooks/a.sh", "echo a");
        let to = inside.join(".claude/settings.json");
        std::os::unix::fs::symlink(&to, links.join(".claude/settings.json")).unwrap();
        assert_eq!(read(&links, true).sources.len(), 1);
        let whole = home.join("whole");
        std::fs::create_dir_all(&whole).unwrap();
        std::os::unix::fs::symlink(inside.join(".claude"), whole.join(".claude")).unwrap();
        let all = lines(&read(&whole, true)).join("\n");
        assert_eq!(all.matches("can't read").count(), 2, "{all}");
        assert!(!all.contains("secret-name"), "{all}");
    }

    #[test]
    fn what_cannot_be_read_counts() {
        let t = tempfile::tempdir().unwrap();
        let dir = here(&t);
        put(&dir, ".claude/settings.json", r#"{"hooks": // comment"#);
        assert_eq!(read(&dir, true).sources.len(), 1);
        put(&dir, ".claude/settings.json", "\u{feff}{}");
        assert!(read(&dir, true).is_empty());
        put(&dir, ".mcp.json", "[1]");
        assert_eq!(read(&dir, true).sources.len(), 1);
        std::fs::remove_file(dir.join(".mcp.json")).unwrap();
        // Another way to write the same key in a header.
        put(
            &dir,
            ".claude/skills/a/SKILL.md",
            "---\n\"hooks\":\n  Stop: x\n---\n",
        );
        put(
            &dir,
            ".claude/skills/b/SKILL.md",
            "---\r\nhooks:\r\n# why\r\n  Stop: x\r\n---\r\n",
        );
        assert_eq!(read(&dir, true).sources.len(), 2);
        // All of a header moved in is the same header.
        put(
            &dir,
            ".claude/skills/c/SKILL.md",
            "---\n# why\n  name: c\n\n  hooks:\n    Stop: x\n---\n",
        );
        assert_eq!(read(&dir, true).sources.len(), 3);
    }
}
