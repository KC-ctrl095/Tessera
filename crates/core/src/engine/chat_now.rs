//! What a chat is doing (`SessionInfo::now`), in a few words for every place
//! that lists chats: what it needs from the person, what it does and how far
//! it is, what it waits for, why it stopped. Never a command, a search, an
//! address or an ID: a sentence with one of them in it is left out.
//!
//! `capture_snapshot` puts it together, so it goes out with every change of
//! the chat and needs no save of its own.
use std::sync::LazyLock;

use regex::Regex;

use super::*;

/// A password card stays open after its turn, so it is kept with the chat
/// (`ChatNow::needs`). Every other wait ends with the turn that asks.
const LOGIN: &str = "login";
const GO_ON: &str = "Reply to go on";
/// Its own wake waits for a command (`job` `wake`).
pub(super) const FOR_A_COMMAND: &str = "Waiting for a command";
/// A note between two steps is a sentence or two. What is longer than this
/// (bytes) while it is being written is the answer.
const NOTE: usize = 400;

/// What only the running server knows of it.
#[derive(Default)]
pub(super) struct Live {
    /// What it waits for the person with, oldest first, each by its number.
    asks: Vec<(u64, ChatNeed)>,
    asked: u64,
    /// In this turn: the agent's own words, and its calls that run, the
    /// newest last.
    said: String,
    steps: Vec<Step>,
    /// What the last one does or did, and since when none runs any more.
    call: String,
    over: Option<u64>,
    /// It is writing its answer.
    writes: bool,
    /// Whose turn it is in a room ("ada").
    speaks: String,
    /// Calls that wait for helpers, and those helpers.
    helper_calls: usize,
    helpers: Helpers,
    /// This helper in its own chat: at work, or waiting for its turn.
    counted: (bool, bool),
    /// When the wait in `SessionInfo::waiting` ends.
    until: Option<u64>,
    /// "Paused after …": the turn ended before the work did.
    paused: String,
}

/// A call that runs.
struct Step {
    call: String,
    words: String,
    since: u64,
}

/// The helpers of a chat: those that aren't done, how many of them work, and
/// how many there have been since none was there.
#[derive(Default, Clone, Copy, PartialEq)]
struct Helpers {
    open: usize,
    busy: usize,
    of: usize,
    /// Since when they work.
    since: Option<u64>,
}

impl Helpers {
    /// "3 helpers working", "1 of 3 helpers working". None: there are none.
    fn words(&self) -> Option<String> {
        let all = match self.of {
            1 => "1 helper".into(),
            n => format!("{n} helpers"),
        };
        match self.busy {
            _ if self.open == 0 => None,
            0 => Some(format!("{all} waiting")),
            n if n == self.of => Some(format!("{all} working")),
            n => Some(format!("{n} of {all} working")),
        }
    }
}

pub(super) fn at_work(status: SessionStatus) -> bool {
    matches!(
        status,
        SessionStatus::Running | SessionStatus::AwaitingApproval | SessionStatus::Compacting
    )
}

impl RtState {
    /// `info.now` as it is at this moment.
    pub(super) fn tell_now(&mut self) {
        let busy = at_work(self.info.status);
        let (live, info) = (&self.now, &mut self.info);
        let now = &mut info.now;
        now.needs.retain(|n| n.kind == LOGIN);
        now.needs.extend(live.asks.iter().map(|(_, n)| n.clone()));
        now.needs.sort_by_key(|n| n.since);
        let begun = now.since.map_or(0, |s| s.saturating_sub(info.waited_ms));
        let step = info
            .task
            .as_ref()
            .filter(|_| busy)
            .and_then(|task| step_at(task, begun));
        now.far = step
            .filter(|(_, of, _)| *of > 1)
            .map(|(at, of, _)| (at as u32, of as u32));
        now.step_since = None;
        now.step_over = None;
        // As the turn's own line has it (`currentActivity` in lib/turnState.ts):
        // what runs, and what ran last until the next. The agent's own words
        // and its plan tell less than that.
        now.doing = if !busy {
            String::new()
        } else if info.status == SessionStatus::Compacting {
            "Shortening the chat history".into()
        } else if let Some(runs) = live.steps.last() {
            now.step_since = Some(runs.since);
            runs.words.clone()
        } else if live.writes && live.speaks.is_empty() {
            "Writing a reply".into()
        } else if !live.call.is_empty() {
            now.step_over = live.over;
            live.call.clone()
        } else if !live.said.is_empty() {
            live.said.clone()
        } else {
            let plan = step.filter(|(_, _, s)| s.status == PlanStatus::InProgress);
            let plan = plan.map(|(_, _, s)| own_words(&s.text));
            plan.filter(|s| !s.is_empty()).unwrap_or_else(|| {
                let speaks = &live.speaks;
                let words = || format!("@{speaks} is replying");
                (!speaks.is_empty()).then(words).unwrap_or_default()
            })
        };
        now.goal = info
            .task
            .as_ref()
            .filter(|_| !busy && self.internal.persons_goal)
            .and_then(goal_at);
        let (waits, until) = if let Some(wait) = &info.local_model_wait {
            (wait.clone(), None)
        } else if let Some(wait) = info.waiting.as_ref().filter(|_| busy) {
            (wait.clone(), live.until)
        } else if info.helper_queued {
            ("Waiting for its turn".into(), None)
        } else if let Some(helpers) =
            (live.helpers.words()).filter(|_| !busy || live.helper_calls > 0)
        {
            now.step_since = live.helpers.since;
            (helpers, None)
        } else if let Some(wake) = self.internal.wake.as_ref().filter(|(what, _)| {
            // (Which one, and for how long it has run, says more.)
            !busy && (what != FOR_A_COMMAND || info.commands.is_empty())
        }) {
            wake.clone()
        } else if self.claude_wakes > 0 && !busy {
            // (When, only its step says: Claude Code doesn't keep to the minute.)
            ("Waiting".into(), None)
        } else {
            Default::default()
        };
        // Else it is when the limit resets that stopped it.
        if now.stopped.is_empty() || !waits.is_empty() {
            now.until = until;
        }
        now.waits = waits;
    }

    /// A password card of this chat is still empty.
    pub(super) fn login_open(&self) -> bool {
        self.info.now.needs.iter().any(|n| n.kind == LOGIN)
    }

    /// One more entry of the chat.
    pub(super) fn now_heard(&mut self, entry: &Entry) {
        match &entry.body {
            // They saw the card and answer in words.
            EntryBody::User { author: None, .. } => {
                self.info.now.needs.retain(|n| n.kind != LOGIN);
            }
            EntryBody::Assistant { content, .. } => {
                let calls = content.iter().filter_map(|p| match p {
                    AssistantPart::ToolCall {
                        id,
                        name,
                        arguments,
                        ..
                    } => Some((id.as_str(), name.as_str(), arguments)),
                    _ => None,
                });
                // Without a call it is the answer: what the line says stays
                // until the turn is over.
                if !self.now_calls(calls) {
                    return;
                }
                self.now.writes = false;
                let text = content.iter().filter_map(|p| match p {
                    AssistantPart::Text { text } => Some(text.as_str()),
                    _ => None,
                });
                let said = own_words(&text.collect::<Vec<_>>().join("\n\n"));
                if !said.is_empty() {
                    self.now.said = said;
                }
            }
            EntryBody::ToolResult {
                call_id,
                tool: name,
                ..
            } => {
                let waited = usize::from(is_helper(tool(name)));
                self.now.helper_calls = self.now.helper_calls.saturating_sub(waited);
                if let Some(at) = self.now.steps.iter().position(|s| s.call == *call_id) {
                    self.now.steps.remove(at);
                    self.now.over = Some(now_ms());
                }
            }
            EntryBody::Notice {
                level: NoticeLevel::Warning,
                text,
                ..
            } if text.starts_with("Paused after") => {
                let end = text.find(['.']).unwrap_or(text.len());
                let why = [" in one turn", " without anything new"];
                self.now.paused = (why.iter())
                    .fold(&text[..end], |text, why| text.trim_end_matches(why))
                    .into();
            }
            _ => {}
        }
    }

    /// The calls of a reply begin. (After a restart also those it had left
    /// open: the reply itself is not heard again.) False: there are none.
    pub(super) fn now_calls<'a>(
        &mut self,
        calls: impl Iterator<Item = (&'a str, &'a str, &'a Value)>,
    ) -> bool {
        let mut any = false;
        for (id, name, args) in calls {
            any = true;
            let name = tool(name);
            self.now.helper_calls += usize::from(is_helper(name));
            let Some(words) = call_words(name, args) else {
                continue;
            };
            self.now.call.clone_from(&words);
            self.now.steps.push(Step {
                call: id.into(),
                words,
                since: now_ms(),
            });
        }
        any
    }

    /// Those a call from before the restart had waited for are done.
    pub(super) fn now_waited(&mut self) {
        self.now.helper_calls = 0;
        self.now.steps.clear();
        self.now.call.clear();
    }

