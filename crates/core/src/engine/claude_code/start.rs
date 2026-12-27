//! How a chat's Claude Code is started: by its turn, or ahead of the message
//! while that is still being written (`Request::GetReady`).
//!
//! A start takes most of a second on a good computer and several on a busy
//! one: the program, its servers, the conversation. Begun with the first
//! letter, all of that is done by the time the message is sent. Nothing of the
//! chat goes to it and no model is asked: Claude Code does what it does before
//! any first message, and waits. The chat's next turn takes it like one kept
//! from the last turn ([`ClaudeProcs`]), if it would start the same one
//! itself. Otherwise it goes, at the latest after [`WAIT`].

use std::collections::BTreeMap;
use std::time::SystemTime;

use super::*;

/// How long one waits for the message after the last sign that it is written.
const WAIT: Duration = Duration::from_secs(5 * 60);
/// How long a turn waits for one that is just being started. It would need as
/// long itself: this is for what must not happen.
const START_AHEAD: Duration = Duration::from_secs(20);
/// How long one waits until those that others write for have started.
const IN_LINE: Duration = Duration::from_secs(5);
/// How often a turn has `claude` asked about itself (its version, the sign-in).
const CHECK_EVERY: Duration = Duration::from_secs(15 * 60);
/// How long after the turn began: by then its own start is over.
const CHECK_AFTER: Duration = Duration::from_secs(10);

/// What a chat is set to when its Claude Code starts.
pub(super) struct Set {
    pub account: cc::Account,
    pub model: ModelRef,
    pub mode: PermissionMode,
    pub thinking: ThinkingLevel,
    pub fast: bool,
    pub private: bool,
    /// Tessera's own helper (the memory review): its tools only.
    pub helper: bool,
    pub dir: PathBuf,
}

/// All a process is started with.
pub(super) struct Start {
    pub set: Set,
    pub tools: Vec<ToolSpec>,
    /// Tessera's context, absent in private chats (search can still be bridged).
    pub context: Option<cc::FrozenContext>,
    limits: cc::ToolLimits,
    sandbox: Option<(crate::sandbox::Spec, bool)>,
    /// Tessera's hooks: copies of files before Claude Code changes them (for
    /// rewind) and the verification note. Not in private chats (nothing is
    /// kept) or Tessera's own helpers (no tools of Claude Code's).
    pub hooks: bool,
    verify: bool,
    uploads: Option<PathBuf>,
    pub folder: folder::Use,
    context_epoch: u64,
}

impl Start {
    fn launch<'a>(&'a self, resume: Option<&'a str>, context: Option<&'a Path>) -> cc::Launch<'a> {
        cc::Launch {
            model: &self.set.model.model,
            effort: cc::effort(self.set.thinking),
            fast: self.set.fast,
            mode: self.set.mode,
            resume,
            private: self.set.private,
            add_dirs: self.uploads.iter().cloned().collect(),
            bridge: !self.tools.is_empty(),
            context,
            limits: self.limits.clone(),
            helper: self.set.helper,
            own_only: self.folder.own_only,
        }
    }

    /// A process that is open already takes a turn only if it would be started
    /// exactly the same way now: same flags, folder, sandbox, context and
    /// hooks. (And on the same Claude Code conversation: [`Parked::session`].)
    pub fn key(&self) -> String {
        format!(
            "{}\u{1e}{}\u{1e}{}\u{1e}{:?}\u{1e}{}\u{1e}{}\u{1e}{}\u{1e}{}\u{1e}{}",
            self.set.account.key(),
            cc::args(&self.launch(None, None)).join("\u{1f}"),
            self.set.dir.display(),
            self.sandbox,
            self.context.as_ref().map_or("", |c| c.text.as_str()),
            self.hooks && self.verify,
            serde_json::to_string(&self.tools).expect("tool specs serialize"),
            self.context_epoch,
            self.folder.agreed.as_deref().unwrap_or(""),
        )
    }
}

/// Whether a chat goes on with this conversation of Claude Code's: only if it
/// is the chat's own, in the same folder (it keeps them by folder) and on the
/// same account (each keeps its own).
///
/// An edited, moved or sorted profile entry does not end it: only what it is
/// told about the profile is renewed. It does end when this chat has just lost
/// the personal shelf: that conversation was held with those entries in view.
/// A link from before the shelves (`None`) continues like any other.
pub(super) fn goes_on(
    l: &Link,
    sid: &str,
    cwd: &Path,
    provider: &str,
    profile_scope: Option<(bool, u64)>,
) -> bool {
    !lost_personal(l.profile_scope, profile_scope)
        && l.owner == sid
        && l.dir == dir_key(cwd)
        && l.on_account(provider)
}

/// Claude Code's answer to `initialize`: whether it took Tessera's hooks, or
/// what to say. `None`: this line is something else.
pub(super) fn hooks_taken(v: &Value) -> Option<Result<(), &'static str>> {
    let said = |path: &str| v.pointer(path).and_then(Value::as_str);
    if said("/type") != Some("control_response") || said("/response/request_id") != Some("init") {
        return None;
    }
    let is = |what: &str| {
        let what = format!("/response/response/{what}");
        v.pointer(&what).and_then(Value::as_bool)
    };
    if said("/response/subtype") != Some("success") || is("hooks_applied") == Some(false) {
        return Some(Err(
            "Claude Code refused Tessera's permission hooks. No user work was sent. Update Claude Code in Settings, Models, then try again.",
        ));
    }
    // One that doesn't know `onFailure` would let an action run when
    // Tessera's answer to it fails.
    if is("hook_on_failure_supported") != Some(true) {
        return Some(Err(
            "Claude Code is too old here to wait for Tessera's permission every time. No user work was sent. Update Claude Code in Settings, Models, then try again.",
        ));
    }
    Some(Ok(()))
}

/// What Claude Code finds when it starts and keeps from then on. One started
/// ahead of the message is only of use while all of it is still so.
#[derive(Clone, PartialEq)]
pub(super) struct Read {
    day: String,
    /// Whose sign-in it has.
    account: Option<String>,
    files: Files,
    /// The project's CLAUDE.md where Tessera hands it over, cleaned of what is
    /// saved by then: its digest.
    instructions: String,
}

/// The files it reads: how long each is, and from when.
type Files = BTreeMap<PathBuf, (u64, Option<SystemTime>)>;

/// More files than this aren't compared: none starts ahead there.
const MOST_FILES: usize = 500;
/// Nobody looks at files for longer than this: where they don't answer none
/// starts ahead, and a message starts its own.
pub(super) const LOOK: Duration = Duration::from_secs(2);

/// What a look at files came to, if it did in time (one may lie on a network
/// drive that is gone).
async fn in_time<T: Send + 'static>(look: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let look = tokio::task::spawn_blocking(look);
    tokio::time::timeout(LOOK, look).await.ok()?.ok()
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// How the model is to work. It may import other files.
    Instructions,
    /// One of those. (A folder can't be.)
    Import,
    Other,
}

/// The files Claude Code reads when it starts in `dir`: there and in every
/// folder above. `None`: that can't be told, as they are too many, or one lies
/// in the person's own account folder (in their `home`), which nobody looks into.
fn files(dir: &Path, home: Option<&Path>) -> Option<Files> {
    use Kind::*;
    let account = |path: &Path, home| crate::tools::claude_state_path_on(path, cfg!(windows), home);
    let real = |path: &Path| crate::platform::canonicalize(path).ok();
    let real_home = home.and_then(real);
    // (The last ones first: whatever is imported is known by then.)
    let mut todo = Vec::new();
    for (name, kind) in [
        (".mcp.json", Other),
        (".claude/settings.json", Other),
        (".claude/settings.local.json", Other),
        (".claude/skills", Other),
        (".claude/output-styles", Other),
        (".claude/commands", Other),
        (".claude/agents", Other),
        (".claude/rules", Instructions),
        (".claude/CLAUDE.md", Instructions),
        ("CLAUDE.local.md", Instructions),
        ("CLAUDE.md", Instructions),
    ] {
        // (At home `.claude` is the account folder: what is new in there counts
        // from the next start.)
        let its =
            |d: &&Path| !name.starts_with(".claude") || home.is_none() || real(d) != real_home;
        todo.extend(dir.ancestors().filter(its).map(|d| (d.join(name), kind)));
    }
    let mut all = Files::new();
    while let Some((path, kind)) = todo.pop() {
        if account(&path, home) || all.len() > MOST_FILES {
            return None;
        }
        let Some(file) = real(&path) else {
            continue; // It isn't there.
        };
        // (Also where a link leads there.)
        if account(&file, real_home.as_deref()) {
            return None;
        }
        let is = std::fs::metadata(&file).ok()?;
        if all.contains_key(&file) || (is.is_dir() && kind == Import) {
            continue;
        }
        if is.is_dir() {
            for inside in std::fs::read_dir(&file).ok()? {
                todo.push((inside.ok()?.path(), kind));
            }
        } else if kind != Other
            && let Ok(opened) = crate::tools::file_object::Opened::open(&file)
        {
            if account(&opened.path, real_home.as_deref()) {
                return None;
            }
            let text = opened.read_bounded(1024 * 1024).ok()?;
            for name in imported(&String::from_utf8_lossy(&text))? {
                match name.strip_prefix("~/") {
                    Some(rest) => todo.extend(home.map(|h| (h.join(rest), Import))),
                    None => todo.extend(
                        [&path, &file].map(|from| (from.with_file_name("").join(name), Import)),
                    ),
                }
            }
        }
        all.insert(file, (is.len(), is.modified().ok()));
    }
    Some(all)
}