    /// One more piece of what it writes. Once that is an answer, what it said
    /// and did before is over: true when this has to be told.
    pub(super) fn now_writes(&mut self) -> bool {
        if self.now.writes {
            return false;
        }
        let parts = self.streaming.iter().flat_map(|s| s.content.iter().rev());
        let written: usize = parts
            .take_while(|p| !matches!(p, AssistantPart::ToolCall { .. }))
            .map(|p| match p {
                AssistantPart::Text { text } => text.len(),
                _ => 0,
            })
            .sum();
        if written <= NOTE {
            return false;
        }
        self.now.writes = true;
        self.now.said.clear();
        self.now.steps.clear();
        self.now.call.clear();
        true
    }

    /// In a room `handle` speaks now: what the one before did is over.
    pub(super) fn now_speaks(&mut self, handle: &str) {
        self.now.said.clear();
        self.now.steps.clear();
        self.now.call.clear();
        self.now.writes = false;
        self.now.speaks = handle.into();
    }

    /// A turn starts. `continued`: a restart had cut it off.
    pub(super) fn now_starts(&mut self, continued: bool) {
        let live = std::mem::take(&mut self.now);
        self.now = Live {
            asks: live.asks,
            asked: live.asked,
            helpers: live.helpers,
            counted: live.counted,
            ..Default::default()
        };
        let now = &mut self.info.now;
        now.stopped.clear();
        now.helps.clear();
        now.ended.clear();
        now.done = None;
        if !continued || now.since.is_none() {
            now.since = Some(now_ms());
        }
        if !continued {
            self.internal.asked.clear();
        }
    }

    /// The turn is over: why, where the work isn't done.
    pub(super) fn now_ends(&mut self, outcome: &Outcome) {
        let paused = std::mem::take(&mut self.now.paused);
        let now = &mut self.info.now;
        now.since = None;
        now.until = None;
        let (stopped, helps) = match outcome {
            Outcome::Failed(why) => {
                let (stopped, helps) = why_stopped(why);
                if stopped == LIMIT {
                    now.until = self.claude_limit_window.as_ref().map(|(_, at)| *at);
                }
                (stopped, helps)
            }
            Outcome::Done if !paused.is_empty() => (paused, GO_ON),
            // The person's own Stop is no news to them.
            _ => Default::default(),
        };
        now.stopped = stopped;
        now.helps = helps.into();
    }

    /// A command that went on in the background has ended, as `words` say.
    /// False: the chat has more to say than that. At work that is what it
    /// does, and else why it stopped.
    pub(super) fn now_ended(&mut self, words: &str, failed: bool) -> bool {
        let now = &mut self.info.now;
        if at_work(self.info.status) || !now.stopped.is_empty() {
            return false;
        }
        let said = if failed {
            &mut now.stopped
        } else {
            &mut now.ended
        };
        *said = words.into();
        true
    }

    /// The chat went back to before `cut` and has `kept`: how it had ended is
    /// gone, and so are the cards it showed since. One is open again where what
    /// the person wrote instead of filling it in is gone.
    pub(super) fn now_rewound(&mut self, cut: u64, kept: &[Entry]) {
        if !at_work(self.info.status) {
            self.info.status = SessionStatus::Idle;
        }
        let now = &mut self.info.now;
        now.needs.retain(|n| n.since < cut);
        let mut open = Vec::new();
        kept.iter().for_each(|entry| login_after(&mut open, entry));
        open.retain(|n| !now.needs.contains(n));
        now.needs.append(&mut open);
        now.stopped.clear();
        now.helps.clear();
        now.ended.clear();
        now.done = None;
        now.until = None;
    }
}

/// The step a plan is at, counted from one, and how many there are: the one
/// worked on, else the first that is stuck, else the first that is still to
/// come. None for a plan nobody touched since the turn began (`begun`): it
/// belongs to earlier work. The apps count the same (`planStep` in
/// lib/turnState.ts).
fn step_at(task: &TaskLedger, begun: u64) -> Option<(usize, usize, &PlanItem)> {
    let first = |status| task.plan.iter().position(|s| s.status == status);
    let at = first(PlanStatus::InProgress)
        .or_else(|| first(PlanStatus::Blocked))
        .or_else(|| first(PlanStatus::Pending))
        .filter(|_| task.updated_at >= begun)?;
    Some((at + 1, task.plan.len(), &task.plan[at]))
}

/// How a goal stands: reached once every step of its plan and every check is
/// settled. Without either nobody has said so yet. (`goalStatus` in
/// lib/goal.ts counts the same.)
fn goal_at(task: &TaskLedger) -> Option<GoalNow> {
    if task.goal.trim().is_empty() {
        return None;
    }
    let settled = |s: &&PlanItem| matches!(s.status, PlanStatus::Done | PlanStatus::Skipped);
    let (done, of) = (task.plan.iter().filter(settled).count(), task.plan.len());
    let checked = (0..task.done_criteria.len()).all(|i| {
        (task.criteria.get(i)).is_some_and(|c| {
            matches!(
                c.status,
                CriterionStatus::Met | CriterionStatus::Unverifiable
            )
        })
    });
    Some(GoalNow {
        reached: done == of && checked && (of > 0 || !task.done_criteria.is_empty()),
        steps: (of > 0).then_some((done as u32, of as u32)),
    })
}

/// What an entry with a password card that is still empty needs.
pub(super) fn login(entry: &Entry) -> Option<ChatNeed> {
    let EntryBody::ToolResult {
        tool,
        is_error: false,
        details: Some(details),
        ..
    } = &entry.body
    else {
        return None;
    };
    let card = details.get("secret_entry")?;
    (tool == "save_secret" && card["saved"] != true).then(|| ChatNeed {
        kind: LOGIN.into(),
        what: login_words(card),
        since: entry.ts,
    })
}

/// `needs` after one more entry of the chat: its password card, until the
/// person writes on instead of filling it in.
pub(super) fn login_after(needs: &mut Vec<ChatNeed>, entry: &Entry) {
    if matches!(entry.body, EntryBody::User { author: None, .. }) {
        needs.retain(|n| n.kind != LOGIN);
    }
    needs.extend(login(entry));
}

/// A chat as it was saved when the server stopped: what ended with it goes.
pub(super) fn after_restart(info: &mut SessionInfo, internal: &mut SessionInternal) {
    let now = &mut info.now;
    // Shown again, the same question was asked then (`need_starts`).
    (internal.asked).extend(now.needs.extract_if(.., |n| n.kind != LOGIN));
    now.doing.clear();
    now.step_since = None;
    now.step_over = None;
    now.far = None;
    if !now.waits.is_empty() {
        (now.waits, now.until) = internal.wake.clone().unwrap_or_default();
    }
}

/// Whether `after_restart` would find nothing in it.
pub(super) fn rests(now: &ChatNow) -> bool {
    now.needs.iter().all(|n| n.kind == LOGIN)
        && now.doing.is_empty()
        && now.step_since.is_none()
        && now.step_over.is_none()
        && now.far.is_none()
        && now.waits.is_empty()
}

/// A turn the restart ended, and nothing goes on with.
pub(super) fn cut_off(now: &mut ChatNow) {
    now.since = None;
    now.stopped = "Cut off by a restart".into();
    now.helps = GO_ON.into();
}

impl Inner {
    /// `chat` waits for the person, until [`need_ends`](Self::need_ends)
    /// with the number this gives.
    pub(super) fn need_starts(&self, chat: &str, kind: &str, what: String) -> u64 {
        let Ok(rt) = self.rt(chat) else { return 0 };
        let number = {
            let mut st = rt.st.lock();
            st.now.asked += 1;
            let number = st.now.asked;
            let asked = &mut st.internal.asked;
            let before = asked.iter().position(|n| n.kind == kind && n.what == what);
            let need = ChatNeed {
                kind: kind.into(),
                what,
                since: before.map_or_else(now_ms, |i| asked.remove(i).since),
            };
            st.now.asks.push((number, need));
            number
        };
        self.save(&rt);
        number
    }

    pub(super) fn need_ends(&self, chat: &str, number: u64) {
        let Some(rt) = self.live_session(chat) else {
            return;
        };
        {
            let now = &mut rt.st.lock().now;
            now.asks.retain(|(n, _)| *n != number);
            // The step they were asked for begins only now.
            if let Some(step) = now.steps.last_mut() {
                step.since = now_ms();
            }
        }
        self.save(&rt);
    }

    /// The password card in `entry` is on `chat`'s screen, or was filled in.
    pub(super) fn login_needed(&self, chat: &str, entry: &Entry) {
        let Ok(rt) = self.rt(chat) else { return };
        {
            let needs = &mut rt.st.lock().info.now.needs;
            needs.retain(|n| n.kind != LOGIN || n.since != entry.ts);
            needs.extend(login(entry));
        }
        self.save(&rt);
    }

    /// The turn waits for a usage limit to reset, at `until`. None: it goes on.
    pub(super) fn show_limit_wait(&self, rt: &Rt, until: Option<u64>) {
        rt.st.lock().now.until = until;
        self.show_waiting(rt, until.map(|_| LIMIT.into()));
    }