/// What a text of instructions may import: `@` and a path. More than Claude
/// Code takes, which costs a look and no more: what isn't there doesn't count.
/// `None`: they are too many, or one is written in a way it reads otherwise.
fn imported(text: &str) -> Option<Vec<&str>> {
    let mut all = Vec::new();
    for word in text.split_whitespace().filter(|w| w.contains('@')) {
        for (at, _) in word.match_indices('@') {
            let name = &word[at + 1..];
            if word.len() > 4096 || name.contains('\\') || all.len() > 4 * MOST_FILES {
                return None;
            }
            // What Markdown puts around it is no part of it: `**@a.md**`, `[@a.md](b)`.
            let ends = |c: char| c.is_ascii_punctuation() && !"/.-@".contains(c);
            all.extend(name.match_indices(ends).map(|(end, _)| &name[..end]));
            let bare = name.trim_end_matches(|c: char| c.is_ascii_punctuation() && c != '/');
            all.extend([name, bare]);
        }
    }
    all.retain(|name| !name.is_empty());
    Some(all)
}

/// One started ahead of the message, until the chat's turn takes it.
pub(super) struct Ahead {
    pub rt: Arc<Rt>,
    tools: Vec<ToolSpec>,
    folder: folder::Use,
    model: ModelRef,
    fast: bool,
    pub read: Read,
    /// Until it is up, no other one starts ([`ClaudeProcs::alone`]).
    alone: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Ahead {
    /// A line from it. `Err`: no turn can take it (why, for the log). What is
    /// wrong with it the turn says that starts the next one.
    pub async fn heard(
        &mut self,
        me: &std::sync::Weak<Inner>,
        proc: &mut Proc,
        v: &Value,
    ) -> Result<(), &'static str> {
        let Some(me) = me.upgrade() else {
            return Err("the server is stopping");
        };
        if let Some(taken) = hooks_taken(v) {
            self.alone = None;
            taken.map_err(|_| "it doesn't take Tessera's hooks")?;
            if !me.claude_folder_is(&self.rt, &self.folder).await {
                return Err("its folder's setup changed");
            }
            proc.ready = true;
            let reply = v.pointer("/response/response").unwrap_or(&Value::Null);
            me.claude_models_told(&self.model, self.fast, reply);
            return Ok(());
        }
        match v.get("type").and_then(Value::as_str) {
            Some("control_request") => {
                if let Some(tx) = &proc.wtx {
                    let _ = tx.send(self.answer(v));
                }
                Ok(())
            }
            // It was given nothing to do: whatever it begins is no turn of
            // this chat.
            Some("result") => Err("it ended by itself"),
            _ if BackgroundWait::answers(v) => Err("it began by itself"),
            _ => Ok(()),
        }
    }

    /// It asks for Tessera's tools as it starts. Nothing runs yet.
    fn answer(&self, v: &Value) -> String {
        let ours = v.pointer("/request/server_name").and_then(Value::as_str) == Some(cc::SERVER);
        if ours
            && let Some(message) = v.pointer("/request/message")
            && let Some(id) = v.get("request_id").and_then(Value::as_str)
            && let cc::Rpc::Reply(reply) = cc::mcp_request(message, &self.tools)
        {
            return cc::mcp_line(id, reply);
        }
        cc::decline_request(v, NO_TURN)
    }
}

/// A chat for which one is being started ([`ClaudeProcs::starting`]): a turn
/// that begins meanwhile waits until that is over, and takes it.
struct Starting {
    all: Arc<Mutex<HashMap<String, CancellationToken>>>,
    sid: String,
    over: CancellationToken,
}

impl Starting {
    /// Whether it is still wanted: no turn went on without it, and nothing
    /// ended the conversation it goes on with.
    fn wanted(&self) -> Result<(), &'static str> {
        match self.over.is_cancelled() {
            true => Err("it isn't wanted any more"),
            false => Ok(()),
        }
    }

    /// It is over: `then` runs if it is still wanted.
    fn over(self, then: impl FnOnce()) -> Result<(), &'static str> {
        let _all = self.all.lock();
        self.wanted().map(|()| then())
    }
}