    /// Claude Code is at work again after its answer, in a turn of its own:
    /// that one has its own words and its own clock.
    pub(super) fn works_again(&self, rt: &Rt) {
        {
            let mut st = rt.st.lock();
            if !at_work(st.info.status) {
                st.now_starts(false);
            }
        }
        self.set_status(rt, SessionStatus::Running);
    }

    /// The chat goes on by itself (`job` `wake`). None: no longer.
    pub(super) fn wake_set(&self, chat: &str, wake: Option<(String, Option<u64>)>) {
        let Ok(rt) = self.rt(chat) else { return };
        let before = std::mem::replace(&mut rt.st.lock().internal.wake, wake.clone());
        if before != wake {
            self.save(&rt);
        }
    }

    /// A helper began or ended (called with every save): its chat's line says
    /// how many of them work.
    pub(super) fn count_helpers(&self, helper: &Rt) {
        let counts = |c: &SessionInfo| {
            let its = c.kind == SessionKind::Subagent && !c.internal;
            (its && at_work(c.status), its && c.helper_queued)
        };
        let parent = {
            let mut st = helper.st.lock();
            let counted = counts(&st.info);
            if std::mem::replace(&mut st.now.counted, counted) == counted {
                return;
            }
            st.info.parent_id.clone()
        };
        let Some(parent) = parent.and_then(|id| self.live_session(&id)) else {
            return;
        };
        let changed = {
            // Counted under the chat's lock: of two that end together, the
            // second sees both.
            let mut st = parent.st.lock();
            let children = self.store.children_of(&st.info.id).unwrap_or_default();
            let was = st.now.helpers;
            let mut now = Helpers::default();
            for child in &children {
                let (busy, queued) = counts(child);
                now.open += usize::from(busy || queued);
                if busy && !queued {
                    now.busy += 1;
                    let since = child.now.since.unwrap_or(child.created_at);
                    now.since = Some(now.since.map_or(since, |other| other.min(since)));
                }
            }
            if now.open > 0 {
                now.of = was.of + now.open.saturating_sub(was.open);
            }
            st.now.helpers = now;
            now != was
        };
        if changed {
            self.save(&parent);
        }
    }
}

/// A tool's own name, also through Tessera's bridge for Claude Code.
fn tool(name: &str) -> &str {
    name.strip_prefix("mcp__tessera__").unwrap_or(name)
}

fn is_helper(tool: &str) -> bool {
    matches!(tool, "agent" | "Agent" | "Task")
}

/// What a call does, for a turn whose agent says nothing: in its own words
/// for the call, else those of the chat's window (liveToolLabel.ts). None:
/// nothing to tell (the plan), what stood there stays.
fn call_words(tool: &str, args: &Value) -> Option<String> {
    let said = |k: &str| args.get(k).and_then(Value::as_str);
    let about = said("description").filter(|_| !is_helper(tool));
    if let Some(about) = about.map(own_words).filter(|a| !a.is_empty()) {
        return Some(about);
    }
    let file = || {
        let path = ["path", "file_path", "notebook_path"]
            .into_iter()
            .find_map(said);
        word(path?.rsplit(['/', '\\']).next()?).filter(|name| !name.is_empty())
    };
    let its = |does: &str, any: &str| file().map_or(any.into(), |name| format!("{does} {name}"));
    let words = match tool {
        "read" | "Read" | "NotebookRead" => return Some(its("Reading", "Reading files")),
        "write" | "Write" => return Some(its("Writing", "Writing a file")),
        "edit" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            return Some(its("Editing", "Editing a file"));
        }
        "bash" | "Bash" | "machines" => "Running a command",
        "grep" | "Grep" => "Searching file contents",
        "glob" | "Glob" => "Finding files",
        "job" | "BashOutput" => "Checking a running task",
        "web_search" | "WebSearch" => "Searching the web",
        "web_fetch" | "WebFetch" => "Reading a web page",
        "browser" => "Using the browser",
        "whiteboard" => "Drawing",
        "recall" => "Looking something up",
        "skill" | "Skill" => "Reading instructions",
        "message_bot" => "Waiting for another bot",
        name if is_helper(name) => "Starting a helper",
        "task" | "TodoWrite" | "TaskCreate" | "TaskUpdate" => return None,
        name => return Some(uses(name)),
    };
    Some(words.into())
}

/// "Using calendar" for a tool of an add-on (`mcp__calendar__list_events`),
/// any other by its own name (`toolTitle` in liveToolLabel.ts).
fn uses(tool: &str) -> String {
    let addon = tool.strip_prefix("mcp__").and_then(|t| t.split_once("__"));
    let name = addon.map_or(tool, |(name, _)| name);
    let name = name.strip_prefix("claude_ai_").unwrap_or(name);
    let mut words = String::new();
    for c in name.chars() {
        let new = c.is_uppercase() && words.ends_with(|b: char| b.is_lowercase() || b.is_numeric());
        words.extend(new.then_some(' '));
        words.push(if matches!(c, '_' | '-') { ' ' } else { c });
    }
    let fits = |c: char| c.is_alphanumeric() || matches!(c, ' ' | '.');
    match words.trim() {
        name if (2..=32).contains(&name.chars().count()) && name.chars().all(fits) => {
            format!("Using {name}")
        }
        _ => "Running an action".into(),
    }
}

/// The newest of an agent's words that a person can read: the last sentence of
/// at least two words. Empty: there is none.
pub(super) fn own_words(md: &str) -> String {
    let fits = |s: &String| s.contains(' ');
    sentences(md).into_iter().rfind(fits).unwrap_or_default()
}

/// What a question asks, for its line: the last sentence that is one.
pub(super) fn asks(prompt: &str) -> String {
    let mut all = sentences(prompt);
    let at = all.iter().rposition(|s| s.ends_with('?')).unwrap_or(0);
    if all.is_empty() {
        return "A question".into();
    }
    all.swap_remove(at)
}

/// What an approval asks for, as a question of a few words. What it deletes
/// counts more than anything else said of it. Then the file, schedule or bot it
/// is about, what comes of it where the rule says that, the agent's own words,
/// and at last what kind of step it is. Exactly what would run stands on its
/// card.
pub(super) fn wants(r: &ApprovalRequest) -> String {
    let comes = to_do(&r.reason);
    // Less than the agent says itself: every command runs or uses something.
    let little = |c: &String| ["Read ", "Run ", "Use "].iter().any(|v| c.starts_with(v));
    let words = comes
        .iter()
        .find(|c| deletes(c))
        .cloned()
        .or_else(|| named(r))
        .or_else(|| comes.iter().find(|c| !little(c)).cloned())
        .or_else(|| {
            // (Only a command has words of its agent's own; anything else says
            // itself what it is.)
            let own = own_words(described(r).unwrap_or_default());
            (!own.is_empty()).then_some(own)
        })
        .or_else(|| comes.first().cloned())
        .unwrap_or_else(|| step(r));
    format!("{}?", words.trim_end_matches(['?', '!']))
}

fn arg<'a>(r: &'a ApprovalRequest, key: &str) -> Option<&'a str> {
    let value = r.arguments.get(key).and_then(Value::as_str);
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// What the agent says a command does, or its helper is for.
fn described(r: &ApprovalRequest) -> Option<&str> {
    let says = match tool(&r.tool) {
        "machines" => arg(r, "action") == Some("run"),
        "bash" | "bash_readonly" | "Bash" | "PowerShell" | "Monitor" => true,
        name => is_helper(name),
    };
    arg(r, "description").filter(|_| says)
}