impl Drop for Starting {
    fn drop(&mut self) {
        // (Its place may be another's by now.)
        if !self.over.is_cancelled() {
            self.all.lock().remove(&self.sid);
        }
        self.over.cancel();
    }
}

/// A chat that doesn't exist yet: on which device its first message is being
/// written, when that was last heard, and what it would begin as.
pub(super) struct NewChat {
    device: Option<String>,
    heard: tokio::time::Instant,
    rt: Arc<Rt>,
}

/// Two new chats that are made with the same.
fn like(a: &RtState, b: &RtState) -> bool {
    let made = |st: &RtState| {
        (
            st.info.cwd.clone(),
            st.info.model.clone(),
            st.info.bot_id.clone(),
            st.info.lean,
        )
    };
    made(a) == made(b)
}

impl ClaudeProcs {
    /// One is being started for this chat right now: until that is over, but
    /// not for ever, its turn waits for it. `false`: the turn was stopped.
    pub(super) async fn started(&self, sid: &str, cancel: &CancellationToken) -> bool {
        let Some(over) = self.starting.lock().get(sid).cloned() else {
            return true;
        };
        tokio::select! {
            // (A Stop ends both.)
            _ = over.cancelled() => return !cancel.is_cancelled(),
            _ = cancel.cancelled() => {}
            _ = tokio::time::sleep(START_AHEAD) => {}
        }
        self.unwanted(sid);
        !cancel.is_cancelled()
    }

    /// What is being started for this chat is closed as soon as it is there.
    pub(super) fn unwanted(&self, sid: &str) {
        if let Some(over) = self.starting.lock().remove(sid) {
            over.cancel();
        }
    }
}

impl Inner {
    /// Work out how a chat's Claude Code is started now. `context`: the one
    /// its conversation started with, if what it says of the profile still
    /// holds. Beside it what was found in the parts of a new one.
    pub(super) fn claude_start(
        &self,
        rt: &Rt,
        sid: &str,
        mut set: Set,
        context: Option<cc::FrozenContext>,
        folder: folder::Use,
        context_epoch: u64,
    ) -> (Start, Vec<String>) {
        let mut findings = Vec::new();
        let (tools, context, limits) = {
            let st = rt.st.lock();
            let tools = self.claude_bridge_tools(&st);
            // The context its conversation started with, while the tools are
            // the same (see `Link::context`).
            let names: Vec<String> = tools.iter().map(|t| t.name.clone()).collect();
            let context = (!set.private && !set.helper).then(|| {
                context
                    .filter(|c| c.distinct && (c.tools == names || st.internal.claude_secure_entry))
                    .map(|mut c| {
                        c.tools = names.clone();
                        // The stored values may have changed since this context was frozen.
                        c.text = crate::prompt::redact_saved(&c.text, &self.redaction_secrets());
                        c
                    })
                    .unwrap_or_else(|| {
                        let (text, found) = self.claude_context_scanned(&st, &tools);
                        findings = found;
                        cc::FrozenContext {
                            text,
                            tools: names,
                            distinct: true,
                        }
                    })
            });
            let mut limits = cc::limits_for(Some(&self.claude_capabilities(&st)));
            if st.depth > 0 {
                limits.only.retain(|tool| *tool != "Workflow");
                limits.deny.push("Workflow");
            }
            limits.own_mcp_off = !self.claude_external_allowed(&st, None);
            if self.claude_tessera_search() {
                limits.only.retain(|tool| *tool != "WebSearch");
                limits.deny.push("WebSearch");
            }
            if !self.redaction_secrets().is_empty() {
                limits.protect_secrets();
            }
            (tools, context, limits)
        };
        // The command sandbox, as for the agent's commands: Tessera's data and
        // credentials hidden, Claude Code's own and the network left as they are.
        // Where commands share a process namespace, Claude Code has one apart
        // from its chat's: they can't look at the one that speaks for the chat.
        let sandbox = Self::claude_sandbox(self.session_sandbox(sid)).map(|(mut spec, strict)| {
            spec.group.push_str(" Claude Code");
            (spec, strict)
        });
        set.fast &= !set.helper
            && self
                .providers
                .model_info(&set.model)
                .is_some_and(|i| i.fast);
        let hooks = !set.private && !set.helper;
        let verify = self.config.read().agent.verify_check != VerifyCheck::Off;
        let uploads = self.paths.uploads_dir().join(sid);
        // There before any file is: one that is open already takes it then.
        if hooks && self.root_session(sid) == sid {
            let _ = crate::engine::notify::make_private_dir(&uploads);
        }
        let start = Start {
            set,
            tools,
            context,
            limits,
            sandbox,
            hooks,
            verify,
            uploads: Some(uploads).filter(|dir| dir.is_dir()),
            folder,
            context_epoch,
        };
        (start, findings)
    }