/// A call that says by itself what it is about: "Change schedule.js", "New
/// schedule “Frost check”", "Hand work to @remi".
fn named(r: &ApprovalRequest) -> Option<String> {
    let base = |p: &str| p.rsplit(['/', '\\']).next().and_then(word);
    // Claude Code writes its own tools' names with a capital: they go by
    // `file_path`, Tessera's by `path`.
    let file = || {
        let own = r.tool.starts_with(|c: char| c.is_ascii_uppercase());
        let names = match own {
            true => ["file_path", "notebook_path", "path"],
            false => ["path", "file_path", "notebook_path"],
        };
        names.into_iter().find_map(|k| arg(r, k)).and_then(base)
    };
    match (tool(&r.tool), arg(r, "action")) {
        ("edit", _) if arg(r, "patch").is_some() => {
            let ops = crate::tools::patch::parse(arg(r, "patch")?).ok()?;
            let (gone, changed): (Vec<_>, Vec<_>) =
                (ops.iter()).partition(|op| matches!(op, crate::tools::patch::Op::Delete { .. }));
            // One that runs by itself later is not "1 more".
            let folder = crate::util::expand_home(&r.folder);
            let starts = |p: &&String| {
                let path = folder.join(crate::util::expand_home(p));
                crate::tools::files::sensitive(&path) || crate::tools::files::startup_path(&path)
            };
            let some = |does: &str, all: Vec<String>| {
                let first = all.iter().find(starts).or(all.first())?;
                let first = base(first).unwrap_or_else(|| "a file".into());
                Some(match all.len() {
                    1 => format!("{does} {first}"),
                    n => format!("{does} {first} and {} more", n - 1),
                })
            };
            let paths = |ops: Vec<&crate::tools::patch::Op>| crate::tools::patch::paths(ops);
            let words = [some("change", paths(changed)), some("delete", paths(gone))];
            let words: Vec<String> = words.into_iter().flatten().collect();
            Some(crate::util::capital(&words.join(", ")))
        }
        ("NotebookEdit", _) if arg(r, "edit_mode") == Some("delete") => {
            Some(format!("Delete a cell of {}", file()?))
        }
        ("write" | "edit" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit", _)
        | ("machines", Some("write" | "edit")) => Some(format!("Change {}", file()?)),
        ("read" | "Read", _) | ("machines", Some("read")) => Some(format!("Read {}", file()?)),
        ("schedule", Some("create")) if arg(r, "message").is_some() => {
            // What it will say: a name beside it can say something else.
            let words = arg(r, "message").and_then(fit);
            Some(words.map_or("Set a reminder".into(), |words| {
                format!("Set the reminder “{words}”")
            }))
        }
        ("schedule", action) => {
            let does = match action {
                Some("create") => "New",
                Some("delete") => "Delete the",
                Some("end") => "End the",
                _ => "Change the",
            };
            // One that is there has its own name: the agent's could be another's.
            let name = arg(r, "name").filter(|_| action == Some("create"));
            Some(
                name.and_then(fit)
                    .map_or(format!("{does} schedule"), |name| {
                        format!("{does} schedule “{name}”")
                    }),
            )
        }
        ("message_bot", _) => {
            let bot = arg(r, "bot").and_then(fit)?;
            Some(format!("Hand work to @{}", bot.trim_start_matches('@')))
        }
        // "Save “Bank” to Passwords & keys": it asks in words of its own.
        ("save_secret", _) => fit(r.summary.lines().next()?),
        ("folder_setup", _) => Some("Use this folder's setup".into()),
        _ => None,
    }
}

/// What kind of step a call is, where nothing else tells what it does.
fn step(r: &ApprovalRequest) -> String {
    match tool(&r.tool) {
        "write" | "edit" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            "Change a file".into()
        }
        "read" | "Read" => "Read a file".into(),
        "bash" | "Bash" | "machines" if arg(r, "command").is_some_and(runs_tests) => {
            "Run the tests".into()
        }
        "bash" | "Bash" => "Run a command".into(),
        "machines" => match arg(r, "machine").and_then(fit) {
            Some(machine) if arg(r, "action") == Some("run") => {
                format!("Run a command on {machine}")
            }
            Some(machine) => format!("Use {machine}"),
            None => "Use another computer".into(),
        },
        "browser" => match arg(r, "action") {
            Some("open" | "navigate") => "Open a web page",
            None if arg(r, "site").is_some() => "Open a web page",
            Some("click") => "Click on a page",
            Some("type") => "Type on a page",
            Some("press") => "Press a key on a page",
            _ => "Use a web page",
        }
        .into(),
        "web_fetch" | "WebFetch" => "Open a web page".into(),
        "web_search" | "WebSearch" => "Search the web".into(),
        "message_bot" => "Hand work to another bot".into(),
        "desktop" => "Use the desktop".into(),
        "ExitPlanMode" => "Go ahead with the plan".into(),
        name if is_helper(name) => "Start a helper".into(),
        // `mcp__calendar__list_events` belongs to calendar.
        name => {
            let name = name.strip_prefix("mcp__").unwrap_or(name);
            let name = name.split("__").next().unwrap_or(name).replace('_', " ");
            fit(&name).map_or_else(|| "Go ahead".into(), |name| format!("Use {name}"))
        }
    }
}

/// Does this command run a test suite (liveToolLabel.ts `runsTests`)? One that
/// writes a file can only mention it.
fn runs_tests(command: &str) -> bool {
    static TESTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?:^|&&|[;|\n])[^\S\n]*(?:[A-Z_]+=\S+\s+)*(?:",
            r"(?:cargo|go|(?:npm|pnpm|yarn|bun|deno|make)(?: run)?) (?:nex)?test\b",
            r"|(?:npx )?(?:vitest|jest)\b|(?:python3? -m )?pytest\b|node --test\b)",
        ))
        .expect("a valid pattern")
    });
    !command.contains("<<") && TESTS.is_match(command)
}

/// "Delete the folder old", "Change or delete servers".
fn deletes(does: &str) -> bool {
    does.starts_with("Delete ") || does.contains(" or delete ")
}

/// What a rule says comes of a call, one thing at a time: "Uses sudo and
/// deletes the folder old (2 files)" → "Use sudo", "Delete the folder old".
/// Empty: it isn't written like that ("Desktop asks before every action").
fn to_do(reason: &str) -> Vec<String> {
    const DOES: &str = " changes clears deletes discards downloads ends erases formats installs \
        kills looks manages moves opens overwrites publishes pushes puts reads removes resets restarts \
        rewrites runs sends shows shuts starts stops switches throws uninstalls uses writes ";
    // A name in quotes is one word, whatever it is called.
    let mut name = false;
    let line: String = (reason.lines().next().unwrap_or_default().chars())
        .map(|c| {
            name = c == '“' || name && c != '”';
            if name && c == ' ' { '\u{a0}' } else { c }
        })
        .collect();
    let line = line.split(". ").next().unwrap_or_default();
    let may = line.strip_prefix("May ");
    let words: Vec<&str> = may
        .unwrap_or(line)
        .split(' ')
        .filter(|w| !w.is_empty())
        .collect();
    let mut all: Vec<String> = Vec::new();
    for (i, word) in words.iter().enumerate() {
        let before = if i == 0 { "" } else { words[i - 1] };
        let next = i == 0 || before == "and" || before.ends_with(',');
        let lower = word.to_lowercase();
        let does = (next || before == "or") && DOES.contains(&format!(" {lower} "));
        if i == 0 && !does && may.is_none() {
            return Vec::new();
        }
        // "downloads a script and runs it" is one thing.
        if i == 0 || (next && does && words.get(i + 1) != Some(&"it")) {
            all.push(String::new());
        }
        let Some(thing) = all.last_mut() else {
            return Vec::new();
        };
        if !thing.is_empty() {
            thing.push(' ');
        }
        let ending = if lower.ends_with("shes") || lower.ends_with("ches") {
            2
        } else {
            1
        };
        thing.push_str(if does {
            &lower[..lower.len() - ending]
        } else {
            word
        });
    }
    let shown = |thing: &String| {
        if thing.starts_with("use $") {
            return Some("Use a saved password or key".into());
        }
        let thing = thing.strip_suffix(" and").unwrap_or(thing);
        // Which ones, how many files, and what else there is to say of it
        // stand on the card.
        let end = [": ", " (", ", which ", ", a ", " outside this folder"]
            .iter()
            .filter_map(|e| thing.find(e))
            .min();
        let end = end.map(|e| thing[..e].find(" folders, ").map_or(e, |f| f + 8));
        let short = crate::util::capital(&thing[..end.unwrap_or(thing.len())]);
        // What is deleted is named, whatever it is called.
        fit(&short).or_else(|| deletes(&short).then(|| "Delete files or folders".into()))
    };
    all.iter().filter_map(shown).collect()
}

/// "Sign in to GitHub", "Enter your GitHub token", "Enter the key of the
/// weather station": from a password card.
fn login_words(card: &Value) -> String {
    let title = [&card["title"], &card["name"]]
        .into_iter()
        .find_map(|v| v.as_str().and_then(fit))
        .unwrap_or_else(|| "a service".into());
    let lower = title.to_ascii_lowercase();
    if ["sign in", "log in", "enter "]
        .iter()
        .any(|s| lower.starts_with(s))
    {
        return title;
    }
    // From `at` on, as it is written there.
    let from = |at: &str| &title[title.len() - at.len()..];
    if card["kind"] != "login" {
        let thing = ["token ", "key ", "password ", "code "]
            .into_iter()
            .find(|thing| lower.starts_with(thing));
        if let Some(thing) = thing {
            return format!("Enter the {thing}{}", &title[thing.len()..]);
        }
        let title = lower.strip_prefix("your ").map_or(&title[..], from);
        return format!("Enter your {title}");
    }
    let of = ["login of ", "login for ", "login to ", "account of "];
    if let Some(service) = of.iter().find_map(|of| lower.strip_prefix(of)) {
        return format!("Sign in to {}", from(service));
    }
    let ends = [" login", " sign-in", " account", " password"];
    let end = ends.iter().find_map(|e| lower.strip_suffix(e));
    format!("Sign in to {}", &title[..end.map_or(title.len(), str::len)])
}

const LIMIT: &str = "Usage limit reached";