    /// Start `claude` on its conversation `resume`, or on a new one.
    /// `instructions`: what comes with the context for this run alone.
    pub(super) fn claude_spawn(
        &self,
        sid: &str,
        path: &Path,
        start: &Start,
        instructions: &str,
        resume: Option<&str>,
        directory: crate::tools::file_object::ProcessDirectory,
    ) -> Result<Proc, String> {
        // The frozen context stays as it is: the folder's instructions come
        // and go with the answer about the folder.
        let context = start.context.as_ref();
        let scratch = context
            .map(|c| RunFiles::with_context(&format!("{}{instructions}", c.text)))
            .transpose()
            .map_err(|e| format!("Could not prepare Claude Code's run: {e}"))?;
        let args = cc::args(&start.launch(resume, scratch.as_ref().map(|s| s.context.as_path())));
        Proc::spawn(
            path,
            &self.root_session(sid),
            &start.set.account,
            args,
            directory,
            start.sandbox.as_ref(),
            scratch,
            cc::initialize_line("init", start.hooks, start.verify),
            &self.config.read().agent.pass_env,
            start.set.private,
            sid,
        )
    }

    /// Now and then `claude` is asked about itself, which starts it twice.
    /// Nobody waits for that where one is known that worked: whatever is wrong
    /// with it by now, the turn finds out by itself. `true`: it was waited for.
    pub(super) async fn claude_check(self: &Arc<Self>, account: &cc::Account) -> bool {
        let key = account.key();
        let known = self.providers.claude_code(&key);
        if known.is_some() && !self.providers.claude_check_due(&key, CHECK_EVERY) {
            return false;
        }
        let works = known.is_some_and(|d| {
            d.version.is_some() && !d.too_old() && d.path.is_some_and(|p| p.is_file())
        });
        if !works {
            self.claude_code_detect(account).await;
            return true;
        }
        if self.providers.claim_claude_check(&key, CHECK_EVERY) {
            let (me, account) = (self.me.clone(), account.clone());
            tokio::spawn(async move {
                tokio::time::sleep(CHECK_AFTER).await;
                if let Some(me) = me.upgrade() {
                    me.claude_code_detect(&account).await;
                }
            });
        }
        false
    }

    /// Whether a process started now would wait for this chat's next message.
    fn claude_awaits(&self, st: &RtState) -> bool {
        !st.running
            && !st.rewinding
            && !st.info.private
            && !st.info.internal
            && st.info.kind != SessionKind::Subagent
            && !is_room(&st.info)
            && self.runs_claude_code(st)
            && self.check_actor(st).is_ok()
    }

    /// What a process that starts now with these `instructions` would find
    /// ([`Read`]). `None`: nobody is known to be signed in, or it can't be told.
    pub(super) async fn claude_read(&self, set: &Set, instructions: &str) -> Option<Read> {
        let known = self.providers.claude_code(&set.account.key());
        let known = known.filter(|d| d.signed_in)?;
        let dir = set.dir.clone();
        let files = move || files(&dir, dirs::home_dir().as_deref());
        Some(Read {
            day: crate::prompt::current_environment(&set.model),
            account: known.account,
            files: in_time(files).await??,
            instructions: crate::util::json_digest(&json!(instructions)),
        })
    }

    /// Someone writes in this chat: its Claude Code is there when the message
    /// comes. Where anything is in the way nothing happens, and nobody is
    /// told: the turn starts one, as ever.
    pub(in crate::engine) fn claude_get_ready(self: &Arc<Self>, rt: Arc<Rt>) {
        let minutes = self.config.read().agent.claude_keep_open_minutes;
        let wait = WAIT.min(Duration::from_secs(u64::from(minutes) * 60));
        let sid = {
            let st = rt.st.lock();
            if wait.is_zero() || !self.claude_awaits(&st) {
                return;
            }
            // One that is there stays for this message (if it is still the right one).
            if let Some(p) = self.claude.parked.lock().get_mut(&st.info.id) {
                p.stays(wait);
            }
            st.info.id.clone()
        };
        let me = self.clone();
        tokio::spawn(async move {
            if let Err(why) = me.claude_start_ahead(&rt, &sid, wait).await {
                tracing::debug!("session {sid}: no Claude Code ahead of the message ({why})");
            }
        });
    }