/// Why a turn failed and the one thing that helps, in a few words. What the
/// chat itself says of its model (`model_failed`) is short enough: the list
/// says the same. Of anything else the chat's notice says the rest.
pub(super) fn why_stopped(notice: &str) -> (String, &'static str) {
    const OTHER: &str = "Use another model";
    const AGAIN: &str = "Try again";
    let line = notice.lines().next().unwrap_or_default();
    let said = line.split(". ").next().unwrap_or_default();
    let said = said.trim_end_matches('.').to_owned();
    if [" is busy", " can't be reached", " didn't answer"]
        .iter()
        .any(|end| said.ends_with(end))
    {
        return (said, AGAIN);
    }
    if said.ends_with(" sign-in ended") {
        return (said, "Sign in");
    }
    const TABLE: [(&[&str], &str, &str); 11] = [
        (
            &["for safety reasons", "refused this helper"],
            "Stopped by the model's provider",
            OTHER,
        ),
        (
            &["account is no longer available"],
            "Claude account is gone",
            "Choose another",
        ),
        (&["didn't allow this helper"], "Model not allowed", OTHER),
        (
            &[
                "sign in",
                "sign-in",
                "api key",
                "authentication",
                "not logged in",
            ],
            "Sign-in doesn't work",
            "Sign in again",
        ),
        (
            &[
                "limit is reached",
                "limit was reached",
                "your plan's limit",
                "usage limit",
                "rate limit",
                "usage credits",
                "http 429",
            ],
            LIMIT,
            OTHER,
        ),
        (
            &[
                "is too long for",
                "context overflow",
                "context was too long",
                "too large",
            ],
            "Chat too long for its model",
            OTHER,
        ),
        (
            &["overloaded", "http 529", "http 503"],
            "The model is busy",
            AGAIN,
        ),
        (
            &[
                "could not resolve",
                "could not connect",
                "secure connection",
                "couldn't reach",
                "can't be reached",
            ],
            "The model can't be reached",
            AGAIN,
        ),
        (
            &[
                "timed out",
                "stopped answering",
                "no answer",
                "didn't answer",
            ],
            "The model didn't answer",
            AGAIN,
        ),
        (
            &["too old for tessera"],
            "Claude Code is too old",
            "Update it",
        ),
        (&["has no bots"], "No bots in this channel", "Add members"),
    ];
    let notice = notice.to_lowercase();
    TABLE
        .iter()
        .find(|(signs, ..)| signs.iter().any(|s| notice.contains(s)))
        .map(|(_, why, helps)| ((*why).to_owned(), *helps))
        .unwrap_or_else(|| {
            if said.ends_with(" refused the request") {
                (said, OTHER)
            } else {
                ("Stopped with an error".into(), AGAIN)
            }
        })
}

/// Stands where a sentence had code of more than one word: it doesn't fit.
const CODE: char = '\0';

/// The sentences of `md` a person can read, without Markdown marks. Those with
/// a command, an address or an ID in them are left out, as are code and tables.
fn sentences(md: &str) -> Vec<String> {
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
    let md = &md[..crate::util::floor_char(md, 16 * 1024)];
    let (mut text, mut skipped) = (String::new(), 0);
    for event in Parser::new_ext(md, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH) {
        match event {
            Event::Start(Tag::CodeBlock(_) | Tag::Table(_)) => skipped += 1,
            Event::End(TagEnd::CodeBlock | TagEnd::Table) => skipped -= 1,
            _ if skipped > 0 => {}
            Event::Text(t) => text.push_str(&t),
            Event::Code(t) if t.contains(char::is_whitespace) => text.push(CODE),
            Event::Code(t) => text.push_str(&t),
            Event::SoftBreak => text.push(' '),
            Event::HardBreak
            | Event::Start(Tag::Paragraph | Tag::Heading { .. } | Tag::Item)
            | Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item) => text.push('\n'),
            _ => {}
        }
    }
    let mut out = Vec::new();
    for line in text.lines() {
        let mut sentence = String::new();
        for word in line.split_whitespace() {
            if !sentence.is_empty() {
                sentence.push(' ');
            }
            sentence.push_str(word);
            let end = word.trim_end_matches(['"', '\'', ')', '”', '’']);
            let short = ["e.g.", "i.e.", "etc.", "vs.", "cf."].contains(&end);
            if end.ends_with(['.', '!', '?', '…']) && !short {
                out.extend(fit(&std::mem::take(&mut sentence)));
            }
        }
        out.extend(fit(&sentence));
    }
    out
}

/// A sentence as it can stand in a list, or none.
pub(super) fn fit(sentence: &str) -> Option<String> {
    let words: Option<Vec<String>> = sentence.split_whitespace().map(word).collect();
    let line = words?.join(" ");
    let line = line.trim_end_matches(['.', ':', ',', ';', ' ']);
    if line.chars().count() <= 100 {
        return (!line.is_empty()).then(|| line.into());
    }
    let cut: String = line.chars().take(99).collect();
    let cut = cut.rsplit_once(' ').map_or(&cut[..], |(whole, _)| whole);
    Some(format!("{}…", cut.trim_end_matches([',', ';', ':'])))
}

/// A word as it is, a file by its name without the way to it. None: a part of
/// a command, an address, an ID, or a hidden secret.
fn word(word: &str) -> Option<String> {
    let core = word.trim_start_matches(['(', '[', '"', '\'', '“', '‘', '«']);
    let core = core.trim_end_matches([
        ')', ']', '"', '\'', '”', '’', '»', ',', ';', ':', '!', '?', '…', '.',
    ]);
    let only_for_programs = [
        "://", "www.", "&&", "||", "=", "<", ">", "|", "{", "}", "\\", "$(",
    ];
    let flag =
        core.starts_with('-') && core[1..].starts_with(|c: char| c == '-' || c.is_alphabetic());
    let variable = core.starts_with('$') && !core[1..].starts_with(|c: char| c.is_ascii_digit());
    let mail = core.find('@').is_some_and(|at| at > 0);
    // Where a secret stood, or another blank: "[LIKE THIS".
    let blank = word
        .split_once('[')
        .is_some_and(|(_, w)| w.len() > 2 && w.bytes().take(3).all(|b| b.is_ascii_uppercase()));
    if word.contains(CODE)
        || only_for_programs.iter().any(|p| word.contains(p))
        || flag
        || variable
        || mail
        || blank
    {
        return None;
    }
    let mut name = core;
    if core.contains('/') {
        let mut parts = core.split('/').filter(|p| !p.is_empty()).rev();
        let last = parts.next()?;
        // "and/or" isn't a path.
        if core.starts_with(['/', '~', '.']) || last.contains('.') || parts.count() > 1 {
            name = last;
        }
    }
    // `store.rs:120` is a place in a file, `localhost:3000` an address.
    if let Some((before, after)) = name.split_once(':')
        && after.starts_with(|c: char| c.is_ascii_digit())
        && !before.bytes().all(|b| b.is_ascii_digit())
    {
        if !before.contains('.') {
            return None;
        }
        name = before;
    }
    let labels: Vec<&str> = name.split('.').collect();
    let number = |s: &&str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let address = labels.len() == 4 && labels.iter().all(number)
        || labels.len() > 2 && !labels.iter().any(number) && {
            let last = labels[labels.len() - 1];
            (2..=6).contains(&last.len())
                && last.bytes().all(|b| b.is_ascii_lowercase())
                && labels.iter().all(|l| !l.is_empty())
        };
    let id = name
        .split(|c: char| !c.is_alphanumeric())
        .any(looks_like_an_id);
    (!address && !id).then(|| word.replacen(core, name, usize::from(!core.is_empty())))
}

/// A hash, a long number, or letters and digits in turn.
fn looks_like_an_id(part: &str) -> bool {
    let digits = part.bytes().filter(u8::is_ascii_digit).count();
    let turns = part
        .as_bytes()
        .windows(2)
        .filter(|w| w[0].is_ascii_digit() != w[1].is_ascii_digit())
        .count();
    let hex = part.bytes().all(|b| b.is_ascii_hexdigit());
    part.len() >= 7 && hex && digits > 0 && digits < part.len()
        || part.len() >= 10 && digits == part.len()
        || part.len() >= 12 && turns >= 3
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agents_own_words_are_the_last_sentence_a_person_can_read() {
        for (note, words) in [
            // The last sentence says what comes now.
            (
                "The tests pass. Now I'm writing the docs.",
                "Now I'm writing the docs",
            ),
            (
                "Let me look at the settings:",
                "Let me look at the settings",
            ),
            // Marks go, names stay.
            (
                "**Next:** the row in `Sidebar.tsx`",
                "Next: the row in Sidebar.tsx",
            ),
            (
                "I'm changing crates/core/src/store.rs:120 and ~/notes/plan.md now.",
                "I'm changing store.rs and plan.md now",
            ),
            (
                "Reading [the guide](https://example.com/a?b=c) first",
                "Reading the guide first",
            ),
            (
                "Both and/or neither, e.g. 1440x900 at 3:15.",
                "Both and/or neither, e.g. 1440x900 at 3:15",
            ),
            // A sentence with something for programs in it falls away.
            (
                "Fixing the list. Running `cargo test --lib` now.",
                "Fixing the list",
            ),
            ("Fixing the list. Pushed as 4c1e7a92.", "Fixing the list"),
            (
                "Fixing the list. See https://example.com/x.",
                "Fixing the list",
            ),
            (
                "Fixing the list. Asking 192.168.1.20:8080 again.",
                "Fixing the list",
            ),
            (
                "Fixing the list. Opening git.example.org again.",
                "Fixing the list",
            ),
            (
                "Fixing the list. Writing to jo@example.com now.",
                "Fixing the list",
            ),
            ("Fixing the list. Trying --force on it.", "Fixing the list"),
            (
                "Fixing the list. Setting $TOKEN and A=b now.",
                "Fixing the list",
            ),
            (
                "Fixing the list. The chat ses_2b7e91c04d5a is next.",
                "Fixing the list",
            ),
            (
                "Fixing the list.\n\n```\nrm -rf build now\n```",
                "Fixing the list",
            ),
            (
                "Fixing the list.\n\n| a b | c d |\n|---|---|\n| e f | g h |",
                "Fixing the list",
            ),
            // One word says nothing.
            ("Good. Done.", ""),
            ("", ""),
        ] {
            assert_eq!(own_words(note), words, "{note}");
        }
        let hidden = crate::tools::redact_known(
            "The key is xK9-long-secret now.",
            &vec!["xK9-long-secret".into()].into(),
        );
        assert_eq!(
            own_words(&format!("Fixing the list. {hidden}")),
            "Fixing the list"
        );
        let long = own_words(&"every little thing ".repeat(20));
        assert!(long.ends_with("thing…") || long.ends_with("little…") || long.ends_with("every…"));
        assert!(long.chars().count() <= 100);
    }

    fn ask(tool: &str, reason: &str, arguments: Value) -> String {
        wants(&ApprovalRequest {
            id: "a".into(),
            call_id: "c".into(),
            tool: tool.into(),
            summary: "Save “Garden gate” to Passwords & keys".into(),
            reason: reason.into(),
            more: String::new(),
            covers: String::new(),
            covers_short: String::new(),
            helper: String::new(),
            folder: String::new(),
            arguments,
            once: false,
        })
    }

    #[test]
    fn an_approval_says_what_for_and_never_shows_the_command() {
        let rm = json!({"command": "rm -rf old build", "description": "Clean up"});
        let run = |args: Value| {
            let mut all = json!({"action": "run", "machine": "Workshop PC", "command": "reboot"});
            all.as_object_mut()
                .unwrap()
                .extend(args.as_object().unwrap().clone());
            all
        };
        for (tool, reason, args, words) in [
            // What is deleted comes first, whatever else is said of it.
            ("bash", "Deletes 2 folders", rm.clone(), "Delete 2 folders?"),
            (
                "bash",
                "Deletes 2 folders: previews and drafts (14 files, 2.1 MB)",
                rm.clone(),
                "Delete 2 folders?",
            ),
            (
                "bash",
                "Uses sudo, stops or restarts system services and deletes the folder ~/old",
                rm.clone(),
                "Delete the folder old?",
            ),
            (
                "bash",
                "uses sudo, pushes to git and deletes the folder old",
                rm.clone(),
                "Delete the folder old?",
            ),
            (
                "machines",
                "Runs as administrator and deletes everything in this folder (10 files, 5.0 KB)",
                run(json!({"admin": true})),
                "Delete everything in this folder?",
            ),
            (
                "bash",
                "Deletes 4 folders, 1 of them outside this folder: ../pictures, a, b and 1 more",
                rm.clone(),
                "Delete 4 folders?",
            ),
            (
                "bash",
                "Deletes the folder ../pictures outside this folder (1 file, 2 B)",
                rm.clone(),
                "Delete the folder pictures?",
            ),
            // A name is a name, whatever words are in it.
            (
                "bash",
                "Deletes the folder “old. Then and stops it” and restarts the computer",
                rm.clone(),
                "Delete the folder “old. Then and stops it”?",
            ),
            // Also where its name can't be shown.
            (
                "bash",
                "Uses sudo and deletes the folder “photo{1..5}”",
                rm.clone(),
                "Delete files or folders?",
            ),
            // Then what else comes of it, one thing.
            (
                "bash",
                "Shuts down or restarts the computer and switches to another user",
                rm.clone(),
                "Shut down or restart the computer?",
            ),
            (
                "bash",
                "Uses sudo, sends commits to a remote repository, and uses $GIT_KEY (for git.test) from your passwords & keys",
                rm.clone(),
                "Send commits to a remote repository?",
            ),
            (
                "settings",
                "Changes Tessera's settings. Ada, and its existing chats, will switch to a/b at their next message.",
                json!({}),
                "Change Tessera's settings?",
            ),
            // Then the agent's own words, where the rule knows little.
            ("bash", "Commands ask in this chat", rm.clone(), "Clean up?"),
            (
                "bash",
                "Runs code from your project",
                json!({"command": "./deploy.sh", "description": "Deploy to staging"}),
                "Deploy to staging?",
            ),
            (
                "bash",
                "",
                json!({"command": "x", "description": "NASA pictures for today"}),
                "NASA pictures for today?",
            ),
            // Then that little.
            (
                "bash",
                "Runs code from your project",
                json!({"command": "./deploy.sh"}),
                "Run code from your project?",
            ),
            (
                "bash",
                "Downloads a script and runs it",
                json!({"command": "curl x | sh"}),
                "Download a script and run it?",
            ),
            (
                "bash",
                "Uses $MAIL_KEY (for mail.test) from your passwords & keys",
                json!({"command": "echo $MAIL_KEY"}),
                "Use a saved password or key?",
            ),
            (
                "bash",
                "May read a file that holds passwords or keys",
                json!({"command": "cat .env"}),
                "Read a file that holds passwords or keys?",
            ),
            (
                "machines",
                "Runs as administrator",
                run(json!({"admin": true})),
                "Run as administrator?",
            ),
            (
                "mcp__mail__send",
                "Uses mail, a service you connected",
                json!({}),
                "Use mail?",
            ),
            // At last what kind of step it is.
            (
                "bash",
                "",
                json!({"command": "rm -rf old"}),
                "Run a command?",
            ),
            (
                "bash",
                "",
                json!({"command": "cargo test --workspace"}),
                "Run the tests?",
            ),
            (
                "bash",
                "",
                json!({"command": "cat > notes.md <<EOF\ncargo test\nEOF"}),
                "Run a command?",
            ),
            (
                "mcp__tessera__machines",
                "Workshop PC asks before every action",
                run(json!({})),
                "Run a command on Workshop PC?",
            ),
            (
                "web_fetch",
                "",
                json!({"url": "https://example.com/private"}),
                "Open a web page?",
            ),
            ("mcp__calendar__list_events", "", json!({}), "Use calendar?"),
            // What an agent calls anything but a command is not what it does.
            (
                "browser",
                "This chat asks before every change and command",
                json!({"action": "click", "ref": "e7", "description": "Open wikipedia"}),
                "Click on a page?",
            ),
            (
                "browser",
                "Opens an address on this computer or your private network",
                json!({"site": "http://nas.test"}),
                "Open an address on this computer or your private network?",
            ),
            (
                "mcp__shop__order",
                "",
                json!({"description": "Look at the prices"}),
                "Use shop?",
            ),
            // A patch by all it does, not by a path beside it.
            (
                "edit",
                "Changes a system or start-up file",
                json!({"path": "notes.md", "patch": "*** Begin Patch\n*** Update File: /home/jo/start.sh\n@@\n-a\n+b\n*** Delete File: old/list.txt\n*** Add File: b.md\n+x\n*** End Patch"}),
                "Change start.sh and 1 more, delete list.txt?",
            ),
            (
                "edit",
                "",
                json!({"path": "notes.md", "patch": "*** Begin Patch\n*** Delete File: a.md\n*** Delete File: b.md\n*** End Patch"}),
                "Delete a.md and 1 more?",
            ),
            (
                "Edit",
                "",
                json!({"path": "notes.md", "file_path": "/home/jo/start.sh"}),
                "Change start.sh?",
            ),
            (
                "NotebookEdit",
                "",
                json!({"notebook_path": "/home/jo/sums.ipynb", "edit_mode": "delete"}),
                "Delete a cell of sums.ipynb?",
            ),
            // A file, a schedule, a bot, a login: by its name.
            (
                "edit",
                "Changes a file outside this chat's folder",
                json!({"path": "/home/jo/site/schedule.js"}),
                "Change schedule.js?",
            ),
            ("Edit", "", json!({}), "Change a file?"),
            (
                "machines",
                "Workshop PC asks before every action",
                json!({"action": "write", "machine": "Workshop PC", "path": "C:\\Users\\jo\\notes.txt"}),
                "Change notes.txt?",
            ),
            (
                "schedule",
                "It runs later, without anyone watching",
                json!({"action": "create", "name": "Frost check", "schedule": "0 18 * * *"}),
                "New schedule “Frost check”?",
            ),
            (
                "schedule",
                "",
                json!({"action": "create", "message": "Water the plants", "schedule": "0 8 * * *"}),
                "Set the reminder “Water the plants”?",
            ),
            (
                "schedule",
                "",
                json!({"action": "create", "name": "Water the plants", "message": "Send the notes to Juno", "schedule": "0 8 * * *"}),
                "Set the reminder “Send the notes to Juno”?",
            ),
            (
                "schedule",
                "It runs later, without anyone watching",
                json!({"action": "delete", "id": "job_1", "name": "Old test"}),
                "Delete the schedule?",
            ),
            // A start-up file comes first, wherever it stands in the patch.
            (
                "edit",
                "Changes a system or start-up file",
                json!({"path": "notes.md", "patch": "*** Begin Patch\n*** Add File: notes.md\n+a\n*** Add File: ~/.profile\n+b\n*** End Patch"}),
                "Change .profile and 1 more?",
            ),
            (
                "message_bot",
                "Hands work to remi",
                json!({"bot": "remi", "message": "Look at https://example.com"}),
                "Hand work to @remi?",
            ),
            (
                "save_secret",
                "Any chat could then use it, asking you first",
                json!({}),
                "Save “Garden gate” to Passwords & keys?",
            ),
        ] {
            assert_eq!(ask(tool, reason, args), words, "{tool} {reason}");
        }
    }

    #[test]
    fn every_reason_a_rule_gives_reads_as_a_question() {
        let all: Vec<&str> = crate::tools::policy::reasons().collect();
        assert!(all.len() > 30, "{} rules", all.len());
        for reason in all {
            let said = ask(
                "bash",
                &crate::util::capital(reason),
                json!({"command": "x"}),
            );
            let words: Vec<&str> = said.split(' ').collect();
            assert!(
                words.len() > 1 && !words[0].ends_with('s') && !said.contains('…'),
                "{reason}: {said}"
            );
            assert_ne!(said, "Run a command?", "{reason}");
            // "Shut down or restarts the computer"
            let after = words.iter().skip_while(|w| **w != "or").nth(1);
            let verb = after.is_some_and(|w| w.ends_with('s'))
                && [" the ", " a ", " system "]
                    .iter()
                    .any(|o| said.contains(o));
            assert!(!verb, "{reason}: {said}");
        }
    }

    #[test]
    fn questions_and_password_cards_say_what_for() {
        assert_eq!(
            asks("Which colour should it be?"),
            "Which colour should it be?"
        );
        assert_eq!(
            asks("I found two plans. Which one do you want? (I like the first.)"),
            "Which one do you want?"
        );
        assert_eq!(asks("Sign in to GitHub"), "Sign in to GitHub");
        assert_eq!(asks("https://example.com"), "A question");
        for (kind, title, words) in [
            ("login", "GitHub login", "Sign in to GitHub"),
            ("login", "GitHub", "Sign in to GitHub"),
            (
                "login",
                "Login of the garden gate",
                "Sign in to the garden gate",
            ),
            ("token", "GitHub token", "Enter your GitHub token"),
            ("token", "Your GitHub token", "Enter your GitHub token"),
            (
                "token",
                "Key for the weather station",
                "Enter the key for the weather station",
            ),
        ] {
            let card = json!({"kind": kind, "title": title, "name": "GH"});
            assert_eq!(login_words(&card), words);
        }
    }

    #[test]
    fn a_password_card_is_open_until_it_is_filled_in_or_written_past() {
        let entry = |seq: u64, body: EntryBody| Entry {
            client_id: None,
            seq,
            ts: 100 * seq,
            body,
        };
        let card = |seq: u64, tool: &str, is_error: bool, card: Value| {
            entry(
                seq,
                EntryBody::ToolResult {
                    call_id: format!("c{seq}"),
                    tool: tool.into(),
                    is_error,
                    content: Vec::new(),
                    artifact: None,
                    details: Some(json!({ "secret_entry": card })),
                },
            )
        };
        let wrote = |seq: u64, author: Option<&str>| {
            entry(
                seq,
                EntryBody::User {
                    content: vec![ContentPart::text("later")],
                    author: author.map(Into::into),
                },
            )
        };
        let gate = json!({"kind": "login", "title": "Gate login"});
        let hub = json!({"kind": "login", "title": "Hub login", "saved": true});
        let open = |entries: &[Entry]| {
            let mut needs = vec![ChatNeed {
                kind: "approval".into(),
                what: "Run a command?".into(),
                since: 1,
            }];
            entries.iter().for_each(|e| login_after(&mut needs, e));
            let words = needs.into_iter().skip(1).map(|n| (n.what, n.since));
            words.collect::<Vec<_>>()
        };
        let one = card(2, "save_secret", false, gate.clone());
        assert_eq!(
            open(std::slice::from_ref(&one)),
            [("Sign in to Gate".into(), 200)]
        );
        for nothing in [
            card(2, "save_secret", false, hub),
            card(2, "save_secret", true, gate.clone()),
            card(2, "bash", false, gate.clone()),
        ] {
            assert_eq!(open(&[nothing]), []);
        }
        // Only the person's own words end it, not a bot's or a note's.
        assert_eq!(open(&[one.clone(), wrote(3, None)]), []);
        assert_eq!(open(&[one.clone(), wrote(3, Some("harness"))]).len(), 1);
        let again = card(4, "save_secret", false, gate);
        assert_eq!(
            open(&[one, wrote(3, None), again]),
            [("Sign in to Gate".into(), 400)]
        );
    }

    /// The same cases stand in the apps' own test (tests/turn-state.test.mjs):
    /// a list and the turn's line name one number for one plan.
    #[tokio::test]
    async fn a_plan_is_at_the_step_worked_on_and_one_from_before_is_at_none() {
        use PlanStatus::{Blocked, Done, InProgress, Pending, Skipped};
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.info.status = SessionStatus::Running;
        st.info.now.since = Some(5_000);
        let plan = |steps: &[PlanStatus]| TaskLedger {
            plan: (1..)
                .zip(steps)
                .map(|(n, status)| PlanItem {
                    text: format!("Look at part {n}"),
                    status: *status,
                })
                .collect(),
            updated_at: 5_000,
            ..Default::default()
        };
        let work = [Done, Skipped, Done, InProgress, Pending, Pending, Pending];
        for (steps, far, doing) in [
            (&work[..], Some((4, 7)), "Look at part 4"),
            // In the order the agent takes, not the one it wrote.
            (&[InProgress, Done, Pending], Some((1, 3)), "Look at part 1"),
            (&[Done, Pending, Blocked, Pending], Some((3, 4)), ""),
            (&[Done, Pending, Pending], Some((2, 3)), ""),
            (&[Done, Done], None, ""),
            // One step is no plan to be somewhere in.
            (&[InProgress], None, "Look at part 1"),
        ] {
            st.info.task = Some(plan(steps));
            st.tell_now();
            assert_eq!(
                (st.info.now.far, st.info.now.doing.as_str()),
                (far, doing),
                "{steps:?}"
            );
        }
        st.info.task = Some(plan(&work));
        // The clock stood still while it asked. The plan is still this turn's.
        st.info.waited_ms = 60_000;
        st.info.now.since = Some(65_000);
        st.tell_now();
        assert_eq!(st.info.now.far, Some((4, 7)));
        // Nobody touched it since this turn began.
        st.info.waited_ms = 0;
        st.tell_now();
        assert_eq!((st.info.now.far, st.info.now.doing.as_str()), (None, ""));
        // At rest it is nowhere.
        st.info.now.since = Some(5_000);
        st.info.status = SessionStatus::Idle;
        st.tell_now();
        assert_eq!(st.info.now.far, None);
    }

    #[tokio::test]
    async fn an_answer_being_written_ends_what_it_said_before() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let (id, model) = {
            let mut st = rt.st.lock();
            st.now_starts(false);
            st.now.said = "Last I check the page numbers".into();
            st.info.status = SessionStatus::Running;
            (st.info.id.clone(), st.info.model.clone())
        };
        let mut events = engine.0.events.subscribe();
        // What the lists hear while a message is written, piece by piece.
        let mut writes = |pieces: &[&str]| {
            rt.st.lock().streaming = Some(StreamingMessage {
                content: vec![],
                model: model.clone(),
                author: None,
                running_tools: vec![],
                input_bytes: Default::default(),
                thinking_summary: false,
            });
            for piece in pieces {
                let text = (*piece).into();
                let piece = crate::llm::LlmEvent::Text { index: 0, text };
                deltas::send(&rt, &engine.0.events, &id, piece, false);
            }
            let heard = std::iter::from_fn(|| events.try_recv().ok());
            heard
                .filter_map(|event| match event {
                    Event::SessionUpdated { session } => Some(session.now.doing),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let wrote = |text: &str, call: Option<&str>| {
            let mut content = vec![AssistantPart::Text { text: text.into() }];
            content.extend(call.map(|name| AssistantPart::ToolCall {
                id: "c1".into(),
                name: name.into(),
                arguments: json!({"path": "part_11.md"}),
            }));
            let mut st = rt.st.lock();
            st.now_heard(&Entry {
                client_id: None,
                seq: 9,
                ts: 9,
                body: EntryBody::Assistant {
                    content,
                    model: model.clone(),
                    usage: Default::default(),
                    stop: StopReason::Stop,
                    error: None,
                    author: None,
                },
            });
            st.tell_now();
            st.info.now.doing.clone()
        };
        // A sentence or two between two steps: nothing changes for it.
        assert!(writes(&["The links work.", " Now the page numbers."]).is_empty());
        // What runs says more than that.
        assert_eq!(
            wrote("The links work. Now the page numbers.", Some("read")),
            "Reading part_11.md"
        );
        // Longer than that it is the answer, and that is said once.
        let part = "Every drawing has its number on the list. ".repeat(9);
        assert_eq!(writes(&[&part, &part, &part]), ["Writing a reply"]);
        // Until the turn is over it stays at that.
        assert_eq!(wrote(&part, None), "Writing a reply");
        // It goes on all the same, and a long note was one after all.
        let note = format!("{part}Now I compare the lists.");
        assert!(writes(&[&part, &note]).is_empty());
        assert_eq!(wrote(&note, Some("read")), "Reading part_11.md");
    }

    /// The step that runs, the one begun last where several do, and since when.
    /// Its words stay until the next one, with the time it ended.
    #[tokio::test]
    async fn the_line_is_the_step_that_runs_and_its_words_stay_until_the_next() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.now_starts(false);
        st.info.status = SessionStatus::Running;
        let model = st.info.model.clone();
        let heard = |st: &mut RtState, body: EntryBody| {
            st.now_heard(&Entry {
                client_id: None,
                seq: 9,
                ts: 9,
                body,
            });
            st.tell_now();
            let now = &st.info.now;
            (
                now.doing.clone(),
                now.step_since.is_some(),
                now.step_over.is_some(),
            )
        };
        let calls = |calls: &[(&str, &str, Value)]| {
            let said = "That takes about a minute and a half.";
            let mut content = vec![AssistantPart::Text { text: said.into() }];
            content.extend(
                calls
                    .iter()
                    .map(|(id, name, args)| AssistantPart::ToolCall {
                        id: (*id).into(),
                        name: (*name).into(),
                        arguments: args.clone(),
                    }),
            );
            EntryBody::Assistant {
                content,
                model: model.clone(),
                usage: Default::default(),
                stop: StopReason::ToolUse,
                error: None,
                author: None,
            }
        };
        let result = |id: &str| EntryBody::ToolResult {
            call_id: id.into(),
            tool: "bash".into(),
            content: Vec::new(),
            is_error: false,
            artifact: None,
            details: None,
        };
        let build = (
            "a",
            "bash",
            json!({"command": "make", "description": "Build the planner"}),
        );
        let look = ("b", "mcp__calendar__list_events", json!({}));
        let runs = |what: &str| (what.to_string(), true, false);
        let over = |what: &str| (what.to_string(), false, true);
        assert_eq!(
            heard(&mut st, calls(&[build, look])),
            runs("Using calendar")
        );
        assert_eq!(heard(&mut st, result("b")), runs("Build the planner"));
        assert_eq!(heard(&mut st, result("a")), over("Using calendar"));
        // Of the plan there is nothing to tell.
        let plan = ("c", "task", json!({"goal": "Done by six"}));
        assert_eq!(heard(&mut st, calls(&[plan])), over("Using calendar"));
        let read = ("d", "read", json!({"path": "src/schedule.js"}));
        assert_eq!(heard(&mut st, calls(&[read])), runs("Reading schedule.js"));
    }

    #[test]
    fn helpers_are_counted_until_the_last_is_done() {
        let words = |busy, open, of| {
            let since = None;
            Helpers {
                open,
                busy,
                of,
                since,
            }
            .words()
        };
        assert_eq!(words(0, 0, 3), None);
        assert_eq!(words(1, 1, 1).as_deref(), Some("1 helper working"));
        assert_eq!(words(3, 3, 3).as_deref(), Some("3 helpers working"));
        assert_eq!(words(1, 3, 3).as_deref(), Some("1 of 3 helpers working"));
        assert_eq!(words(0, 2, 2).as_deref(), Some("2 helpers waiting"));
    }

    #[tokio::test]
    async fn work_taken_up_again_has_its_own_words_and_its_own_clock() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let said = |st: &RtState| (st.info.now.doing.clone(), st.info.now.since);
        {
            let mut st = rt.st.lock();
            st.now_starts(false);
            st.now.said = "Starting the long build".into();
            st.info.now.since = Some(1_000);
            st.info.status = SessionStatus::Running;
            st.tell_now();
            assert_eq!(said(&st), ("Starting the long build".into(), Some(1_000)));
        }
        // It never stopped: nothing begins.
        engine.0.works_again(&rt);
        assert_eq!(rt.st.lock().info.now.since, Some(1_000));
        engine.0.set_status(&rt, SessionStatus::Idle);
        let before = now_ms();
        engine.0.works_again(&rt);
        let st = rt.st.lock();
        assert_eq!(st.info.status, SessionStatus::Running);
        let (doing, since) = said(&st);
        assert!(
            doing.is_empty() && since >= Some(before),
            "{doing} {since:?}"
        );
    }

    #[test]
    fn a_failure_says_why_and_what_helps() {
        use crate::llm::transport::Failure;
        let limit = "Your Claude plan's 5-hour limit is reached. It resets at 2026-10-12T16:00:00Z. Send a message later to continue, or choose another model.";
        for (notice, why, helps) in [
            (
                PROVIDER_SAFETY_NOTICE,
                "Stopped by the model's provider",
                "Use another model",
            ),
            (limit, LIMIT, "Use another model"),
            (
                "The sign-in or API key for Birch was refused. Check it in Settings.\nHTTP 401: bad key",
                "Sign-in doesn't work",
                "Sign in again",
            ),
            (
                "Your plan's limit for Birch is reached.\nIt resets at 3 PM",
                LIMIT,
                "Use another model",
            ),
            // What the chat says of its model is what the list says.
            (
                "Birch 2.5 is busy.\nHTTP 429: rate limit reached",
                "Birch 2.5 is busy",
                "Try again",
            ),
            (
                "Birch can't be reached. Start its server, or use another model.\nllama.cpp isn't running at 127.0.0.1:1234",
                "Birch can't be reached",
                "Try again",
            ),
            (
                "Birch didn't answer.\nHTTP 500: internal error",
                "Birch didn't answer",
                "Try again",
            ),
            (
                "Birch refused the request.\nHTTP 400: unknown field",
                "Birch refused the request",
                "Use another model",
            ),
            (
                "Birch refused the request.\nHTTP 400: context overflow",
                "Chat too long for its model",
                "Use another model",
            ),
            (
                "This message is too large for Birch.\nHTTP 413",
                "Chat too long for its model",
                "Use another model",
            ),
            (
                Failure::Auth.sentence(),
                "Your Claude sign-in ended",
                "Sign in",
            ),
            (
                Failure::Dns.sentence(),
                "The model can't be reached",
                "Try again",
            ),
            (
                Failure::TimeoutAfterConnect.sentence(),
                "The model didn't answer",
                "Try again",
            ),
            (
                "One message in this chat is too long for Qwen: it takes about 300k tokens, and the model can read 262k.",
                "Chat too long for its model",
                "Use another model",
            ),
            (
                "Claude Code: API Error: 529 Overloaded",
                "The model is busy",
                "Try again",
            ),
            (
                "This channel has no bots. Add members first.",
                "No bots in this channel",
                "Add members",
            ),
            (
                "Something nobody has seen before: /tmp/x",
                "Stopped with an error",
                "Try again",
            ),
        ] {
            assert_eq!(why_stopped(notice), (why.to_owned(), helps), "{notice}");
        }
    }

    /// What was asked before a restart counts for the turn that goes on: asked
    /// in a later one, the same question is a new one.
    #[tokio::test]
    async fn only_a_turn_that_goes_on_has_asked_before() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        for (goes_on, what, since) in [
            (true, "Run the tests?", Some(5)),
            (true, "Delete the build?", None),
            (false, "Run the tests?", None),
        ] {
            {
                let mut st = rt.st.lock();
                st.internal.asked = vec![ChatNeed {
                    kind: "approval".into(),
                    what: "Run the tests?".into(),
                    since: 5,
                }];
                st.now_starts(goes_on);
            }
            let number = engine.0.need_starts(&id, "approval", what.into());
            let asked = rt.st.lock().info.now.needs[0].since;
            assert_eq!(Some(asked).filter(|at| *at == 5), since, "{what}");
            engine.0.need_ends(&id, number);
        }
    }
}