    /// Something else was chosen for this chat. Where one waits for a message
    /// that is being written, or is about to, the right one takes its place
    /// now, not only when the message is there.
    pub(in crate::engine) fn claude_chosen_anew(self: &Arc<Self>, rt: &Arc<Rt>) {
        let id = rt.st.lock().info.id.clone();
        if self.claude.has_ahead(&id) || self.claude.starting.lock().contains_key(&id) {
            self.claude_get_ready(rt.clone());
        }
    }

    /// From now on a turn of this chat waits for the one that is started here.
    /// `None`: one runs already.
    fn claude_starting(&self, rt: &Rt, sid: &str) -> Option<Starting> {
        let st = rt.st.lock();
        let over = CancellationToken::new();
        let all = self.claude.starting.clone();
        // (While the chat is locked: a turn that begins now sees it.)
        self.claude_awaits(&st)
            .then(|| all.lock().insert(sid.into(), over.clone()))?;
        let sid = sid.to_string();
        Some(Starting { all, sid, over })
    }

    /// The chats that don't exist yet. Whose message never came is forgotten.
    fn claude_new_chats(&self) -> parking_lot::MutexGuard<'_, Vec<NewChat>> {
        let mut new = self.claude.new_chats.lock();
        new.retain(|n| {
            let still = n.heard.elapsed() < WAIT;
            if !still {
                // (The folder for its files was made ahead as well.)
                let files = self.paths.uploads_dir().join(&n.rt.st.lock().info.id);
                let _ = std::fs::remove_dir(files);
            }
            still
        });
        new
    }

    /// Someone writes the first message of a new chat on `device`, which would
    /// begin as `st`. There is no such chat before that message: until then
    /// only its Claude Code knows the id it will have
    /// ([`Self::claude_new_chat`]).
    pub(in crate::engine) fn claude_get_new_chat_ready(
        self: &Arc<Self>,
        mut st: RtState,
        device: Option<&str>,
    ) {
        let heard = tokio::time::Instant::now();
        let mut new = self.claude_new_chats();
        // One for each device: set to something else, the next one takes the
        // place of the one before.
        let rt = match (new.iter_mut()).find(|n| n.device.as_deref() == device) {
            Some(n) => {
                n.heard = heard;
                let mut was = n.rt.st.lock();
                st.info.id.clone_from(&was.info.id);
                st.approvals_on.clone_from(&was.info.id);
                *was = st;
                n.rt.clone()
            }
            None => {
                let (device, rt) = (device.map(str::to_string), Rt::new(st));
                new.push(NewChat {
                    device,
                    heard,
                    rt: rt.clone(),
                });
                rt
            }
        };
        drop(new);
        self.claude_get_ready(rt);
    }

    /// A chat is made on `device`. If the first message of one like it was
    /// being written there, its Claude Code runs under an id that this chat
    /// gets now.
    pub(in crate::engine) fn claude_new_chat(&self, st: &mut RtState, device: Option<&str>) {
        let mut new = self.claude_new_chats();
        let its = |n: &NewChat| n.device.as_deref() == device && like(&n.rt.st.lock(), st);
        if let Some(at) = new.iter().position(its) {
            st.info.id = new.remove(at).rt.st.lock().info.id.clone();
            st.approvals_on.clone_from(&st.info.id);
        }
    }

    async fn claude_start_ahead(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        sid: &str,
        wait: Duration,
    ) -> Result<(), String> {
        // One after the other: each has to see the memory the one before took.
        let alone = self.claude.alone.clone().lock_owned();
        let alone = tokio::time::timeout(IN_LINE, alone).await;
        let alone = alone.map_err(|_| "others are starting")?;
        // (A new chat may have been made meanwhile: from then on it is asked.)
        let rt = &self.live_session(sid).unwrap_or_else(|| rt.clone());
        let starting = self.claude_starting(rt, sid);
        let starting = starting.ok_or("its message was faster")?;
        if self.winding.holds(sid) || self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("the server is about to restart".into());
        }
        if self.stopped_here().is_some() {
            return Err("this computer is stopped".into());
        }
        let (model, dir, mode, thinking, fast, link, context_epoch, profile_scope, secure_entry) = {
            let st = rt.st.lock();
            (
                self.effective_model(&st),
                PathBuf::from(&st.info.cwd),
                self.effective_permission(&st),
                st.info.thinking,
                st.info.fast,
                self.claude_link(&st),
                st.internal.claude_context_epoch,
                self.memory_for(&st).profile_scope(),
                st.internal.claude_secure_entry,
            )
        };
        let account = self.claude_account(&model.provider);
        let account = account.map_err(|e| e.message)?;
        self.claude_check(&account).await;
        let path = self.claude_path(&account).ok_or("it isn't installed")?;
        // (As a turn has it from what the chat holds: `claude_code_attempt`.)
        let known = |l: &Link| matches!(self.store.entry(sid, l.seq), Ok(Some(e)) if e.ts == l.ts);
        let link =
            link.filter(|l| goes_on(l, sid, &dir, &model.provider, profile_scope) && known(l));
        if link.as_ref().is_some_and(|l| !l.rests) {
            return Err("it may go on by itself".into());
        }
        let folder = self.claude_folder_ahead(rt, &dir).await;
        let folder = folder.ok_or("its folder needs a word first")?;
        let directory = self.process_directory(rt, &dir)?;
        let place = directory.identity();
        let set = Set {
            account,
            model,
            mode,
            thinking,
            fast,
            private: false,
            helper: false,
            dir,
        };
        let told = |l: &&Link| profile_scope.is_some() && l.profile_scope == profile_scope;
        let context = (link.as_ref().filter(told)).and_then(|l| l.context.clone());
        let (start, mut findings) = self.claude_start(rt, sid, set, context, folder, context_epoch);
        let (instructions, more) = self.claude_folder_instructions(&start);
        findings.extend(more);
        let read = self.claude_read(&start.set, &instructions).await;
        let read = read.ok_or("nobody is signed in, or what it reads can't be told")?;
        let session = link.map(|l| l.session);
        let key = start.key();
        // One is there already: another only if its turn would start another.
        let now = Now {
            session: session.as_deref(),
            key: &key,
            place,
            read: Some(&read),
            secure_entry,
        };
        let fits = |p: &Parked| p.carried() || p.fits(&now);
        if self.claude.parked.lock().get(sid).is_some_and(fits) {
            return Ok(());
        }
        starting.wanted()?;
        if let Some(other) = self.claude.take(sid) {
            let _ = other.rest(sid, &self.claude.left).await;
        }
        let enough = *self.claude.memory_for_test.lock();
        if !enough.unwrap_or_else(crate::budget::memory_for_more) {
            return Err("little memory is free".into());
        }
        if (findings.iter()).any(|f| !rt.st.lock().internal.flagged.contains(f)) {
            return Err("something was found in what it is told".into());
        }
        starting.wanted()?;
        let resume = session.as_deref();
        let proc = self.claude_spawn(sid, &path, &start, &instructions, resume, directory)?;
        let kept = Kept {
            key,
            session,
            place,
            wait,
            ahead: Some(Ahead {
                rt: rt.clone(),
                tools: start.tools,
                folder: start.folder,
                model: start.set.model,
                fast: start.set.fast,
                read,
                alone: Some(alone),
            }),
        };
        let mut late = Some(proc);
        let there =
            starting.over(|| self.claude_park(sid, late.take().expect("just started"), kept));
        if let Some(proc) = late {
            proc.close().await;
        }
        Ok(there?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whatever Claude Code reads when it starts is in the list, wherever it
    /// stands, and nothing else is.
    #[test]
    fn the_files_claude_code_reads_when_it_starts_are_known() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().canonicalize().unwrap();
        let work = top.join("a/b");
        let write = |name: &str, text: &str| {
            let path = top.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            path
        };
        let mut before = files(&work, None).unwrap();
        for (name, text) in [
            (
                "CLAUDE.md",
                "See @docs/style.md, (@a/b/README), and @docs.\n",
            ),
            ("docs/style.md", "- @deeper.md#tabs"),
            (
                "docs/deeper.md",
                "**@bold.md** or [this](@link.md)\n|a|@cell.md|\n@../CLAUDE.md",
            ),
            ("docs/bold.md", "Use tabs."),
            ("docs/link.md", "Use tabs, please."),
            ("docs/cell.md", "ann@example.com wants tabs."),
            ("a/CLAUDE.local.md", "Mine: @b/README"),
            ("a/b/README", "Read me."),
            ("a/b/.claude/CLAUDE.md", "The project."),
            (".claude/rules/web/style.md", "Two spaces. @more.md"),
            (".claude/rules/web/more.md", "Or four."),
            ("a/.claude/commands/ship.md", "Ship it."),
            ("a/b/.claude/agents/reviewer.md", "Look twice."),
            ("a/b/.claude/skills/build/SKILL.md", "make"),
            ("a/b/.claude/settings.json", "{}"),
            ("a/.mcp.json", "{}"),
        ] {
            let path = write(name, text);
            let now = files(&work, None).unwrap();
            assert!(now.contains_key(&path) && now != before, "{name}: {now:#?}");
            std::fs::write(&path, format!("{text}\n")).unwrap();
            assert!(files(&work, None).unwrap() != now, "{name} changed");
            before = files(&work, None).unwrap();
        }
        write("a/b/src/main.rs", "fn main() {}");
        write("docs/other.md", "Nobody names it.");
        assert!(files(&work, None).unwrap() == before);
    }

    /// Where it can't be told, nothing starts ahead: one that is written
    /// another way, too many files or too many words that could be one.
    #[test]
    fn what_cannot_be_told_simply_is_not_guessed() {
        let dir = tempfile::tempdir().unwrap();
        let known = |text: &str| {
            std::fs::write(dir.path().join("CLAUDE.md"), text).unwrap();
            files(dir.path(), None).is_some()
        };
        assert!(known("Use tabs. @no-such-file.md"));
        assert!(!known("@with\\ a\\ space.md"));
        assert!(!known(&"@".repeat(5000)));
        assert!(!known(&"@a ".repeat(5000)));
        assert!(known("Use tabs."));
        let rules = dir.path().join(".claude/rules");
        std::fs::create_dir_all(&rules).unwrap();
        for n in 0..=MOST_FILES {
            std::fs::write(rules.join(format!("{n}.md")), "One more.").unwrap();
        }
        assert!(files(dir.path(), None).is_none());
    }

    /// Nor does anybody wait for a drive that is gone.
    #[tokio::test]
    async fn a_look_that_takes_too_long_is_given_up() {
        let (back, gone) = std::sync::mpsc::channel::<()>();
        let look = in_time(move || gone.recv().is_ok());
        let seen = tokio::time::timeout(2 * LOOK, look).await;
        drop(back);
        assert_eq!(seen, Ok(None));
        assert_eq!(in_time(|| 7).await, Some(7));
    }

    /// Nobody looks into the person's own account folder. At home it isn't
    /// compared, whatever name leads there, and where something else leads into
    /// it nothing starts ahead.
    #[cfg(unix)]
    #[test]
    fn the_account_folder_is_never_looked_into() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().canonicalize().unwrap();
        let (home, work) = (top.join("ann"), top.join("ann/work"));
        std::fs::create_dir_all(home.join(".claude/rules")).unwrap();
        std::fs::create_dir_all(work.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/CLAUDE.md"), "Mine.").unwrap();
        std::fs::write(home.join("CLAUDE.md"), "At home.").unwrap();
        let other = top.join("home-of-ann");
        std::os::unix::fs::symlink(&home, &other).unwrap();
        let only = [home.join("CLAUDE.md")];
        for home in [&home, &other] {
            for dir in [home, &work, &other.join("work")] {
                let found = files(dir, Some(home)).unwrap();
                let below = found.keys().filter(|p| p.starts_with(&top));
                assert!(below.eq(&only), "{dir:?} of {home:?}: {found:#?}");
            }
        }
        let rules = work.join(".claude/rules");
        std::os::unix::fs::symlink(home.join(".claude/rules"), &rules).unwrap();
        assert!(files(&work, Some(&home)).is_none(), "a link");
        assert!(files(&work, Some(&other)).is_none(), "a link");
        std::fs::remove_file(&rules).unwrap();
        std::fs::write(work.join("CLAUDE.md"), "@~/.claude/none.md").unwrap();
        assert!(files(&work, Some(&home)).is_none(), "an import");
    }

    /// One is taken only while all it found is still so: also the day, and
    /// whose sign-in it has.
    #[tokio::test]
    async fn what_one_found_has_to_be_so_when_the_message_comes() {
        let read = |day: &str, account: &str, file: &str| Read {
            day: day.into(),
            account: Some(account.into()),
            files: Files::from([(file.into(), (1, None))]),
            instructions: String::new(),
        };
        let had = read("Friday", "ann@example.com", "CLAUDE.md");
        let one = Parked {
            id: String::new(),
            key: "key".into(),
            session: None,
            place: None,
            since: std::time::Instant::now(),
            until: Arc::new(Mutex::new(tokio::time::Instant::now())),
            cancel: CancellationToken::new(),
            task: tokio::spawn(async { None }),
            carried: Default::default(),
            ahead: Some(had.clone()),
        };
        let fits = |read: Option<&Read>| {
            one.fits(&Now {
                session: None,
                key: "key",
                place: None,
                read,
                secure_entry: false,
            })
        };
        assert!(fits(Some(&had)));
        assert!(!fits(None), "it can't be told any more");
        for other in [
            read("Saturday", "ann@example.com", "CLAUDE.md"),
            read("Friday", "bob@example.com", "CLAUDE.md"),
            read("Friday", "ann@example.com", "CLAUDE.local.md"),
        ] {
            assert!(!fits(Some(&other)));
        }
    }
}
