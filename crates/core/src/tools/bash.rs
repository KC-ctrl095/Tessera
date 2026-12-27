//! Shell execution with live output, timeouts that hand long commands to the
//! background instead of killing them, and a `job` tool to manage them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use super::{Risk, Tool, ToolCtx, ToolKind, ToolOutput, arg_str, opt_bool, opt_str, opt_u64};
use crate::auth::SecretPlace;

const JOB_BUFFER: usize = 2 * 1024 * 1024;

/// Asked for with every command. The apps show these words in a chat's list of steps and on its
/// line of what runs now; an approval always shows the command itself.
pub(crate) const ABOUT_COMMAND: &str = "What it does, for the person watching";

struct BgJob {
    id: String,
    /// A channel shares a session, but not its bots' command output.
    session: String,
    actor: Option<String>,
    /// The call that asked for it: its step in the chat.
    call: String,
    command: String,
    /// What it does, in the agent's words (`ABOUT_COMMAND`).
    about: String,
    asked: Instant,
    /// When it was asked for, and once it runs since when (ms).
    since: AtomicU64,
    /// What runs for it: nothing while it waits for its turn, and nothing ever if it didn't start.
    process: OnceLock<Process>,
    began: CancellationToken,
    /// What it takes to start it, as long as it waits.
    held: Mutex<Option<HeldCommand>>,
    output: Mutex<String>,
    /// The end of it as the person watching sees it (`redaction::Watched`).
    shown: Mutex<String>,
    stdout_seen: AtomicBool,
    end: Mutex<Option<JobEnd>>,
    /// How long it took, once it has ended.
    took: OnceLock<Duration>,
    /// How it ended is kept with its step (`ended_in_background`).
    told: AtomicBool,
    /// The person ended it,
    by_person: AtomicBool,
    /// and only it (`stop_command`): the agent goes on, and has to know.
    alone: AtomicBool,
    /// Calls that wait for its end (`job wait`): they hear of it themselves.
    awaited: AtomicUsize,
    /// Its agent was asked once whether it goes on when this ends (`left_running`).
    left: AtomicBool,
    /// Set only when handed off, not when a foreground Stop keeps a cleanup record.
    background: OnceLock<super::BackgroundJobUpdate>,
    done: tokio::sync::Notify,
    kill: CancellationToken,
    /// Bytes of output already returned by `job output`.
    read_pos: Mutex<usize>,
    /// What killing it did, once cleanup was attempted.
    stopped: Mutex<Option<Stopped>>,
    remote: bool,
    /// What a wind-down saw of it last (`commands_at_work`).
    pulse: Mutex<Pulse>,
}

struct Process {
    started: Instant,
    /// Names only. `None` for restricted runners and machine commands.
    env_names: Option<Vec<String>>,
    /// Diagnostic only. Production signalling requires the unreaped Child.
    pid: u32,
    #[cfg(windows)]
    windows_job: Option<Arc<crate::platform::windows::TreeJob>>,
    #[cfg(target_os = "linux")]
    tree: Option<Arc<Mutex<tree::Tree>>>,
    joined_namespace: bool,
}

/// A command that waits for its turn while no call waits for it: what it takes to start it later, also after a
/// restart.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct HeldCommand {
    pub args: Value,
    pub cwd: PathBuf,
    /// The call that asked for it.
    #[serde(default)]
    pub call: String,
    /// What it was allowed for (`ToolCtx::cleared`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleared: Option<String>,
    /// The Stops there had been when it was asked for.
    #[serde(default)]
    pub stops: crate::store::StopMarks,
}

/// Whether a background command does something or stands by.
#[derive(Default)]
struct Pulse {
    /// Processor time and output then, and since when neither moved.
    last: Option<(Option<f64>, usize, Instant)>,
    quiet_since: Option<Instant>,
}

#[derive(Clone)]
enum JobEnd {
    /// It never ran, and why.
    NotStarted(String),
    Local(i32),
    Machine {
        outcome: MachineEnd,
        text: String,
        ok: bool,
    },
}

#[derive(Clone)]
enum MachineEnd {
    Exit(i32),
    NoExit(String),
    Unknown(String),
}

impl MachineEnd {
    fn status(&self) -> String {
        match self {
            Self::Exit(code) => format!("exited with {code}"),
            Self::NoExit(reason) => {
                let longer = match reason.starts_with("the time limit") {
                    true => format!(". {}", super::machines::OUTLIVE),
                    false => String::new(),
                };
                format!("ended without an exit code: {reason}{longer}")
            }
            Self::Unknown(reason) => {
                format!("result unknown: the machine did not answer. {reason}")
            }
        }
    }
}

impl BgJob {
    fn new(session: &str, actor: Option<String>, command: String, remote: bool) -> Self {
        Self {
            id: format!("job-{}", &crate::util::new_id()[14..]),
            session: session.into(),
            actor,
            call: String::new(),
            command,
            about: String::new(),
            asked: Instant::now(),
            since: AtomicU64::new(crate::util::now_ms()),
            process: OnceLock::new(),
            began: CancellationToken::new(),
            held: Mutex::new(None),
            output: Mutex::new(String::new()),
            shown: Default::default(),
            stdout_seen: Default::default(),
            end: Mutex::new(None),
            took: OnceLock::new(),
            told: Default::default(),
            by_person: Default::default(),
            alone: Default::default(),
            awaited: Default::default(),
            left: Default::default(),
            background: OnceLock::new(),
            done: tokio::sync::Notify::new(),
            kill: CancellationToken::new(),
            read_pos: Mutex::new(0),
            stopped: Mutex::new(None),
            remote,
            pulse: Default::default(),
        }
    }

    /// The step it belongs to: the call `ctx` is of, and what the agent says of it.
    fn of(mut self, ctx: &ToolCtx, args: &Value) -> Self {
        self.call.clone_from(&ctx.call_id);
        self.about = opt_str(args, "description").unwrap_or_default().into();
        self
    }

    fn begins(&self, process: Process) {
        self.since.store(crate::util::now_ms(), Relaxed);
        let _ = self.process.set(process);
        self.held.lock().take();
        self.began.cancel();
    }

    /// It is in line and hasn't had its turn yet.
    fn waits(&self) -> bool {
        self.process.get().is_none() && self.end.lock().is_none()
    }

    /// What it does while it hasn't ended.
    fn now(&self) -> &'static str {
        if self.waits() {
            "waiting for a free processor"
        } else {
            "running"
        }
    }

    /// Since it started, or while it waits since it was asked for. Once it has ended, how long it took.
    fn elapsed(&self) -> Duration {
        let started = self.process.get().map(|process| process.started);
        let so_far = || started.unwrap_or(self.asked).elapsed();
        self.took.get().copied().unwrap_or_else(so_far)
    }

    fn ends(&self, at: &mut Option<JobEnd>, end: JobEnd) {
        let _ = self.took.set(self.elapsed());
        *at = Some(end);
    }

    fn pid(&self) -> u32 {
        self.process.get().map_or(0, |process| process.pid)
    }

    #[cfg(target_os = "linux")]
    fn tree(&self) -> Option<&Arc<Mutex<tree::Tree>>> {
        self.process.get()?.tree.as_ref()
    }

    fn joined_namespace(&self) -> bool {
        (self.process.get()).is_some_and(|process| process.joined_namespace)
    }

    fn not_started(&self) -> Option<String> {
        match &*self.end.lock() {
            Some(JobEnd::NotStarted(why)) => Some(why.clone()),
            _ => None,
        }
    }

    /// Nothing runs for it, and nothing will.
    fn never_starts(&self, why: String) {
        {
            let mut end = self.end.lock();
            if self.kill.is_cancelled() {
                *self.stopped.lock() = Some(Stopped::unstarted());
            }
            self.ends(&mut end, JobEnd::NotStarted(why));
        }
        self.held.lock().take();
        self.notify_background();
        self.done.notify_waiters();
    }

    fn notify_background(&self) {
        if let Some(update) = self.background.get() {
            update(&self.session);
        }
    }

    fn belongs_to(&self, session: &str, actor: Option<&str>) -> bool {
        self.session == session && self.actor.as_deref() == actor
    }

    /// It is one of the chat's in the background, and hasn't ended.
    fn goes_on(&self, session: &str) -> bool {
        self.session == session && self.background.get().is_some() && self.end.lock().is_none()
    }

    fn in_background(&self) -> BackgroundJob {
        BackgroundJob {
            id: self.id.clone(),
            call: self.call.clone(),
            command: self.command.clone(),
            about: self.about.clone(),
            since: self.since.load(Relaxed),
            waits: self.held.lock().clone(),
        }
    }

    /// While this lives a call hears of its end by itself.
    fn hears(self: &Arc<Self>) -> impl Drop + use<> {
        struct Hears(Arc<BgJob>);
        impl Drop for Hears {
            fn drop(&mut self) {
                self.0.awaited.fetch_sub(1, Relaxed);
            }
        }
        self.awaited.fetch_add(1, Relaxed);
        Hears(self.clone())
    }

    /// For its step in the chat. None: it hasn't ended.
    fn how_it_ended(&self) -> Option<CommandEnd> {
        let end = self.end.lock().clone()?;
        let stopped = self.kill.is_cancelled();
        let printed = self.output.lock();
        let (exit, failed, why, text) = match &end {
            JobEnd::NotStarted(why) => (None, !stopped, format!("not started: {why}"), &*printed),
            // (Killed, it has no exit code of its own.)
            JobEnd::Local(_) if stopped => (None, false, String::new(), &*printed),
            JobEnd::Local(code) => {
                let seen = self.stdout_seen.load(Relaxed);
                let failed = *code != 0 && !partial_shell_output(&self.command, *code, seen);
                (Some(*code), failed, String::new(), &*printed)
            }
            JobEnd::Machine { outcome, text, ok } => match outcome {
                MachineEnd::Exit(code) => (Some(*code), !ok && !stopped, String::new(), text),
                MachineEnd::NoExit(why) | MachineEnd::Unknown(why) => {
                    (None, !stopped, why.clone(), text)
                }
            },
        };
        let alone = self.alone.load(Relaxed);
        Some(CommandEnd {
            id: self.id.clone(),
            call: self.call.clone(),
            about: self.about.clone(),
            ms: Some(self.elapsed().as_millis() as u64),
            exit,
            failed,
            stopped,
            by: self.by_person.load(Relaxed).then_some("person"),
            why,
            output: Some(end_of(text.trim_end(), KEPT_OUTPUT)),
            unheard: alone && self.awaited.load(Relaxed) == 0,
        })
    }

    fn unknown(&self) -> bool {
        matches!(
            *self.end.lock(),
            Some(JobEnd::Machine {
                outcome: MachineEnd::Unknown(_),
                ..
            })
        )
    }

    fn local_exit(&self) -> Option<i32> {
        match *self.end.lock() {
            Some(JobEnd::Local(code)) => Some(code),
            _ => None,
        }
    }

    fn machine_state(&self, outcome: Option<&MachineEnd>) -> Option<String> {
        let unconfirmed =
            self.kill.is_cancelled() && matches!(outcome, None | Some(MachineEnd::Unknown(_)));
        match (outcome, unconfirmed) {
            (Some(end), true) => Some(format!("stop requested, not confirmed; {}", end.status())),
            (Some(end), false) => Some(end.status()),
            (None, true) => Some("stop requested, not confirmed".into()),
            (None, false) => None,
        }
    }
}

pub(crate) fn foreground_timeout(args: &Value, ctx: &ToolCtx) -> Duration {
    Duration::from_secs(
        opt_u64(args, "timeout")
            .unwrap_or(ctx.host.bash_timeout())
            .clamp(1, 3600),
    )
}

fn jobs() -> &'static Mutex<HashMap<String, Arc<BgJob>>> {
    static J: OnceLock<Mutex<HashMap<String, Arc<BgJob>>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

const PENDING_SESSION_CAP: usize = 8;
const PENDING_GLOBAL_CAP: usize = 32;

fn pending_command_refusal(all: &HashMap<String, Arc<BgJob>>, session: &str) -> Option<String> {
    let mut total = 0;
    let mut own = 0;
    for job in all.values().filter(|job| cleanup_pending(job)) {
        total += 1;
        own += usize::from(job.session == session);
    }
    let count = if own >= PENDING_SESSION_CAP {
        own
    } else if total >= PENDING_GLOBAL_CAP {
        total
    } else {
        return None;
    };
    Some(format!(
        "{count} earlier commands are still being cleaned up; wait or check `job list`."
    ))
}

pub(crate) fn waiting_for_job(session: &str, wake: &JobWake) -> bool {
    match &wake.condition {
        JobCondition::Exit { job } | JobCondition::Output { job, .. } => {
            own_job(job, session, wake.actor.as_deref()).is_some_and(|j| j.end.lock().is_none())
        }
        JobCondition::File { .. } | JobCondition::After { .. } => true,
    }
}

fn own_job(id: &str, session: &str, actor: Option<&str>) -> Option<Arc<BgJob>> {
    jobs()
        .lock()
        .get(id)
        .filter(|job| job.belongs_to(session, actor))
        .cloned()
}

/// Keep `job` for the `job` tool, letting go of the oldest finished jobs
/// beyond what the machine keeps (24, fewer on a small machine; each holds
/// up to `JOB_BUFFER` of output). They used to stay until the server stopped.
fn keep_job(job: &Arc<BgJob>) {
    keep_job_locked(&mut jobs().lock(), job);
}

fn keep_background_job(job: &Arc<BgJob>, ctx: &ToolCtx) {
    job.background
        .get_or_init(|| ctx.host.background_job_update());
    keep_job(job);
    // Neither this callback nor the one on exit runs under a job lock.
    job.notify_background();
}

/// Every command that runs, also one that is still in its turn: a command
/// that talks to its own server is known there by the chat it belongs to, and
/// the person can stop each alone.
fn live_commands() -> &'static Mutex<HashMap<String, Arc<BgJob>>> {
    static R: OnceLock<Mutex<HashMap<String, Arc<BgJob>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// The chat whose agent runs the command `marker` (its `TESSERA_JOB`).
pub(crate) fn session_of_command(marker: &str) -> Option<String> {
    match marker.strip_prefix(CHAT_MARKER) {
        Some(chat) => Some(chat.to_string()),
        None => live_commands()
            .lock()
            .get(marker)
            .map(|job| job.session.clone()),
    }
}

/// A background command that hasn't ended, as a wind-down sees it.
pub(crate) struct CommandAtWork {
    pub session: String,
    pub secs: u64,
    /// False: it stands by (a dev server, a watcher). It has no end to wait
    /// for, so a restart ends it and its chat is told.
    pub works: bool,
}

/// How long a command that listens on a port may do nothing before it counts
/// as standing by.
const STANDS_BY: Duration = Duration::from_secs(20);
/// The same for any other: a deployment or an upload can be this silent.
const STANDS_BY_SILENT: Duration = Duration::from_secs(120);
/// The same where only its output can be seen (other systems, machines).
const STANDS_BY_UNSEEN: Duration = Duration::from_secs(300);

/// The background commands of all chats. `awaited`: a chat waits for their
/// end, so they are never "standing by". Without `except`, those that ask.
pub(crate) fn commands_at_work(
    awaited: &std::collections::HashSet<String>,
    except: &std::collections::HashSet<String>,
) -> Vec<CommandAtWork> {
    let all: Vec<_> = jobs()
        .lock()
        .values()
        .filter(|j| j.background.get().is_some() && !except.contains(&j.id))
        // (One that waits for its turn doesn't get it before the restart, and waits on after it.)
        .filter(|j| j.end.lock().is_none() && !j.waits())
        .cloned()
        .collect();
    all.iter()
        .map(|j| CommandAtWork {
            session: j.session.clone(),
            secs: j.elapsed().as_secs(),
            works: awaited.contains(&j.id) || j.works(),
        })
        .collect()
}

impl BgJob {
    /// Processor time of everything it started so far, in seconds, where that can be read.
    fn used(&self) -> Option<f64> {
        #[cfg(target_os = "linux")]
        return self.tree()?.try_lock()?.used();
        #[cfg(windows)]
        return self.process.get()?.windows_job.as_ref()?.used();
        #[cfg(not(any(target_os = "linux", windows)))]
        None
    }

    fn works(&self) -> bool {
        let (used, out) = (self.used(), self.output.lock().len());
        self.pulse.lock().works(used, out, || self.listens())
    }

    /// Something it started waits for connections. False too where that can't be seen.
    fn listens(&self) -> bool {
        #[cfg(target_os = "linux")]
        return (self.tree()).is_some_and(|tree| tree.try_lock().is_some_and(|t| t.listens()));
        #[cfg(not(target_os = "linux"))]
        false
    }
}

/// The same for everything a chat's Claude Code runs.
#[derive(Default)]
pub(crate) struct ChatPulse(Pulse);

impl ChatPulse {
    /// `used`: the processor time of its whole process tree so far, in seconds.
    pub(crate) fn works(&mut self, used: Option<f64>, listens: impl FnOnce() -> bool) -> bool {
        let now = tokio::time::Instant::now().into_std();
        self.0.works_at(now, used, 0, listens)
    }
}

impl Pulse {
    fn works(&mut self, cpu: Option<f64>, out: usize, listens: impl FnOnce() -> bool) -> bool {
        self.works_at(Instant::now(), cpu, out, listens)
    }

    fn works_at(
        &mut self,
        now: Instant,
        cpu: Option<f64>,
        out: usize,
        listens: impl FnOnce() -> bool,
    ) -> bool {
        let pulse = self;
        let moved = match &pulse.last {
            None => true,
            Some((was, was_out, at)) => {
                // A server that stands by still ticks: below 3 % of one core
                // is not work.
                let secs = now.duration_since(*at).as_secs_f64();
                *was_out != out
                    || matches!((was, cpu), (Some(a), Some(b)) if (b - a).abs() > secs * 0.03)
            }
        };
        // Looks a moment apart say nothing about processor time.
        if moved
            || pulse
                .last
                .as_ref()
                .is_none_or(|(_, _, at)| now.duration_since(*at) >= Duration::from_secs(1))
        {
            pulse.last = Some((cpu, out, now));
        }
        if moved || pulse.quiet_since.is_none() {
            pulse.quiet_since = Some(now);
        }
        let quiet = (pulse.quiet_since).map_or(Duration::ZERO, |since| now.duration_since(since));
        match cpu {
            None => quiet < STANDS_BY_UNSEEN,
            // (Looked up only when it makes the difference.)
            Some(_) => quiet < STANDS_BY || (quiet < STANDS_BY_SILENT && !listens()),
        }
    }
}

pub(crate) fn running_background_jobs(session: &str) -> u32 {
    jobs()
        .lock()
        .values()
        .filter(|j| j.goes_on(session))
        .count() as u32
}

/// A command of a chat that goes on in the background.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct BackgroundJob {
    pub id: String,
    /// The call that started it: its step in the chat.
    pub call: String,
    pub command: String,
    /// What it does, in the agent's words. Empty: it didn't say.
    pub about: String,
    /// Since when (ms).
    pub since: u64,
    /// What it takes to start it, as long as it waits for its turn.
    pub waits: Option<HeldCommand>,
}

/// The chat's background commands that haven't ended.
pub(crate) fn background_commands(session: &str) -> Vec<BackgroundJob> {
    jobs()
        .lock()
        .values()
        .filter(|j| j.goes_on(session))
        .map(|j| j.in_background())
        .collect()
}

/// The commands an agent leaves running at the end of its turn, each of them
/// once. A server has no end to wait for.
pub(crate) fn left_running(session: &str, actor: Option<&str>) -> Vec<BackgroundJob> {
    let new: Vec<_> = {
        let jobs = jobs().lock();
        let own = jobs.values().filter(|j| j.belongs_to(session, actor));
        let left = own.filter(|j| j.goes_on(session) && !j.left.swap(true, Relaxed));
        left.cloned().collect()
    };
    let has_an_end = new.iter().filter(|j| !j.listens());
    has_an_end.map(|j| j.in_background()).collect()
}

/// What the person sees of what they have printed so far, by call: the end of
/// it, at most `max` bytes each.
pub(crate) fn background_output(session: &str, max: usize) -> Vec<(String, String)> {
    let all: Vec<_> = {
        let jobs = jobs().lock();
        let own = jobs.values().filter(|j| j.goes_on(session));
        own.cloned().collect()
    };
    let printed = |j: Arc<BgJob>| (j.call.clone(), end_of(&j.shown.lock(), max));
    all.into_iter().map(printed).collect()
}

/// The last lines of `text` that fit into `max` bytes.
pub(crate) fn end_of(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.into();
    }
    let rest = &text[crate::util::ceil_char(text, text.len() - max)..];
    let line = rest.find('\n').map_or(0, |at| at + 1);
    rest[line..].into()
}

/// How a command that went on in the background ended, for its step in the chat.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct CommandEnd {
    /// As the agent knows it (`job-…`).
    pub id: String,
    /// The call that started it: its step in the chat.
    pub call: String,
    pub about: String,
    pub ms: Option<u64>,
    pub exit: Option<i32>,
    /// It didn't do what it was to do.
    pub failed: bool,
    /// Somebody ended it, and who if that is known: `person` or `restart`.
    pub stopped: bool,
    pub by: Option<&'static str>,
    /// Why there is no exit code.
    pub why: String,
    /// What it printed, the end of it.
    pub output: Option<String>,
    /// The agent doesn't know yet that the person stopped it.
    pub unheard: bool,
}

/// How much of what a command printed is kept with its step.
pub(crate) const KEPT_OUTPUT: usize = 32 * 1024;

/// How the chat's background commands ended whose steps don't have it yet
/// (`end_is_kept`).
pub(crate) fn ended_in_background(session: &str) -> Vec<CommandEnd> {
    let all: Vec<_> = {
        let jobs = jobs().lock();
        let own = jobs.values().filter(|j| {
            j.session == session && j.background.get().is_some() && !j.told.load(Relaxed)
        });
        own.cloned().collect()
    };
    all.iter().filter_map(|job| job.how_it_ended()).collect()
}

/// Its step has it. False: it had it already.
pub(crate) fn end_is_kept(session: &str, call: &str) -> bool {
    let all = jobs().lock();
    let mut own = all
        .values()
        .filter(|j| j.session == session && j.call == call);
    own.any(|job| !job.told.swap(true, Relaxed))
}

/// The person stops the one command `call` started, in its turn or in the
/// background. False: it has ended already.
pub(crate) fn stop_command(session: &str, call: &str) -> bool {
    let its = |j: &&Arc<BgJob>| j.session == session && j.call == call && j.end.lock().is_none();
    let live = live_commands().lock().values().find(its).cloned();
    // (One that waits for its turn doesn't run yet.)
    let job = live.or_else(|| jobs().lock().values().find(its).cloned());
    let Some(job) = job.filter(|job| !job.kill.is_cancelled()) else {
        return false;
    };
    job.by_person.store(true, Relaxed);
    job.alone.store(true, Relaxed);
    request_stop(&job);
    true
}

fn keep_job_locked(all: &mut HashMap<String, Arc<BgJob>>, job: &Arc<BgJob>) {
    all.insert(job.id.clone(), job.clone());
    trim_jobs(all);
}

/// Pending publication uses this same registry lock. Never act on the result
/// snapshot's earlier completion check when removing an addressable record.
fn remove_published_locked(all: &mut HashMap<String, Arc<BgJob>>, job: &Arc<BgJob>) -> bool {
    if all
        .get(&job.id)
        .is_some_and(|current| Arc::ptr_eq(current, job))
        && publication_complete(job)
        && !cleanup_pending(job)
    {
        all.remove(&job.id);
        true
    } else {
        false
    }
}

fn remove_published(job: &Arc<BgJob>) {
    remove_published_locked(&mut jobs().lock(), job);
}

const UNKNOWN_JOB_CAP: usize = 8;

fn trim_jobs(all: &mut HashMap<String, Arc<BgJob>>) {
    drop_oldest_finished(all, crate::budget::get().kept_jobs);
    drop_oldest_jobs(all, UNKNOWN_JOB_CAP, BgJob::unknown, true);
}

fn drop_oldest_finished(all: &mut HashMap<String, Arc<BgJob>>, keep: usize) {
    drop_oldest_jobs(
        all,
        keep,
        |job| publication_complete(job) && !job.unknown(),
        false,
    );
}

fn drop_oldest_jobs(
    all: &mut HashMap<String, Arc<BgJob>>,
    keep: usize,
    include: impl Fn(&BgJob) -> bool,
    unknown: bool,
) {
    let mut matching: Vec<_> = all
        .values()
        .filter(|j| include(j))
        .map(|j| (j.asked, j.id.clone()))
        .collect();
    if matching.len() > keep {
        matching.sort();
        for (_, id) in &matching[..matching.len() - keep] {
            all.remove(id);
            if unknown {
                tracing::warn!(job_id = %id, "forgot an old machine job whose result is unknown");
            }
        }
    }
}

/// Background commands kept now: running, finished, and the bytes of
/// output they hold.
pub fn job_stats() -> (usize, usize, usize) {
    let all = jobs().lock();
    let finished = all.values().filter(|j| j.end.lock().is_some()).count();
    let bytes = all.values().map(|j| j.output.lock().len()).sum();
    (all.len() - finished, finished, bytes)
}

pub(crate) fn strip_ansi(s: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(
            r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]",
        )
        .unwrap()
    });
    let clean = re.replace_all(s, "");
    if !clean.contains('\r') {
        return clean.into_owned();
    }
    let clean = clean.replace("\r\n", "\n");
    if !clean.contains('\r') {
        return clean;
    }
    // Carriage returns redraw a line (progress bars): keep the final state.
    clean
        .split('\n')
        .map(|line| line.rsplit('\r').find(|seg| !seg.is_empty()).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Only ordinary process and toolchain locations cross into agent work.
/// SSH_AUTH_SOCK is deliberate: git can use the user's agent, including its
/// signing authority. Nodes retain their stricter socket policy.
pub(crate) fn allowed_env(name: &str) -> bool {
    let name = if cfg!(windows) {
        name.to_ascii_uppercase()
    } else {
        name.into()
    };
    matches!(
        name.as_str(),
        "PATH"
            | "HOME"
            | "USER"
            | "LOGNAME"
            | "SHELL"
            | "LANG"
            | "LANGUAGE"
            | "TERM"
            | "TZ"
            | "TMPDIR"
            | "TMP"
            | "TEMP"
            | "SSH_AUTH_SOCK"
            | "DISPLAY"
            | "WAYLAND_DISPLAY"
            | "XDG_RUNTIME_DIR"
            | "CARGO_HOME"
            | "RUSTUP_HOME"
            | "RUSTUP_TOOLCHAIN"
            | "VIRTUAL_ENV"
            | "CONDA_PREFIX"
            | "NVM_DIR"
            | "PYENV_ROOT"
            | "SYSTEMROOT"
            | "WINDIR"
            | "COMSPEC"
            | "PATHEXT"
            | "USERPROFILE"
            | "HOMEDRIVE"
            | "HOMEPATH"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "PROGRAMFILES"
            | "PROGRAMFILES(X86)"
            | "PROGRAMDATA"
            | "CLAUDE_CODE_GIT_BASH_PATH"
    ) || queue::THREADS.contains(&name.as_str())
        || name.starts_with("LC_")
        || (name.starts_with("XDG_") && (name.ends_with("_DIR") || name.ends_with("_DIRS")))
}

pub(crate) fn agent_environment(
    inherited: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    pass_env: &[String],
) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    inherited
        .into_iter()
        .filter(|(k, _)| {
            let name = k.to_string_lossy();
            // Tessera's private paths never become inherited process settings.
            !name.to_ascii_uppercase().starts_with("TESSERA_")
                && (allowed_env(&name)
                    || pass_env.iter().any(|n| {
                        if cfg!(windows) {
                            n.eq_ignore_ascii_case(&name)
                        } else {
                            n == &name
                        }
                    }))
        })
        .collect()
}

pub(crate) fn withhold_env(cmd: &mut tokio::process::Command) {
    pass_environment(cmd, &[]);
}

pub(crate) fn pass_environment(cmd: &mut tokio::process::Command, names: &[String]) {
    // Preserve only explicit settings the harness put on this Command, not
    // arbitrary server variables. Callers inject requested vault values last.
    let explicit: Vec<_> = cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(std::ffi::OsStr::to_os_string)))
        .collect();
    cmd.env_clear()
        .envs(agent_environment(std::env::vars_os(), names));
    for (k, v) in explicit {
        if let Some(v) = v {
            cmd.env(k, v);
        } else {
            cmd.env_remove(k);
        }
    }
}

/// Agent work runs below the server: 10 steps nicer, the lowest best-effort
/// I/O level, and (Linux) first in line when memory runs out, so builds and
/// tests an agent starts (and what they start in turn) can't starve or take
/// down Tessera itself, and every device connected to it, on a small server.
/// Called in the child before exec (plain system calls only); best effort.
#[cfg(unix)]
pub(crate) fn yield_to_server() {
    // SAFETY: async-signal-safe system calls on the calling process only.
    unsafe {
        let _ = libc::nice(10);
        // Raising one's own OOM score needs no privilege; children inherit it.
        // (A test's browser alone can take 4 GB, all that a small server has.)
        #[cfg(target_os = "linux")]
        {
            let fd = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY);
            if fd >= 0 {
                let v = b"500";
                let _ = libc::write(fd, v.as_ptr().cast(), v.len());
                libc::close(fd);
            }
        }
        #[cfg(target_os = "linux")]
        {
            const IOPRIO_WHO_PROCESS: libc::c_long = 1;
            const IOPRIO_CLASS_BE: libc::c_long = 2;
            libc::syscall(
                libc::SYS_ioprio_set,
                IOPRIO_WHO_PROCESS,
                0 as libc::c_long,
                (IOPRIO_CLASS_BE << 13) | 7,
            );
        }
    }
}

/// The shell running `command`, in the sandbox when there is one.
pub(crate) fn shell_command(
    command: &str,
    sandbox: Option<&crate::sandbox::Prepared>,
) -> tokio::process::Command {
    shell_command_impl(command, sandbox, None)
}

/// `cwd`: the working folder held open for this launch, which the sandbox
/// then enters in its own view ([`super::file_object::ProcessDirectory::argv`]).
fn shell_command_impl(
    command: &str,
    sandbox: Option<&crate::sandbox::Prepared>,
    cwd: Option<&super::file_object::ProcessDirectory>,
) -> tokio::process::Command {
    // Windows: Git Bash, PowerShell or cmd (see `platform::shell`); there
    // is no sandbox there to wrap it in.
    #[cfg(windows)]
    {
        let _ = (sandbox, cwd);
        let shell = crate::platform::shell();
        let (line, env) = shell.command_line(command);
        let mut c = tokio::process::Command::new(&shell.program);
        c.raw_arg(line).envs(env);
        crate::platform::agent_process(&mut c);
        c
    }
    #[cfg(not(windows))]
    let (shell, flag) = if std::path::Path::new("/bin/bash").exists()
        || std::path::Path::new("/usr/bin/bash").exists()
    {
        ("bash", "-c")
    } else {
        ("sh", "-c")
    };
    #[cfg(not(windows))]
    {
        let args = vec![flag.into(), command.into()];
        let (program, args) = match (cwd, sandbox) {
            (Some(cwd), sandbox) => cwd.argv(sandbox, shell.into(), args),
            (None, Some(s)) => s.argv(shell.into(), args),
            (None, None) => (shell.into(), args),
        };
        let mut c = tokio::process::Command::new(program);
        c.args(args);
        c
    }
}

/// Retain ownership immediately after spawn, before any await can reap it.
pub(crate) struct ChildTree {
    #[cfg(target_os = "linux")]
    tree: Option<Arc<Mutex<tree::Tree>>>,
    #[cfg(windows)]
    windows_job: Option<crate::platform::windows::TreeJob>,
    armed: bool,
}
impl ChildTree {
    pub(crate) fn capture(pid: u32) -> Self {
        #[cfg(target_os = "linux")]
        {
            let pid = pid as i32;
            Self {
                tree: tree::external_tree(pid).map(|tree| watch::follow(tree, pid)),
                armed: true,
            }
        }
        #[cfg(windows)]
        {
            Self {
                windows_job: crate::platform::windows::take_job(pid),
                armed: true,
            }
        }
        #[cfg(all(not(target_os = "linux"), not(windows)))]
        {
            let _ = pid;
            Self { armed: true }
        }
    }
    /// What everything in it takes counts for the line of commands.
    #[cfg(target_os = "linux")]
    pub(crate) fn count(&self, ticket: &queue::Ticket) {
        if let Some(tree) = &self.tree {
            ticket.meter(meter(tree));
        }
    }
    /// Processor time of everything in it so far, in seconds.
    #[cfg(target_os = "linux")]
    pub(crate) fn used(&self) -> Option<f64> {
        self.tree.as_ref()?.try_lock()?.used()
    }
    /// Whether anything of it still runs. (True while that is being looked at.)
    pub(crate) fn runs(&self) -> bool {
        #[cfg(target_os = "linux")]
        let ended = (self.tree.as_ref()).and_then(|tree| Some(tree.try_lock()?.ended()));
        #[cfg(not(target_os = "linux"))]
        let ended = None;
        !ended.unwrap_or(false)
    }
    /// Something in it waits for connections. False too where that can't be seen.
    #[cfg(target_os = "linux")]
    pub(crate) fn listens(&self) -> bool {
        let tree = self.tree.as_ref().and_then(|tree| tree.try_lock());
        tree.is_some_and(|tree| tree.listens())
    }
    /// Accept completion only after the caller validates the result. Timeout,
    /// I/O failure, cancellation and early return otherwise clean up on Drop.
    pub(crate) fn disarm(mut self) {
        self.armed = false;
    }
    pub(crate) fn stop(mut self) {
        self.cleanup();
    }
    /// Linux callers keep the actual Child unreaped while the retained tree
    /// is stopped off-worker. The id is only a reap-state gate, not authority.
    #[cfg(target_os = "linux")]
    pub(crate) async fn stop_unreaped(mut self, child: &tokio::process::Child) {
        if child.id().is_none() {
            tracing::warn!("external process cleanup not checked: child was already reaped");
            self.disarm();
            return;
        }
        self.armed = false;
        if tokio::task::spawn_blocking(move || self.cleanup_linux())
            .await
            .is_err()
        {
            tracing::warn!("external process cleanup not checked: cleanup worker failed");
        }
    }

    /// What was let go of in here on purpose (`nohup train &`), while `first`, its program, still runs.
    #[cfg(target_os = "linux")]
    pub(crate) async fn let_go(&self, first: u32) -> Vec<(i32, u64)> {
        let Some(tree) = self.tree.clone() else {
            return Vec::new();
        };
        let look = move || tree.lock().let_go(first as i32);
        tokio::task::spawn_blocking(look).await.unwrap_or_default()
    }

    /// The program is over: end what belonged to it, but not what it let go of. That is left in here for a Stop.
    #[cfg(target_os = "linux")]
    pub(crate) async fn stop_unreaped_but(
        self,
        child: &tokio::process::Child,
        let_go: Vec<(i32, u64)>,
    ) -> Option<Self> {
        let Some(tree) = self.tree.clone().filter(|_| !let_go.is_empty()) else {
            self.stop_unreaped(child).await;
            return None;
        };
        let stop = move || (tree.lock()).stop_but(&let_go, Duration::from_millis(1500));
        let (left, stopped) = tokio::task::spawn_blocking(stop).await.ok()?;
        if stopped.incomplete || !stopped.left.is_empty() {
            tracing::warn!(
                "external process cleanup incomplete; some processes could not be checked or stopped"
            );
        }
        left.then_some(self)
    }

    /// Drop can run after the runtime has gone away. Keep the owning Child
    /// unreaped and perform the bounded tree stop directly in that context.
    #[cfg(target_os = "linux")]
    pub(crate) fn stop_unreaped_inline(mut self, child: &tokio::process::Child) {
        if child.id().is_none() {
            tracing::warn!("external process cleanup not checked: child was already reaped");
            self.disarm();
            return;
        }
        self.armed = false;
        self.cleanup_linux();
    }
    #[cfg(target_os = "linux")]
    fn cleanup_linux(&mut self) {
        if let Some(tree) = self.tree.take() {
            let stopped = tree.lock().stop(Duration::from_millis(1500));
            if stopped.incomplete || !stopped.left.is_empty() {
                tracing::warn!(
                    "external process cleanup incomplete; some processes could not be checked or stopped"
                );
            }
        } else {
            tracing::warn!("external process cleanup incomplete: no held ownership handle");
        }
    }
    fn cleanup(&mut self) {
        if !std::mem::replace(&mut self.armed, false) {
            return;
        }
        #[cfg(target_os = "linux")]
        {
            if let Some(tree) = self.tree.take() {
                std::thread::spawn(move || {
                    let stopped = tree.lock().stop(Duration::from_millis(1500));
                    if stopped.incomplete || !stopped.left.is_empty() {
                        tracing::warn!(
                            "external process cleanup incomplete; some processes could not be checked or stopped"
                        );
                    }
                });
            } else {
                tracing::warn!("external process cleanup incomplete: no held ownership handle");
            }
        }
        #[cfg(windows)]
        if let Some(job) = self.windows_job.take() {
            std::thread::spawn(move || {
                if !matches!(job.end_checked(Duration::from_secs(3)), Ok(0)) {
                    tracing::warn!(
                        "external process cleanup not checked or incomplete (Windows Job)"
                    );
                }
            });
        } else {
            tracing::warn!("external process cleanup not checked: no owned Windows Job");
        }
        #[cfg(all(not(target_os = "linux"), not(windows)))]
        tracing::warn!("external process cleanup not checked: no retained process ownership");
    }
}
impl Drop for ChildTree {
    fn drop(&mut self) {
        self.cleanup();
    }
}
/// Best-effort compatibility API for callers that still hold an unreaped child.
/// Async callers must instead capture ChildTree immediately after spawn.
#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn kill_group(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "linux")]
    {
        // Acquire the direct child's handle before the caller can reap it;
        // only the tree scan/grace wait moves off this async worker.
        if let Some(mut tree) = tree::external_tree(pid as i32) {
            std::thread::spawn(move || tree.stop(Duration::from_millis(1500)));
        } else if tree::own_child(pid as i32) {
            // No handle to be had (too many are open): at once, while the
            // number is still this child's.
            // SAFETY: signals to an unreaped child and the group it leads.
            unsafe {
                libc::killpg(pid as i32, libc::SIGKILL);
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        // No Child ownership is available to check whether its leader was
        // reaped. Do not signal this numeric group, now or on a delayed thread.
        let _ = pid;
        tracing::warn!("process cleanup not checked: an unreaped Child is required");
    }
}

/// No spawn-time ownership ticket here: a later numeric registry lookup could
/// take a different command's Job after PID reuse. Callers must retain ChildTree.
#[cfg(windows)]
pub(crate) fn kill_group(pid: u32) {
    if pid == 0 {
        return;
    }
    tracing::warn!("process cleanup not checked: no spawn-time-owned Windows Job handle");
}

/// A private per-launch marker helps find detached descendants. Commands that
/// clear their environment and reparent before observation can escape cleanup.
pub(crate) const JOB_MARKER: &str = "TESSERA_JOB";
/// In front of a chat's id where the marker names a chat: what Claude Code
/// runs itself carries it (`engine/claude_code.rs`).
pub(crate) const CHAT_MARKER: &str = "chat-";
const CLEANUP_FALLBACK: &str = "Cleanup used numeric process IDs because Linux process handles (pidfd) are unavailable. This is best-effort, not race-free: a process ID can be reused between the check and the signal.";
const CLEANUP_BEST_EFFORT: &str = "Cleanup is best-effort. A daemon that cleared its environment and detached before observation may escape.";
const CLEANUP_JOINED: &str =
    "Cleanup in a joined PID namespace is best-effort, not namespace-wide.";

/// What stopping a job did: how many processes it signalled, and those
/// still running afterwards (another user's, or stuck in the kernel).
#[derive(Clone, Debug, Default)]
struct Stopped {
    signalled: usize,
    left: Vec<i32>,
    numeric_fallback: bool,
    incomplete: bool,
    /// The kernel kept everything the command started together: nothing in it can have escaped.
    grouped: bool,
    joined_namespace: bool,
    not_checked: bool,
    remaining: Option<u32>,
    // Pending is independent of exit: an ended job can still be cleaning up.
    pending: bool,
    /// It was still waiting for its turn, so there was nothing to stop.
    unstarted: bool,
}

impl Stopped {
    fn unstarted() -> Self {
        Self {
            unstarted: true,
            grouped: true,
            ..Default::default()
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn not_checked() -> Self {
        Self {
            not_checked: true,
            incomplete: true,
            ..Default::default()
        }
    }
}

/// Numeric Unix group signalling requires the actual unreaped Child at the
/// moment of signalling. Never schedule a numeric signal for after its reap.
#[cfg(all(unix, not(target_os = "linux")))]
pub(crate) fn signal_unreaped(child: &mut tokio::process::Child) {
    if matches!(child.try_wait(), Ok(None))
        && let Some(pid) = child.id()
        && pid != 0
    {
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
        }
    }
}

/// Observe polite Linux exit without reaping the leader: even its zombie pins
/// the parent edge until held-handle descendant cleanup has finished.
#[cfg(target_os = "linux")]
pub(crate) async fn wait_unreaped(child: &tokio::process::Child, grace: Duration) {
    let deadline = Instant::now() + grace;
    while let Some(pid) = child.id() {
        let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid,
                &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result != 0 || unsafe { status.si_pid() } != 0 || Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
/// Stop through retained ownership and markers; escaped daemons may be missed.
async fn stop_job(job: &BgJob, alive: bool) -> Stopped {
    let Some(process) = job.process.get() else {
        return Stopped::unstarted();
    };
    #[cfg(target_os = "linux")]
    {
        let _ = alive;
        let tree = process.tree.clone();
        let marker = format!("{JOB_MARKER}={}", job.id);
        let mut stopped = tokio::task::spawn_blocking(move || match tree {
            Some(tree) => tree.lock().stop(Duration::from_millis(1500)),
            None => {
                let mut stopped = tree::stop_marker(marker);
                stopped.incomplete = true; // missing initial handle, env-cleared children unknown
                if !stopped.left.contains(&-1) {
                    stopped.left.push(-1);
                }
                stopped
            }
        })
        .await
        .unwrap_or_else(|_| Stopped {
            left: vec![-1],
            incomplete: true,
            ..Default::default()
        });
        stopped.joined_namespace = process.joined_namespace;
        stopped
    }
    #[cfg(windows)]
    {
        let _ = alive;
        let owned = process.windows_job.clone();
        tokio::task::spawn_blocking(move || match owned {
            Some(owned) => match owned.end_checked(Duration::from_secs(3)) {
                Ok(remaining) => Stopped {
                    remaining: Some(remaining),
                    incomplete: remaining != 0,
                    ..Default::default()
                },
                Err(_) => Stopped::not_checked(),
            },
            None => Stopped::not_checked(),
        })
        .await
        .unwrap_or_else(|_| Stopped::not_checked())
    }
    #[cfg(all(not(target_os = "linux"), not(windows)))]
    {
        let _ = (process, alive);
        Stopped::not_checked()
    }
}

/// What `job kill` says: honestly, including processes that survived.
fn killed_text(id: &str, ended: bool, s: &Stopped) -> String {
    let mut text = killed_text_impl(id, ended, s);
    if !s.grouped {
        text.push(' ');
        text.push_str(if s.joined_namespace {
            CLEANUP_JOINED
        } else {
            CLEANUP_BEST_EFFORT
        });
    }
    if s.numeric_fallback {
        text.push(' ');
        text.push_str(CLEANUP_FALLBACK);
    }
    text
}

fn killed_text_impl(id: &str, ended: bool, s: &Stopped) -> String {
    let what = if ended {
        format!("`{id}` had already ended")
    } else {
        format!("Stopped `{id}`")
    };
    if s.unstarted {
        return format!("`{id}` was still waiting for its turn. It doesn't start any more.");
    }
    if s.pending {
        return format!("Stopped; cleanup still running (job `{id}`).");
    }
    if s.not_checked {
        return format!(
            "{what}; cleanup not checked. No process ownership was available or its check failed."
        );
    }
    if let Some(remaining) = s.remaining {
        return if remaining == 0 {
            format!("{what}; Windows Job checked, with no processes still running.")
        } else {
            format!(
                "{what}; Windows Job checked, but {remaining} processes remain after the bounded termination wait."
            )
        };
    }
    if s.incomplete {
        return format!(
            "{what}; stopped; some processes could not be checked. Unidentified processes may remain; no clean-tree result is claimed."
        );
    }
    let pids: Vec<_> = s.left.iter().copied().filter(|pid| *pid > 0).collect();
    if !pids.is_empty() {
        let pids = pids
            .iter()
            .map(i32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        return format!(
            "{what}, but known processes remain (pid {pids}). Check with `ps -o pid,stat,user,args -p {pids}`."
        );
    }
    format!(
        "{what}; cleanup checked {} known processes, with none still running.",
        s.signalled
    )
}

/// Shared by ordinary Stop results, job list/output, and explicit job kill.
fn cleanup_state(job: &BgJob) -> Option<String> {
    if job.remote {
        return None; // Machine stop state is part of job_state and format_result.
    }
    // Do not hold stopped while taking exit: Stop publication takes them in
    // the opposite direction. Clone the cleanup state first.
    let stopped = job.stopped.lock().clone()?;
    let mut text = killed_text(&job.id, false, &stopped);
    if !stopped.pending && !stopped.unstarted && job.end.lock().is_none() {
        let what = if stopped.incomplete || stopped.not_checked || !stopped.left.is_empty() {
            "Cleanup attempt finished"
        } else {
            "Tree cleaned up"
        };
        text = format!("{what}; output still draining (job `{}`).\n{text}", job.id);
    }
    Some(text)
}

fn cleanup_pending(job: &BgJob) -> bool {
    job.stopped.lock().as_ref().is_some_and(|s| s.pending)
}

fn publication_complete(job: &BgJob) -> bool {
    job.end.lock().is_some() && !cleanup_pending(job)
}

/// Publish before cancellation/waits, so every observer can address the job
/// even if the cleanup worker or pipe drain outlasts the foreground deadline.
fn publish_stop_locked(all: &mut HashMap<String, Arc<BgJob>>, job: &Arc<BgJob>) -> bool {
    if job.remote {
        if job.end.lock().is_none() {
            job.kill.cancel();
        }
        return false;
    }
    let ended_cleanup = {
        // Registry -> exit -> stopped is shared with removal/retention. A
        // stale waiter cannot hide this pending publication from reads/caps.
        let end = job.end.lock();
        let mut state = job.stopped.lock();
        let new = state.is_none();
        if new {
            *state = Some(Stopped {
                pending: true,
                ..Default::default()
            });
        }
        job.kill.cancel();
        new && end.is_some()
    };
    keep_job_locked(all, job);
    ended_cleanup
}

fn request_stop(job: &Arc<BgJob>) {
    let ended_cleanup = publish_stop_locked(&mut jobs().lock(), job);
    if ended_cleanup {
        let finishing = job.clone();
        tokio::spawn(async move {
            let final_state = stop_job(&finishing, false).await;
            *finishing.stopped.lock() = Some(final_state);
            finishing.done.notify_waiters();
        });
    }
}
/// The person ends all of a chat's commands: the same cleanup as `job kill`.
pub(crate) fn stop_session_jobs(session: &str) {
    let own: Vec<_> = jobs()
        .lock()
        .values()
        .filter(|j| j.session == session)
        .cloned()
        .collect();
    for job in own {
        if job.end.lock().is_none() {
            // (One the agent stops already is not theirs.)
            job.by_person.fetch_or(!job.kill.is_cancelled(), Relaxed);
            request_stop(&job);
        }
    }
}

/// One generation per turn. A command captures its owner before waiting,
/// never by looking up whichever turn happens to be running at handoff.
#[derive(Default)]
pub struct TurnJobs(Mutex<Vec<Arc<BgJob>>>);

impl TurnJobs {
    fn bind(&self, job: &Arc<BgJob>, ctx: &ToolCtx) {
        let mut jobs = self.0.lock();
        // Stop cancels before draining this list. Either it finds this job
        // or we see the cancellation here, even during the transfer.
        if ctx.cancel.is_cancelled() {
            drop(jobs);
            request_stop(job);
        } else {
            jobs.push(job.clone());
        }
    }

    pub(crate) fn stop(&self) {
        let jobs = std::mem::take(&mut *self.0.lock());
        // The leader may have exited and its record been trimmed while
        // children still belong to this turn. request_stop owns cleanup.
        for job in jobs {
            request_stop(&job);
        }
    }
}

/// A removed bot's commands end wherever it started them. One it started as
/// a channel's speaker is in no chat of its own, and nobody else can
/// address it: a job belongs to its actor.
pub(crate) fn stop_actor_jobs(actor: &str) {
    let own: Vec<_> = jobs()
        .lock()
        .values()
        .filter(|j| j.actor.as_deref() == Some(actor))
        .cloned()
        .collect();
    for job in own {
        if job.end.lock().is_none() {
            request_stop(&job);
        }
    }
}

pub(crate) mod queue;
/// Retained Linux process ownership (best-effort, no orphan adoption).
#[cfg(target_os = "linux")]
mod tree;
#[cfg(target_os = "linux")]
mod watch;
#[cfg(target_os = "linux")]
pub(crate) use watch::{ProcessGroup, remove_when_empty};

/// Starts the command; output accumulates in `job.output`.
type Progress = Arc<dyn Fn(&str) + Send + Sync>;

/// What kind of command a job runs.
#[derive(Clone, Copy, PartialEq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum Launch {
    /// An ordinary command (`bash`): not in a read-only chat.
    Command,
    /// A helper's restricted runner; only the sandbox confines project
    /// code. `offline`: in a network namespace of its own.
    Reading { offline: bool },
}

/// Everything a command starts with, by the rules of that moment.
struct Start {
    /// The chat it works for: a helper's is the one that started it.
    chat: String,
    admission: super::admission::ActionAdmission,
    cwd: super::file_object::ProcessDirectory,
    secrets: super::redaction::Known,
    env: Vec<(String, String)>,
    sandbox: Option<crate::sandbox::Prepared>,
    progress: Option<Progress>,
    launch: Launch,
    turn: queue::Turn,
}

/// The record of a command this chat asks for now, with the `args` of its call.
fn new_job(command: &str, args: &Value, ctx: &ToolCtx) -> Result<Arc<BgJob>, String> {
    if let Some(reason) = pending_command_refusal(&jobs().lock(), &ctx.session_id) {
        return Err(reason);
    }
    let actor = ctx.host.session_bot(&ctx.session_id);
    let job = BgJob::new(&ctx.session_id, actor, command.into(), false);
    Ok(Arc::new(job.of(ctx, args)))
}

/// Starts the command of `job`; its output accumulates there.
async fn launch(job: &Arc<BgJob>, start: Start) -> Result<(), String> {
    // Whoever asked may be gone before it runs: then nothing goes on unseen.
    let asked = job.kill.clone().drop_guard();
    let job = job.clone();
    // Not on a worker everybody shares: some kernels take long to put a process into its group.
    let started = tokio::task::spawn_blocking(move || spawn_job(&job, start)).await;
    asked.disarm();
    started.unwrap_or_else(|_| Err("Failed to start shell.".into()))
}

fn spawn_job(job: &Arc<BgJob>, start: Start) -> Result<(), String> {
    if job.kill.is_cancelled() {
        return Err(NEVER_BEGAN.into());
    }
    let Start {
        chat,
        admission,
        cwd,
        secrets,
        env,
        sandbox,
        progress,
        launch,
        turn,
    } = start;
    // For now everything runs on this computer. What another one of the user's is to run leaves here.
    let queue::Place::Here = turn.place;
    let ticket = turn.ticket;
    let id = job.id.clone();
    let joined_namespace = sandbox
        .as_ref()
        .is_some_and(crate::sandbox::Prepared::joins_pid_namespace);
    let mut cmd = shell_command_impl(&job.command, sandbox.as_ref(), Some(&cwd));
    withhold_env(&mut cmd);
    // User secrets are available by name; their values never pass through the model.
    cmd.envs(env);
    queue::limit(&mut cmd, turn.threads, cwd.path());
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("TERM", "dumb")
        .env("NO_COLOR", "1")
        .env("PAGER", "cat")
        .env("GIT_PAGER", "cat")
        .env("GIT_TERMINAL_PROMPT", "0")
        // Merges and rebases take their default message instead of failing
        // ("Terminal is dumb, but EDITOR unset") or waiting for an editor.
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .env("TESSERA", "1")
        // A foreground call can become a job when its timeout is reached.
        .env("PYTHONUNBUFFERED", "1")
        .kill_on_drop(false);
    cmd.env(JOB_MARKER, &id);
    // New session: its own process group (so the whole tree can be killed)
    // and no controlling terminal, so programs like sudo can't prompt over
    // the user's TUI or read its keystrokes.
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            yield_to_server();
            Ok(())
        });
    }
    let held = cwd.apply(&mut cmd, sandbox);
    let env_names = (launch == Launch::Command).then(|| {
        cmd.as_std()
            .get_envs()
            .filter_map(|(k, v)| v.and_then(|_| k.to_str()).map(str::to_owned))
            .collect()
    });
    // No network for this command (a read-only helper's, in a sandbox that
    // made it a user namespace of its own, where it may make a network
    // namespace too): only loopback, up, so local tests still work.
    #[cfg(target_os = "linux")]
    if launch == (Launch::Reading { offline: true }) {
        unsafe {
            cmd.pre_exec(|| {
                if libc::unshare(libc::CLONE_NEWNET) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                loopback_up();
                Ok(())
            });
        }
    }
    let start = || crate::platform::spawn(&mut cmd, crate::platform::Start::Chat(&chat));
    let mut child = match launch {
        Launch::Command => admission.run(start),
        Launch::Reading { .. } => admission.run_reading(start),
    }
    .map_err(|e| {
        format!(
            "Failed to start shell: {}",
            super::file_object::launch_error(&e)
        )
    })?;
    let held = held.after_spawn();
    let pid = child.id().unwrap_or(0);
    #[cfg(target_os = "linux")]
    let held_tree = tree::external_tree(pid as i32)
        .map(|tree| watch::follow(tree.with_marker(format!("{JOB_MARKER}={id}")), pid as i32));
    #[cfg(target_os = "linux")]
    if let Some(tree) = &held_tree {
        ticket.meter(meter(tree));
    }
    #[cfg(windows)]
    let windows_job = crate::platform::windows::take_job(pid).map(Arc::new);
    #[cfg(windows)]
    if let Some(job) = &windows_job {
        ticket.meter(meter(job));
    }
    job.begins(Process {
        started: Instant::now(),
        env_names,
        pid,
        #[cfg(windows)]
        windows_job,
        #[cfg(target_os = "linux")]
        tree: held_tree,
        joined_namespace,
    });

    live_commands().lock().insert(job.id.clone(), job.clone());
    let mut readers = Vec::new();
    let drain = CancellationToken::new();
    for (index, stream) in [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
    ]
    .into_iter()
    .enumerate()
    .filter_map(|(i, stream)| stream.map(|stream| (i, stream)))
    {
        let (seen, progress) = (job.clone(), progress.clone());
        let watched = super::redaction::Watched::new(secrets.clone(), move |text| {
            crate::util::append_output(&mut seen.shown.lock(), text);
            if let Some(p) = &progress {
                p(text);
            }
        });
        let job = job.clone();
        let mut redactor = super::redaction::Stream::terminal(secrets.clone());
        let drain = drain.clone();
        readers.push(tokio::spawn(async move {
            let mut stream = stream;
            let mut buf = vec![0u8; 16 * 1024];
            let publish = |text: String| {
                let text = strip_ansi(&text);
                if text.is_empty() {
                    return;
                }
                if index == 0 && !text.trim().is_empty() {
                    job.stdout_seen.store(true, Relaxed);
                }
                let mut out = job.output.lock();
                out.push_str(&text);
                if out.len() > JOB_BUFFER {
                    let cut = crate::util::ceil_char(&out, out.len() - JOB_BUFFER / 2);
                    *out = format!("[… earlier output dropped …]\n{}", &out[cut..]);
                    *job.read_pos.lock() = 0;
                }
            };
            loop {
                let read = tokio::select! {
                    read = stream.read(&mut buf) => read,
                    _ = drain.cancelled() => break,
                };
                let n = match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                publish(redactor.push(&buf[..n]));
                watched.push(&buf[..n]);
            }
            publish(redactor.finish());
            watched.finish();
        }));
    }
    let j = job.clone();
    tokio::spawn(async move {
        let _held = held;
        let wait = async { child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1) };
        let status = tokio::select! {
            s = wait => s,
            _ = j.kill.cancelled() => {
                request_stop(&j);
                #[cfg(all(unix, not(target_os = "linux")))]
                signal_unreaped(&mut child);
                let stopped = stop_job(&j, true).await;
                *j.stopped.lock() = Some(stopped);
                let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
                -9
            }
        };
        // The next one can have its place now.
        drop(ticket);
        // Let readers drain (a grandchild may hold the pipe; don't wait forever).
        for mut r in readers {
            if tokio::time::timeout(Duration::from_secs(2), &mut r)
                .await
                .is_err()
            {
                drain.cancel();
                let _ = r.await; // flush the held suffix before final exit publication
            }
        }
        let late_cleanup = {
            let mut end = j.end.lock();
            if j.kill.is_cancelled() && cleanup_pending(&j) {
                true
            } else {
                j.ends(&mut end, JobEnd::Local(status));
                false
            }
        };
        if late_cleanup {
            let final_state = stop_job(&j, false).await;
            *j.stopped.lock() = Some(final_state);
            j.ends(&mut j.end.lock(), JobEnd::Local(status));
        }
        live_commands().lock().remove(&j.id);
        j.notify_background();
        j.done.notify_waiters();
    });
    Ok(())
}

/// What the processes of a command have used, for the line (which must not wait while something is stopped).
#[cfg(target_os = "linux")]
fn meter(tree: &Arc<Mutex<tree::Tree>>) -> impl Fn(queue::Spent) -> Option<f64> + Send + 'static {
    let tree = Arc::downgrade(tree);
    move |spent| {
        let tree = tree.upgrade()?;
        let tree = tree.try_lock()?;
        match spent {
            queue::Spent::Working => tree.used(),
            queue::Spent::HeldUp => tree.held_up(),
        }
    }
}
#[cfg(windows)]
pub(crate) fn meter(
    job: &Arc<crate::platform::windows::TreeJob>,
) -> impl Fn(queue::Spent) -> Option<f64> + Send + 'static {
    let job = Arc::downgrade(job);
    move |spent| match spent {
        queue::Spent::Working => job.upgrade()?.used(),
        queue::Spent::HeldUp => None,
    }
}

// Shell exit 1 is still visible, but stdout from earlier parts of a
// chain can be the answer (for example when the trailing grep finds nothing).
// Ignore separators in quotes, and single `&` (including `2>&1`).
pub(crate) fn partial_shell_output(command: &str, code: i32, stdout_seen: bool) -> bool {
    if code != 1 || !stdout_seen {
        return false;
    }
    let mut quote = None;
    let mut chars = command.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c == '\\' && quote != Some('\'') {
            chars.next();
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if matches!(c, '\'' | '"' | '`') {
            quote = Some(c);
        } else if matches!(c, ';' | '|' | '\n')
            || c == '&' && chars.peek().is_some_and(|(_, c)| *c == '&')
        {
            if c == '&' || c == '|' {
                chars.next_if(|(_, next)| *next == c);
            }
            if !command[..i].trim().is_empty()
                && chars
                    .peek()
                    .is_some_and(|(j, _)| !command[*j..].trim().is_empty())
            {
                return true;
            }
        }
    }
    false
}

pub(crate) fn process_match_hint(
    command: &str,
    code: i32,
    pid: u32,
    output: &str,
) -> Option<&'static str> {
    if !matches!(code, -1..=1 | 129..=143) {
        return None;
    }
    // `pgrep -f` can succeed and include the invoking shell in its results.
    // Compare the first column, not substrings of other PIDs. (Last of all:
    // the output can be large.)
    let self_listed = || {
        pid > 0
            && output.lines().any(|line| {
                line.split_whitespace()
                    .next()
                    .and_then(|p| p.parse::<u32>().ok())
                    == Some(pid)
            })
    };
    static MATCH: OnceLock<regex::Regex> = OnceLock::new();
    let matches = MATCH.get_or_init(|| regex::Regex::new(r"(?:^|[\s;|&(])(?:[^\s;|&()]+/)?(?:pkill|pgrep)\s+(?:-[^\s]+\s+)*(?:--full|-[a-zA-Z]*f[a-zA-Z]*)\s").unwrap())
        .is_match(command);
    (matches && (code != 0 || self_listed())).then_some("A full-command process match can include the shell running this command. Check exact PIDs first and signal only the ones you started.")
}

/// What the sandbox says when a command changes one of the files it keeps
/// for later (`kept`), or adds a name beside one: the shell only prints
/// "Read-only file system", which says nothing about what to do instead.
pub(crate) fn kept_file_refused(output: &str, kept: &[PathBuf]) -> bool {
    output
        .lines()
        .filter(|l| l.contains("Read-only file system") || l.contains("Errno 30"))
        .flat_map(|l| l.split(|c: char| c.is_whitespace() || "'\"`‘’“”:,()".contains(c)))
        .filter(|w| !w.is_empty())
        .map(crate::util::expand_home)
        .any(|w| {
            kept.iter().any(|k| {
                if w.is_absolute() {
                    w.starts_with(k) || w.parent() == k.parent()
                } else {
                    k.ends_with(&w)
                }
            })
        })
}

const STARTUP_REFUSED: &str = "Commands never change files that run programs later (shell, SSH and git settings, autostart, services) and never add a name beside one. Use `write` or `edit` for it: the user is asked.";

/// What to do instead of changing a program Tessera starts by itself.
pub(crate) fn program_kept(path: &Path) -> &'static str {
    if path.to_string_lossy().contains("claude") {
        "Update Claude Code in Settings, Models."
    } else {
        "The user updates it, in a terminal of their own."
    }
}

/// The program Tessera starts by itself that a command wanted to change.
fn program_refused(output: &str, spec: &crate::sandbox::Spec) -> Option<&'static str> {
    let kept = || spec.programs.iter().chain(&spec.held);
    output
        .lines()
        .filter(|l| {
            [
                "Read-only file system",
                "Errno 30",
                "EROFS",
                "resource busy",
                "EBUSY",
            ]
            .iter()
            .any(|m| l.contains(m))
        })
        .flat_map(|l| l.split(|c: char| c.is_whitespace() || "'\"`‘’“”:,()".contains(c)))
        .filter(|w| w.len() > 1)
        .map(crate::util::expand_home)
        .find_map(|w| {
            kept()
                .find(|k| {
                    if w.is_absolute() {
                        w.starts_with(k)
                    } else {
                        k.ends_with(&w)
                    }
                })
                .map(|k| program_kept(k))
        })
}

fn missing_secret_hint(job: &BgJob, ctx: &ToolCtx) -> Option<String> {
    let passed = job.process.get()?.env_names.as_ref()?;
    static READ: OnceLock<regex::Regex> = OnceLock::new();
    // Recognize common environment reads, not an arbitrary mention of a name.
    let command_names = READ.get_or_init(|| regex::Regex::new(
        r#"(?:\b(?:os\.environ\s*\[|(?:os\.environ\.get|(?:os\.)?getenv|System\.getenv|ENV\.fetch)\s*\(|(?:process\.env|ENV)\s*\[)\s*['"]([A-Z_][A-Z0-9_]*)['"]|\bprocess\.env\.([A-Z_][A-Z0-9_]*)\b|\bprintenv[ \t]+['"]?([A-Z_][A-Z0-9_]*)\b)"#
    ).unwrap());
    let mut seen = std::collections::HashSet::new();
    let name = command_names
        .captures_iter(&job.command)
        .filter_map(|m| m.iter().skip(1).flatten().next().map(|s| s.as_str()))
        .find(|&name| {
            seen.insert(name)
                && !passed.iter().any(|n| n == name)
                && ctx
                    .host
                    .may_hint_at_secret_var(&ctx.session_id, &job.command, name)
        })?;
    Some(format!(
        "`{name}` is saved but was not passed: name it in the command (`{name}=${name} ...`)"
    ))
}

fn format_result(job: &BgJob, ctx: &ToolCtx) -> ToolOutput {
    if job.remote {
        let end = job.end.lock().clone();
        let (outcome, text, ok) = match end {
            Some(JobEnd::Machine { outcome, text, ok }) => (Some(outcome), text, ok),
            _ => (None, job.output.lock().clone(), !job.kill.is_cancelled()),
        };
        let state = job
            .machine_state(outcome.as_ref())
            .unwrap_or_else(|| "running".into());
        let code = match outcome {
            Some(MachineEnd::Exit(code)) => Some(code),
            _ => None,
        };
        let (body, artifact) = super::fit_output(text.trim_end(), ctx, &job.command);
        let mut text = if body.is_empty() {
            format!("[{state}]")
        } else {
            format!("[{state}]\n{body}")
        };
        let mut details = json!({"job_id": job.id, "exit_code": code, "artifact": artifact});
        if job.alone.load(Relaxed) {
            text.push('\n');
            text.push_str(STOPPED_ALONE);
            details["stopped"] = json!(true);
            details["by"] = json!("person");
        }
        return ToolOutput {
            is_error: !ok,
            ..ToolOutput::text(text)
        }
        .with_details(details);
    }
    let out = job.output.lock().clone();
    let code = job.local_exit();
    let (body, _) = super::fit_output(
        out.trim_end(),
        ctx,
        &format!("bash: {}", crate::util::one_line(&job.command, 60)),
    );
    let elapsed = job.elapsed().as_secs_f32();
    let never = job.not_started();
    let status = match (code, &never) {
        (_, Some(why)) => format!("[not started: {why}]"),
        (Some(0), _) => format!("[exit 0 · {elapsed:.1}s]"),
        (Some(-9), _) => format!("[killed · {elapsed:.1}s]"),
        (Some(c), _) => format!("[exit {c} · {elapsed:.1}s]"),
        _ if cleanup_pending(job) => format!("[stopped; cleanup pending · {elapsed:.1}s]"),
        _ if job.kill.is_cancelled() => {
            format!("[stopped; output still draining · {elapsed:.1}s]")
        }
        _ => format!("[{} · {elapsed:.1}s]", job.now()),
    };
    let mut text = if body.is_empty() {
        format!("(no output) {status}")
    } else {
        format!("{body}\n{status}")
    };
    if let Some(cleanup) = cleanup_state(job) {
        text.push('\n');
        text.push_str(&cleanup);
    }
    if let Some(hint) = code.and_then(|c| process_match_hint(&job.command, c, job.pid(), &out)) {
        text.push('\n');
        text.push_str(hint);
    }
    if code != Some(0)
        && let Some((spec, _)) = ctx.host.sandbox()
    {
        if let Some(instead) = program_refused(&out, &spec) {
            text.push_str("\nTessera starts this program by itself, so commands never change it. ");
            text.push_str(instead);
        } else if kept_file_refused(
            &out,
            &crate::node::server_startup_paths(dirs::home_dir().as_deref()),
        ) {
            text.push('\n');
            text.push_str(STARTUP_REFUSED);
        }
    }
    if matches!(code, Some(c) if c > 0)
        && !job.kill.is_cancelled()
        && let Some(hint) = missing_secret_hint(job, ctx)
    {
        text.push('\n');
        text.push_str(&hint);
    }
    let alone = job.alone.load(Relaxed);
    if alone && code.is_some() {
        text.push('\n');
        text.push_str(STOPPED_ALONE);
    }
    let stopped = job.stopped.lock().clone();
    let mut out = ToolOutput {
        is_error: never.is_some() || matches!(code, Some(c) if c != 0
            && (job.kill.is_cancelled() || !partial_shell_output(&job.command, c, job.stdout_seen.load(Relaxed)))),
        ..ToolOutput::text(text)
    }
    .with_details(
        json!({ "exit_code": code, "stopped": job.kill.is_cancelled(),
        "job_id": job.kill.is_cancelled().then_some(&job.id),
        "cleanup_pending": stopped.as_ref().is_some_and(|s| s.pending),
        "output_draining": code.is_none() && stopped.as_ref().is_some_and(|s| !s.pending),
        "cleanup_not_checked": stopped.as_ref().is_some_and(|s| s.not_checked),
        "cleanup_remaining": stopped.as_ref().and_then(|s| s.remaining),
        "cleanup_incomplete": stopped.as_ref().map(|s| s.incomplete),
        "cleanup_left": stopped.as_ref().map(|s| &s.left),
        "cleanup_best_effort": stopped.is_some(),
        "cleanup_joined_namespace": job.joined_namespace() }),
    );
    if alone {
        out.details.get_or_insert_default()["by"] = json!("person");
    }
    out
}

/// What an agent reads of a command the person stopped alone.
pub(crate) const STOPPED_ALONE: &str = "The user stopped this command, not your work: go on, and don't start it again unless they ask for it.";

fn job_state(job: &BgJob, elapsed: bool) -> String {
    let status = if job.remote {
        let end = job.end.lock();
        job.machine_state(match &*end {
            Some(JobEnd::Machine { outcome, .. }) => Some(outcome),
            _ => None,
        })
    } else {
        let never = job.not_started().map(|why| format!("not started: {why}"));
        never.or_else(|| job.local_exit().map(|code| format!("exited {code}")))
    };
    status.unwrap_or_else(|| {
        let now = job.now();
        if elapsed {
            format!("{now} · {:.0}s", job.elapsed().as_secs_f32())
        } else {
            now.into()
        }
    })
}

/// How its agent goes on when a command ends, where the chat may wake itself: said when it is needed.
fn then_go_on(job: &BgJob, ctx: &ToolCtx) -> String {
    if job.end.lock().is_some() || !ctx.host.may_wake(&ctx.session_id) {
        return String::new();
    }
    format!(
        " To go on by yourself when it ends, send `job` {{\"action\":\"wake\",\"when\":\"exit\",\"id\":\"{}\",\"for\":\"what the user waits for\"}} and end your turn.",
        job.id
    )
}

fn hand_off(job: &Arc<BgJob>, ctx: &ToolCtx, timeout: Duration) -> ToolOutput {
    {
        let output = job.output.lock();
        *job.read_pos.lock() = output.len();
    }
    keep_background_job(job, ctx);
    let mut out = format_result(job, ctx);
    out.is_error = false;
    out.content.push(tessera_proto::ContentPart::text(format!(
        "The command is still running after {}s and continues as background job `{}`. Use `job` to wait for it, read new output, or kill it.{}",
        timeout.as_secs(), job.id, then_go_on(job, ctx)
    )));
    let details = out.details.get_or_insert_with(|| json!({}));
    details["job_id"] = json!(job.id);
    details["background"] = json!(true);
    out
}

/// A machine owns the process. Keep the existing call and its cancellation
/// token alive in the same job registry, not a local process or a second call.
pub(super) async fn machine_job(
    ctx: &ToolCtx,
    name: &str,
    call: super::machines::MachineCall,
    timeout: Duration,
) -> Result<tessera_proto::NodeResult, ToolOutput> {
    machine_job_with(ctx, name, call, timeout, |call| ctx.host.machine_call(call)).await
}

async fn machine_job_with(
    ctx: &ToolCtx,
    name: &str,
    mut call: super::machines::MachineCall,
    timeout: Duration,
    invoke: impl FnOnce(
        super::machines::MachineCall,
    ) -> BoxFuture<
        'static,
        Result<tessera_proto::NodeResult, super::machines::MachineCallError>,
    >,
) -> Result<tessera_proto::NodeResult, ToolOutput> {
    let turn = ctx.host.turn_jobs(&ctx.session_id);
    let job = BgJob::new(
        &ctx.session_id,
        ctx.host.session_bot(&ctx.session_id),
        format!(
            "on {name}: {}",
            crate::util::one_line(&call.action.target(), 100)
        ),
        true,
    );
    // (Nobody says what such a command does.)
    let about = json!({"description": format!("Running a command on {name}")});
    let job = Arc::new(job.of(ctx, &about));
    job.begins(Process {
        started: Instant::now(),
        env_names: None,
        pid: 0,
        #[cfg(windows)]
        windows_job: None,
        #[cfg(target_os = "linux")]
        tree: None,
        joined_namespace: false,
    });
    // If the foreground caller is dropped before hand-off, ask the node to
    // stop. Once handed off, only `job kill` or the machine's own controls or
    // limit end the command, just like a local background command.
    let foreground = job.kill.clone().drop_guard();
    call.cancel = job.kill.clone();
    live_commands().lock().insert(job.id.clone(), job.clone());
    let live = Arc::new(Mutex::new(Some(call.shown)));
    call.shown = {
        let (job, live) = (job.clone(), live.clone());
        Arc::new(move |text| {
            crate::util::append_output(&mut job.shown.lock(), text);
            if let Some(publish) = &*live.lock() {
                publish(text);
            }
        })
    };
    call.progress = {
        let job = job.clone();
        Arc::new(move |chunk| {
            let mut out = job.output.lock();
            out.push_str(chunk);
            if out.len() > JOB_BUFFER {
                let cut = crate::util::ceil_char(&out, out.len() - JOB_BUFFER / 2);
                out.drain(..cut);
                let mut pos = job.read_pos.lock();
                *pos = pos.saturating_sub(cut);
            }
        })
    };
    let work = invoke(call);
    let (tx, mut result) = tokio::sync::oneshot::channel();
    let running = job.clone();
    let machine = name.to_owned();
    tokio::spawn(async move {
        let result = work.await;
        use super::machines::MachineCallError;
        let (outcome, text, ok) = match &result {
            Ok(r) => {
                let text = if r.refused {
                    format!("{machine} refused this: {}", r.output)
                } else {
                    r.output.clone()
                };
                let outcome = r.exit_code.map_or_else(
                    || {
                        let reason = if r.refused {
                            text.as_str()
                        } else {
                            // The node puts the reason it ended after the command output.
                            let mut lines = text.lines().rev();
                            let last = lines.next().unwrap_or("");
                            if last.starts_with("Stopped on this machine: ") {
                                last
                            } else if let Some((_, status)) = last.rsplit_once("[stopped") {
                                status.trim_start_matches([':', ' ']).trim_end_matches(']')
                            } else {
                                last
                            }
                        };
                        let reason = crate::util::one_line(
                            &crate::util::visible_controls_lines(reason),
                            300,
                        );
                        MachineEnd::NoExit(if reason.is_empty() {
                            "no reason given".into()
                        } else {
                            reason
                        })
                    },
                    MachineEnd::Exit,
                );
                (outcome, text, r.ok)
            }
            Err(MachineCallError::NotSent(why)) => {
                (MachineEnd::NoExit(why.clone()), String::new(), false)
            }
            Err(MachineCallError::NoAnswer(why)) => (
                MachineEnd::Unknown(why.clone()),
                running.output.lock().clone(),
                false,
            ),
        };
        {
            let mut all = jobs().lock();
            let end = JobEnd::Machine { outcome, text, ok };
            running.ends(&mut running.end.lock(), end);
            if all.contains_key(&running.id) {
                trim_jobs(&mut all);
            }
        }
        live_commands().lock().remove(&running.id);
        running.notify_background();
        running.done.notify_waiters();
        let _ = tx.send(result);
    });
    let ear = super::Ear::open(ctx);
    // Either way it goes on as a job; `spoke` says the user is why.
    let spoke = tokio::select! {
        biased;
        r = &mut result => {
            live.lock().take();
            let _ = foreground.disarm();
            return answered(&job, ctx, r);
        }
        _ = ctx.cancel.cancelled() => {
            job.kill.cancel();
            let _ = tokio::time::timeout(Duration::from_secs(6), &mut result).await;
            live.lock().take();
            keep_job(&job);
            return Err(format_result(&job, ctx));
        }
        _ = tokio::time::sleep(timeout) => false,
        _ = ear.spoke(ctx) => true,
    };
    // A command about to end gets a moment before it becomes a job; a Stop
    // in that moment stops it.
    let result = if spoke {
        tokio::select! {
            r = tokio::time::timeout(super::YIELD_GRACE, &mut result) => r.ok(),
            _ = ctx.cancel.cancelled() => {
                job.kill.cancel();
                let _ = tokio::time::timeout(Duration::from_secs(6), &mut result).await;
                live.lock().take();
                keep_job(&job);
                return Err(format_result(&job, ctx));
            }
        }
    } else {
        None
    };
    let Some(result) = result else {
        let _ = foreground.disarm();
        keep_background_job(&job, ctx);
        if spoke {
            turn.bind(&job, ctx);
        }
        let why = if spoke {
            format!("\n{}", super::USER_SPOKE)
        } else {
            String::new()
        };
        return Err(ToolOutput::text(format!(
            "Still running on {name}: no result yet\nThe command continues as background job `{}`. Use `job` to wait, read new output, or stop it.{}{why}", job.id, then_go_on(&job, ctx)
        )).with_details(json!({"job_id": job.id, "background": true})));
    };
    live.lock().take();
    let _ = foreground.disarm();
    answered(&job, ctx, result)
}

/// What came of a machine command while its call still waited for it.
fn answered(
    job: &BgJob,
    ctx: &ToolCtx,
    result: Result<
        Result<tessera_proto::NodeResult, super::machines::MachineCallError>,
        tokio::sync::oneshot::error::RecvError,
    >,
) -> Result<tessera_proto::NodeResult, ToolOutput> {
    if job.alone.load(Relaxed) {
        return Err(format_result(job, ctx));
    }
    result
        .map_err(|_| ToolOutput::error("The machine call ended without an answer."))?
        .map_err(|e| ToolOutput::error(e.into_text()))
}

async fn kill_remote(job: &Arc<BgJob>, ctx: &ToolCtx) -> ToolOutput {
    let done = job.done.notified();
    tokio::pin!(done);
    done.as_mut().enable();
    if job.end.lock().is_none() {
        request_stop(job);
        let _ = tokio::time::timeout(Duration::from_secs(5), &mut done).await;
    }
    format_result(job, ctx)
}

/// Authorize explicit read operands without reading any bytes. This does not
/// grant a shell exemption: the shell would reopen names rather than use these
/// pinned file objects. Unknown/indirect reads require the ordinary question,
/// each for itself: allowed once for the chat, the same reading asks no more,
/// whatever stands around it, and another one does.
fn read_risk(cmd: &str, cwd: &std::path::Path, ctx: &ToolCtx, uncertain_asks: bool) -> Risk {
    let exact = |text: &str| super::exact_part("reads", &format!("{}\n{text}", cwd.display()));
    // Whether each of them is there (in this folder, if given) and may be
    // read; `Err` if one never may.
    let looked_up = |files: &[PathBuf], within: Option<&std::path::Path>| {
        let mut fine = true;
        for path in files {
            match super::path_risk(path, ctx) {
                block @ Risk::Block { .. } => return Err(block),
                Risk::Ask { .. } => fine = false,
                Risk::None => {}
            }
            let Ok(opened) = super::file_object::Opened::open(path) else {
                fine = false;
                continue;
            };
            match super::opened_path_risk(&opened.path, ctx) {
                block @ Risk::Block { .. } => return Err(block),
                Risk::Ask { .. } => fine = false,
                Risk::None => {}
            }
            fine &= within.is_none_or(|folder| opened.path.starts_with(folder));
        }
        Ok(fine)
    };
    let here = super::parts::Here {
        cwd,
        project: &ctx.cwd,
    };
    let parts = super::parts::read(cmd, cfg!(windows), Some(here));
    // Reading in the chat's own folder is ordinary work: a file that isn't
    // there, or everything in it. Only while nothing in the command could
    // put something else in its place, and only if all of it was read.
    let only_reads = super::policy::only_reads(cmd);
    let ours = || {
        let own = super::canonical(&ctx.cwd);
        let kept = ctx.host.protected_paths().canonical();
        kept.roots.iter().any(|root| root.starts_with(&own))
    };
    let ordinary = only_reads && parts.whole && !ours();
    let until = std::time::Instant::now() + super::parts::COUNT_FOR;
    let at_home = |looks: &[super::parts::Look]| {
        ordinary && super::parts::stays_inside(looks, &ctx.cwd, until)
    };
    let mut uncertain = Vec::new();
    if let Some(targets) = super::policy::read_targets(cmd) {
        let files: Vec<PathBuf> = targets
            .iter()
            .map(|t| cwd.join(crate::util::expand_home(t)))
            .collect();
        match looked_up(&files, None) {
            Ok(true) => {}
            // Both readers have to say so: this one names the files, the
            // other knows where the command looks.
            Ok(false)
                if !parts.reads.is_empty()
                    && parts.reads.iter().all(|part| at_home(&part.looks))
                    && files
                        .into_iter()
                        .all(|file| at_home(&[super::parts::Look::File(file)])) => {}
            Ok(false) => uncertain.push(exact(cmd)),
            Err(block) => return block,
        }
    } else {
        let project = super::canonical(&ctx.cwd);
        for part in &parts.reads {
            // `rm -rf build && ls`: each part does what it does alone.
            match part
                .files
                .as_ref()
                .map(|files| looked_up(files, Some(&project)))
            {
                Some(Ok(true)) => continue,
                Some(Err(block)) => return block,
                Some(Ok(false)) | None if at_home(&part.looks) => continue,
                Some(Ok(false)) | None => {}
            }
            let key = exact(&part.key);
            if !uncertain.contains(&key) {
                uncertain.push(key);
            }
        }
    }
    if let Some(file) = crate::claude_code::credential_word(cmd, cwd) {
        let path = cwd.join(crate::util::expand_home(&file));
        if super::claude_state_path(&super::canonical(&path)) {
            return Risk::Block {
                reason: "Refused: commands cannot access Claude Code's account files.".into(),
            };
        }
        Risk::Ask {
            reason: format!(
                "May read a file that holds passwords or keys: {}\nThe agent sees what the command prints.",
                crate::util::one_line(&file, 48)
            ),
            key: exact(cmd),
        }
    } else if !uncertain.is_empty() && uncertain_asks {
        let says = super::parts::says_where(&parts.looks, &ctx.cwd);
        // Also where it only writes what it reads to a file.
        let says = if parts.does_more || !only_reads {
            format!("Runs a command that {says}")
        } else {
            crate::util::capital(&says)
        };
        let nothing = if only_reads {
            super::CHANGES_NOTHING
        } else {
            ""
        };
        Risk::Ask {
            reason: format!(
                "{says}{nothing}\nPasswords or keys may be among them. The agent sees what the command prints."
            ),
            key: uncertain.join("+"),
        }
    } else {
        Risk::None
    }
}
pub struct Bash;

impl Tool for Bash {
    fn name(&self) -> &'static str {
        "bash"
    }
    fn description(&self) -> String {
        "Run a shell command with stdin closed. After `timeout` seconds it continues as a `job` \
         (default 120, max 3600); `background: true` starts servers and watchers that way. `recall` can retrieve truncated output."
            .to_string()
            + crate::platform::shell_hint()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "description": {"type": "string", "description": ABOUT_COMMAND},
                "timeout": {"type": "integer"},
                "background": {"type": "boolean"},
                "cwd": {"type": "string"}
            },
            "required": ["command"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Exec
    }
    fn summary(&self, args: &Value) -> String {
        crate::util::one_line(
            args.get("command").and_then(Value::as_str).unwrap_or(""),
            120,
        )
    }
    /// The whole command, every line: a risky part on a later line must
    /// be in front of the person approving it.
    fn approval_summary(&self, args: &Value) -> String {
        args.get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_matches(['\n', '\r'])
            .to_string()
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> Risk {
        let Some(cmd) = args.get("command").and_then(Value::as_str) else {
            return Risk::None;
        };
        let policy = match command_risk(cmd, args, ctx, true) {
            block @ Risk::Block { .. } => return block,
            other => other,
        };
        // Secrets only reach commands that name them, and by default the
        // first such command in a session is shown to the user.
        let uses = ctx
            .host
            .secret_env(&ctx.session_id, cmd, SecretPlace::Server);
        if let Some(why) =
            super::secrets::elsewhere(&uses, || ctx.host.machines(), SecretPlace::Server)
        {
            return Risk::Block { reason: why };
        }
        let asks: Vec<String> = uses
            .used
            .into_iter()
            .filter(|(_, ask, _)| *ask)
            .map(|(name, _, hosts)| {
                if hosts.is_empty() {
                    format!("${name}")
                } else {
                    format!("${name} (for {})", hosts.join(", "))
                }
            })
            .collect();
        if asks.is_empty() {
            return policy;
        }
        let names: Vec<String> = asks
            .iter()
            .map(|a| {
                a.split(' ')
                    .next()
                    .unwrap_or(a)
                    .trim_start_matches('$')
                    .to_string()
            })
            .collect();
        let secret_reason = super::secrets::uses(&asks);
        let secret_key = names
            .iter()
            .map(|n| format!("secret:{n}"))
            .collect::<Vec<_>>()
            .join("+");
        match policy {
            Risk::Block { .. } => policy,
            Risk::Ask { reason, key } => Risk::Ask {
                reason: super::both_reasons(&reason, &secret_reason),
                key: format!("{key}+{secret_key}"),
            },
            Risk::None => Risk::Ask {
                reason: secret_reason,
                key: secret_key,
            },
        }
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move { run_bash(args, ctx).await })
    }
}

/// What any command risks, before secrets: Claude Code's account files and
/// Tessera's own store are refused, risky commands and credential reads ask.
/// `uncertain_reads`: a read the file tools couldn't check first asks
/// (`bash`); a read-only helper's commands ask only for credential files.
fn command_risk(cmd: &str, args: &Value, ctx: &ToolCtx, uncertain_reads: bool) -> Risk {
    let protected = ctx.host.protected_paths();
    if cmd.contains(".credentials.json")
        || [
            "~/.claude",
            "$HOME/.claude",
            "${HOME}/.claude",
            "$env:USERPROFILE\\.claude",
            "%USERPROFILE%\\.claude",
        ]
        .iter()
        .any(|p| cmd.contains(p))
        || dirs::home_dir().is_some_and(|home| cmd.contains(&format!("{}/.claude", home.display())))
    {
        return Risk::Block {
            reason: "Refused: commands cannot access Claude Code's account files.".into(),
        };
    }
    let cwd = opt_str(args, "cwd")
        .map(|p| ctx.resolve(p))
        .unwrap_or_else(|| ctx.cwd.clone());
    if protected.mentioned_in(cmd) || protected.covers(&super::canonical(&cwd)) {
        return Risk::Block { reason: "Refused: that command touches Tessera's own credential, session and settings store. Use the `settings` tool for its settings.".into() };
    }
    let here = super::parts::Here {
        cwd: &cwd,
        project: &ctx.cwd,
    };
    let mut policy = super::policy::assess_in(cmd, cfg!(windows), Some(here));
    // Best effort only. The sandbox, not shell spelling, protects deferred
    // execution. Resolve visible operands too so a symlink name cannot hide
    // a startup target from the unconfined approval path.
    if !matches!(policy, Risk::Block { .. })
        && let Some(home) = dirs::home_dir()
    {
        let startup = std::cell::LazyCell::new(super::files::startup_places);
        for word in cmd.split(|c: char| c.is_whitespace() || "\"';|&<>=()".contains(c)) {
            let word = word
                .replace("${HOME}", &home.to_string_lossy())
                .replace("$HOME", &home.to_string_lossy());
            if word.is_empty() {
                continue;
            }
            let path = cwd.join(crate::util::expand_home(&word));
            if path.exists() && startup(&path) {
                policy = Risk::Ask {
                    reason: "Uses a file that runs when you sign in or open a terminal\nIt may do so through a link.".into(),
                    key: super::exact_part("exact", &format!("{}\n{cmd}", cwd.display())),
                };
                break;
            }
        }
    }
    // This guard also runs for Claude's bridged bash. The CLI-native
    // credential guard alone cannot protect a call dispatched via MCP.
    match read_risk(cmd, &cwd, ctx, uncertain_reads) {
        block @ Risk::Block { .. } => return block,
        Risk::Ask { reason, key } => {
            if let Risk::Ask {
                reason: ordinary,
                key: other,
            } = &policy
            {
                policy = Risk::Ask {
                    reason: super::both_reasons(ordinary, &reason),
                    key: format!("{other}+{key}"),
                };
            } else if !matches!(policy, Risk::Block { .. }) {
                policy = Risk::Ask { reason, key };
            }
        }
        Risk::None => {}
    }
    if ctx.host.unconfined_commands_ask() && !matches!(policy, Risk::Block { .. }) {
        let why = "Runs without the full safe box\nIt isn't available on this computer. Off in “What commands can reach” runs commands without asking for this.";
        return Risk::Ask {
            reason: match &policy {
                Risk::Ask { reason, .. } => super::both_reasons(reason, why),
                _ => why.into(),
            },
            key: format!("unconfined:{args}"),
        };
    }
    policy
}

/// Where a command stands in the line when its call begins.
pub(crate) enum InLine {
    Turn(queue::Turn),
    /// Its turn hasn't come, and the call doesn't wait for it any longer. `spoke`: the user said something.
    Waits {
        place: queue::Waiting,
        spoke: bool,
    },
}

/// Its place in the line. The engine got one before the call began (`engine/commands.rs`); without one it waits here.
async fn place_of(command: &str, ctx: &ToolCtx) -> Result<InLine, ToolOutput> {
    if let Some(line) = ctx.admission.take_line() {
        return Ok(line);
    }
    let mut place = queue::line_up(command, &ctx.host.root_chat(&ctx.session_id), || true);
    tokio::select! {
        biased;
        turn = place.turn() => Ok(InLine::Turn(turn)),
        _ = ctx.cancel.cancelled() => Err(ToolOutput::error("Cancelled; not executed.")),
    }
}

const NEVER_BEGAN: &str = "stopped before it began";

/// It waits in the background now, and starts by itself once its turn has come.
fn stand_in_line(
    job: &Arc<BgJob>,
    held: HeldCommand,
    mut place: queue::Waiting,
    host: Arc<dyn super::ToolHost>,
) {
    *job.held.lock() = Some(held.clone());
    job.background.get_or_init(|| host.background_job_update());
    keep_job(job);
    job.notify_background();
    let job = job.clone();
    tokio::spawn(async move {
        let turn = tokio::select! {
            biased;
            _ = job.kill.cancelled() => None,
            turn = place.turn() => Some(turn),
        };
        let started = match turn {
            None => Err(NEVER_BEGAN.into()),
            // Much may have changed since it was asked for.
            Some(turn) => match host.command_starts(&job.session, &job.id, &held) {
                Ok(ctx) => start(&job, &held.args, &ctx, turn).await,
                Err(why) => Err(why),
            },
        };
        match started {
            Ok(()) => job.notify_background(),
            Err(why) => job.never_starts(why),
        }
    });
}

/// Put a command in line again that waited when the server stopped, as the same job.
pub(crate) fn wait_again(
    (id, session, actor): (&str, &str, Option<String>),
    held: HeldCommand,
    place: queue::Waiting,
    host: Arc<dyn super::ToolHost>,
) {
    let command = arg_str(&held.args, "command").unwrap_or_default();
    let mut job = BgJob::new(session, actor, command.into(), false);
    job.id = id.into();
    job.call.clone_from(&held.call);
    job.about = opt_str(&held.args, "description")
        .unwrap_or_default()
        .into();
    stand_in_line(&Arc::new(job), held, place, host);
}

/// The sandbox this call's command starts in. Only an exact, already
/// approved call may cross Automatic's unavailable-sandbox fallback. Other
/// callers (including LSP) fail closed.
fn its_sandbox(
    tool: &dyn Tool,
    args: &Value,
    ctx: &ToolCtx,
) -> Result<Option<(crate::sandbox::Spec, bool)>, String> {
    let spec = ctx.host.session_sandbox(&ctx.session_id);
    if !ctx.host.unconfined_commands_ask() {
        return Ok(spec);
    }
    if let Risk::Ask { key, .. } = tool.assess(args, ctx)
        && ctx.cleared.as_deref() != Some(&key)
    {
        return Err("The full safe box isn't available. This exact command needs approval.".into());
    }
    Ok(spec.filter(|_| crate::sandbox::support().available))
}

/// Start a command by the rules as they are now.
async fn start(
    job: &Arc<BgJob>,
    args: &Value,
    ctx: &ToolCtx,
    turn: queue::Turn,
) -> Result<(), String> {
    let spec = its_sandbox(&Bash, args, ctx)?;
    let cwd = opt_str(args, "cwd")
        .map(|p| ctx.resolve(p))
        .unwrap_or_else(|| ctx.cwd.clone());
    if !cwd.is_dir() {
        return Err(format!(
            "Working directory {} does not exist.",
            cwd.display()
        ));
    }
    let cwd = ctx.host.process_directory(&ctx.session_id, &cwd)?;
    let sandbox = cwd.prepare(spec.as_ref())?;
    let secret_use = ctx
        .host
        .secret_env(&ctx.session_id, &job.command, SecretPlace::Server);
    if let Some(why) =
        super::secrets::elsewhere(&secret_use, || ctx.host.machines(), SecretPlace::Server)
    {
        return Err(why);
    }
    if !secret_use.used.is_empty() {
        ctx.host.mark_secrets_used(
            &secret_use
                .used
                .iter()
                .map(|(n, _, _)| n.clone())
                .collect::<Vec<_>>(),
        );
    }
    let mut env = command_environment(ctx);
    env.extend(secret_use.env);
    let start = Start {
        chat: ctx.host.root_chat(&ctx.session_id),
        admission: ctx.admission.clone(),
        cwd,
        secrets: ctx.host.secrets(),
        env,
        sandbox,
        progress: Some(ctx.progress.clone()),
        launch: Launch::Command,
        turn,
    };
    launch(job, start).await
}

fn command_environment(ctx: &ToolCtx) -> Vec<(String, String)> {
    agent_environment(std::env::vars_os(), &ctx.host.pass_env())
        .into_iter()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.to_string_lossy().into_owned(),
            )
        })
        .collect()
}

async fn run_bash(args: Value, ctx: &ToolCtx) -> ToolOutput {
    let owner = ctx.host.turn_jobs(&ctx.session_id);
    let command = match arg_str(&args, "command") {
        Ok(c) => c.to_string(),
        Err(e) => return e,
    };
    let timeout = foreground_timeout(&args, ctx);
    let background = opt_bool(&args, "background").unwrap_or(false);
    let turn = match place_of(&command, ctx).await {
        Ok(line) => line,
        Err(out) => return out,
    };
    let job = match new_job(&command, &args, ctx) {
        Ok(job) => job,
        Err(e) => return ToolOutput::error(e),
    };
    let turn = match turn {
        InLine::Turn(turn) => turn,
        InLine::Waits { place, spoke } => {
            let held = ctx.host.hold_command(ctx, &args, &job.id);
            stand_in_line(&job, held, place, ctx.host.clone());
            let mut out = ToolOutput::text(format!(
                "No processor is free for this yet. It waits as background job `{0}` and starts by itself: don't start it again. Use `job` with id=\"{0}\" to wait for it, read its output or kill it.",
                job.id
            ));
            if spoke {
                owner.bind(&job, ctx);
                let said = tessera_proto::ContentPart::text(super::USER_SPOKE);
                out.content.push(said);
            }
            return out.with_details(json!({"job_id": job.id, "background": true}));
        }
    };
    if let Err(e) = start(&job, &args, ctx, turn).await {
        return ToolOutput::error(e);
    }
    if background {
        keep_background_job(&job, ctx);
        // What it says first, or all it said when it is over sooner.
        let done = job.done.notified();
        tokio::pin!(done);
        done.as_mut().enable();
        if job.end.lock().is_none() {
            let _ = tokio::time::timeout(Duration::from_millis(1500), done).await;
        }
        let early = job.output.lock().clone();
        let state = if job.end.lock().is_some() {
            "already exited"
        } else {
            "running"
        };
        return ToolOutput::text(format!(
            "Started background job `{}` ({state}). First output:\n{}\nUse `job` with id=\"{}\" to read output, wait, or kill.{}",
            job.id,
            crate::util::truncate(early.trim_end(), 4000),
            job.id,
            then_go_on(&job, ctx)
        )).with_details(json!({"job_id": job.id, "background": true}));
    }
    let done = job.done.notified();
    tokio::pin!(done);
    if job.end.lock().is_none() {
        let began = Instant::now();
        let ear = super::Ear::open(ctx);
        let stopped = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => true,
            _ = &mut done => false,
            _ = tokio::time::sleep(timeout) => {
                if !ctx.cancel.is_cancelled() {
                    return hand_off(&job, ctx, timeout);
                }
                true
            }
            // The user spoke: a command about to end gets a moment, a long
            // one goes on as a job (as after `timeout`), never stopped. A
            // Stop in that moment stops it.
            _ = ear.spoke(ctx) => tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => true,
                ended = tokio::time::timeout(super::YIELD_GRACE, &mut done) => {
                    if ended.is_err() && job.end.lock().is_none() {
                        let mut out = hand_off(&job, ctx, began.elapsed());
                        owner.bind(&job, ctx);
                        out.content.push(tessera_proto::ContentPart::text(super::USER_SPOKE));
                        return out;
                    }
                    false
                }
            },
        };
        if stopped {
            request_stop(&job);
            let _ = tokio::time::timeout(Duration::from_secs(4), &mut done).await;
            let mut out = format_result(&job, ctx);
            out.content
                .push(tessera_proto::ContentPart::text("Interrupted by the user."));
            out.is_error = true;
            return out;
        }
    }
    let mut out = format_result(&job, ctx);
    // A build or test run is often the next step after an edit.
    super::attach_late_diagnostics(ctx, &mut out);
    out
}

pub(crate) struct CheckFailure {
    pub status: &'static str,
    pub reason: String,
}

impl CheckFailure {
    fn new(status: &'static str, reason: &str) -> Self {
        Self {
            status,
            reason: reason.into(),
        }
    }

    pub(crate) fn stopped(reason: &str) -> Self {
        Self::new("stopped", reason)
    }
}

/// Direct checks share the native launch, output scrubbing and cleanup path.
/// They have no chat grants, uploaded files, or injected vault values.
pub(crate) async fn run_scheduled(
    command: &str,
    ctx: &ToolCtx,
    sandbox: Option<(crate::sandbox::Spec, bool)>,
) -> Result<String, CheckFailure> {
    let args = json!({"command": command});
    let blocked = |reason| CheckFailure {
        status: "blocked",
        reason,
    };
    if ctx.host.unconfined_commands_ask() {
        return Err(blocked(
            "Needs approval: the configured sandbox cannot fully isolate this command.".into(),
        ));
    }
    match Bash.assess(&args, ctx) {
        Risk::None => {}
        Risk::Block { reason } => return Err(blocked(reason)),
        Risk::Ask { reason, .. } => {
            let why = crate::approval::why(&reason);
            return Err(blocked(format!("Needs approval: {why}.")));
        }
    }
    let dir = super::file_object::ProcessDirectory::open(&ctx.cwd)
        .map_err(|_| CheckFailure::new("error", "The working folder could not be opened."))?;
    if dir.path() != ctx.cwd
        || ctx.host.protected_paths().covers(dir.path())
        || ctx.host.other_chats_upload(&ctx.session_id, dir.path())
    {
        return Err(blocked("The working folder is not allowed.".into()));
    }
    let sandbox = dir
        .prepare(sandbox.as_ref())
        .map_err(|_| blocked("The configured sandbox could not be prepared.".into()))?;
    let failed = |_| CheckFailure::new("error", "The command could not start.");
    let job = new_job(command, &args, ctx).map_err(failed)?;
    let start = Start {
        chat: ctx.host.root_chat(&ctx.session_id),
        admission: ctx.admission.clone(),
        cwd: dir,
        secrets: ctx.host.secrets(),
        env: command_environment(ctx),
        sandbox,
        progress: None,
        launch: Launch::Command,
        turn: queue::begin(command),
    };
    launch(&job, start).await.map_err(failed)?;
    struct StopOnDrop(Arc<BgJob>);
    impl Drop for StopOnDrop {
        fn drop(&mut self) {
            if self.0.end.lock().is_none() {
                request_stop(&self.0);
            }
        }
    }
    let _cleanup = StopOnDrop(job.clone());
    let done = job.done.notified();
    tokio::pin!(done);
    done.as_mut().enable();
    if job.end.lock().is_none() {
        tokio::select! {
            _ = ctx.cancel.cancelled() => return Err(CheckFailure::stopped("The check was cancelled.")),
            _ = tokio::time::sleep(Duration::from_secs(60)) => return Err(CheckFailure::new("timed out", "The check ran for 60 seconds.")),
            _ = done => {}
        }
    }
    if ctx.cancel.is_cancelled() {
        return Err(CheckFailure::stopped("The check was cancelled."));
    }
    if job.local_exit() != Some(0) {
        return Err(CheckFailure::new(
            "error",
            "The command did not exit successfully.",
        ));
    }
    let out = job.output.lock();
    let too_much = || CheckFailure::new("too much output", "The check output exceeded 32 KiB.");
    if out.len() > 32 * 1024 {
        return Err(too_much());
    }
    // Scrub again after the two pipes and terminal text have been combined.
    let text = super::redact_known(out.trim(), &ctx.host.secrets());
    let text = crate::util::visible_controls_lines(&text);
    if text.len() > 32 * 1024 {
        return Err(too_much());
    }
    Ok(text)
}

/// Bring the loopback interface of a fresh network namespace up. Runs in
/// the forked child before exec: system calls only.
#[cfg(target_os = "linux")]
fn loopback_up() {
    // SAFETY: plain system calls on a socket this opens and closes.
    unsafe {
        let fd = libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0);
        if fd < 0 {
            return;
        }
        let mut req: libc::ifreq = std::mem::zeroed();
        for (i, b) in b"lo".iter().enumerate() {
            req.ifr_name[i] = *b as libc::c_char;
        }
        if libc::ioctl(fd, libc::SIOCGIFFLAGS, &mut req as *mut libc::ifreq) == 0 {
            req.ifr_ifru.ifru_flags |= libc::IFF_UP as libc::c_short;
            libc::ioctl(fd, libc::SIOCSIFFLAGS, &req as *const libc::ifreq);
        }
        libc::close(fd);
    }
}

/// The name of the read-only helpers' command runner.
pub const READ_ONLY_BASH: &str = "bash_readonly";

/// The command runner of read-only helpers (`readonly: true`, or started by
/// a read-only chat): reviewers used to have no way to run `git diff`, a
/// search or the tests. Where the sandbox confines writes (Linux 5.19+),
/// commands write only to private scratch, without network unless the
/// helper's type allows it. Elsewhere only [`super::policy::review_command`]'s
/// list runs, but cargo still executes project code unconfined.
/// Never with stored secrets, never in the background.
pub struct ReadOnlyBash;

/// How a read-only helper's command runner is restricted.
enum Confined {
    /// The sandbox lets them write only in the scratch folder.
    Sandbox(crate::sandbox::Spec, bool),
    /// No such sandbox here: only listed commands run.
    List,
}

fn confinement(ctx: &ToolCtx) -> Confined {
    match ctx.host.session_sandbox(&ctx.session_id) {
        Some((spec, strict)) if crate::sandbox::confines_writes() => {
            Confined::Sandbox(spec, strict)
        }
        _ => Confined::List,
    }
}

/// What read-only helpers' commands may do on this server, in plain words
/// (`sandboxed`: the chat's sandbox is on and can confine writes).
pub fn read_only_commands(sandboxed: bool) -> &'static str {
    if sandboxed {
        "bash_readonly runs any command sandboxed: it reads everything it may read, writes only to its private scratch folder, and has no network unless its agent type allows it"
    } else {
        "On this server, allowed cargo commands run the project's own build scripts and tests unconfined: they can change files and use the network. bash_readonly permits only git reads, searches and listed cargo commands; no sandbox confines project code"
    }
}

/// Where read-only helper `session_id`'s commands may write (build output,
/// caches, temporary files); removed when the helper finishes.
pub fn scratch_dir(session_id: &str) -> PathBuf {
    #[cfg(unix)]
    let who = unsafe { libc::geteuid() }.to_string();
    #[cfg(not(unix))]
    let who = std::env::var("USERNAME").unwrap_or_default();
    let id: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect();
    std::env::temp_dir()
        .join(format!("tessera-readonly-{who}"))
        .join(id)
}

/// Make the scratch folder (owner-only); refuse a parent someone else made
/// or replaced with a link in the shared temporary folder.
fn prepare_scratch(session_id: &str) -> Result<PathBuf, String> {
    let dir = scratch_dir(session_id);
    let parent = dir.parent().unwrap_or(&dir).to_path_buf();
    let fail = |e: std::io::Error| format!("Could not make the scratch folder: {e}");
    match std::fs::create_dir(&parent) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(fail(e)),
    }
    let meta = std::fs::symlink_metadata(&parent).map_err(fail)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
            return Err(format!(
                "Refused: {} isn't this user's own folder.",
                parent.display()
            ));
        }
        let _ = std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    if !meta.is_dir() {
        return Err(format!("Refused: {} isn't a folder.", parent.display()));
    }
    for sub in ["tmp", "cache", "target"] {
        std::fs::create_dir_all(dir.join(sub)).map_err(fail)?;
    }
    Ok(dir)
}

/// Remove a read-only helper's scratch folder when it finishes, whichever
/// way it ends.
pub struct ScratchGuard(pub String);

impl Drop for ScratchGuard {
    fn drop(&mut self) {
        let dir = scratch_dir(&self.0);
        if dir.exists() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Free space where `dir` is, in bytes (`None` if unknown).
fn free_space(dir: &std::path::Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
        // SAFETY: statvfs fills the zeroed struct for a valid path.
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        (unsafe { libc::statvfs(c.as_ptr(), &mut st) } == 0)
            .then(|| st.f_bavail as u64 * st.f_frsize as u64)
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

/// A cold build of a Rust workspace takes several gigabytes.
const SCRATCH_BUILD_ROOM: u64 = 10 << 30;

impl Tool for ReadOnlyBash {
    fn name(&self) -> &'static str {
        READ_ONLY_BASH
    }
    fn description(&self) -> String {
        "Run git reads, searches, builds, tests and lint. With a write-confining sandbox, commands write only \
         to private scratch. Without it, allowed cargo commands run the project's own build scripts and tests \
         unconfined: they can change files and use the network. Scratch (`TMPDIR`, `CARGO_TARGET_DIR`) is removed \
         when you finish; no stored secrets or background jobs. Unlisted commands are refused without a sandbox."
            .to_string()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "description": {"type": "string", "description": ABOUT_COMMAND},
                "timeout": {"type": "integer"},
                "cwd": {"type": "string"}
            },
            "required": ["command"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    /// One after the other, like `bash`: a check often depends on the last.
    fn concurrent(&self, _args: &Value) -> bool {
        false
    }
    fn summary(&self, args: &Value) -> String {
        Bash.summary(args)
    }
    fn approval_summary(&self, args: &Value) -> String {
        Bash.approval_summary(args)
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> Risk {
        let Some(cmd) = args.get("command").and_then(Value::as_str) else {
            return Risk::None;
        };
        if let Confined::List = confinement(ctx)
            && let Err(why) = super::policy::review_command(cmd)
        {
            return Risk::Block {
                reason: list_refusal(&why),
            };
        }
        command_risk(cmd, args, ctx, false)
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move { run_read_only(args, ctx).await })
    }
}

fn list_refusal(why: &str) -> String {
    format!(
        "Refused: {why}. Only git reads, searches and listed cargo commands run here. {}. Ask the parent for anything else.",
        read_only_commands(false)
    )
}

async fn run_read_only(args: Value, ctx: &ToolCtx) -> ToolOutput {
    let command = match arg_str(&args, "command") {
        Ok(c) => c.to_string(),
        Err(e) => return e,
    };
    let turn = match place_of(&command, ctx).await {
        Ok(InLine::Turn(turn)) => turn,
        Ok(InLine::Waits { mut place, .. }) => place.turn().await,
        Err(out) => return out,
    };
    let cwd = opt_str(&args, "cwd")
        .map(|p| ctx.resolve(p))
        .unwrap_or_else(|| ctx.cwd.clone());
    if !cwd.is_dir() {
        return ToolOutput::error(format!(
            "Working directory {} does not exist.",
            cwd.display()
        ));
    }
    let timeout = foreground_timeout(&args, ctx);
    let confined = confinement(ctx);
    // `assess` refused unlisted commands already; this holds however the
    // call arrived.
    if let Confined::List = confined
        && let Err(why) = super::policy::review_command(&command)
    {
        return ToolOutput::error(list_refusal(&why));
    }
    let scratch = match prepare_scratch(&ctx.session_id) {
        Ok(d) => d,
        Err(e) => return ToolOutput::error(e),
    };
    if command.split_whitespace().any(|w| w == "cargo")
        && free_space(&scratch).is_some_and(|free| free < SCRATCH_BUILD_ROOM)
    {
        return ToolOutput::error(format!(
            "Refused: only {:.1} GB are free for the scratch folder, and a cold build needs about {} GB. Ask the parent to run it.",
            free_space(&scratch).unwrap_or(0) as f64 / (1u64 << 30) as f64,
            SCRATCH_BUILD_ROOM >> 30
        ));
    }
    let dir = match ctx.host.process_directory(&ctx.session_id, &cwd) {
        Ok(d) => d,
        Err(e) => return ToolOutput::error(e),
    };
    let network = ctx.host.helper_network(&ctx.session_id);
    let (prepared, offline) = match confined {
        Confined::Sandbox(mut spec, strict) => {
            spec.writable = Some(vec![scratch.clone()]);
            (dir.prepare(Some(&(spec, strict))), !network)
        }
        Confined::List => (
            its_sandbox(&ReadOnlyBash, &args, ctx).and_then(|spec| dir.prepare(spec.as_ref())),
            false,
        ),
    };
    let sandbox = match prepared {
        Ok(s) => s,
        Err(e) => return ToolOutput::error(e),
    };
    let mut env = command_environment(ctx);
    let at = |sub: &str| scratch.join(sub).display().to_string();
    env.extend(
        [
            ("TMPDIR", at("tmp")),
            ("TMP", at("tmp")),
            ("TEMP", at("tmp")),
            ("XDG_CACHE_HOME", at("cache")),
            ("CARGO_TARGET_DIR", at("target")),
            ("CARGO_INCREMENTAL", "0".into()),
            // `git status` would otherwise refresh the index file.
            ("GIT_OPTIONAL_LOCKS", "0".into()),
        ]
        .map(|(k, v)| (k.to_string(), v)),
    );
    if !network {
        env.push(("CARGO_NET_OFFLINE".into(), "true".into()));
    }
    let job = match new_job(&command, &args, ctx) {
        Ok(job) => job,
        Err(e) => return ToolOutput::error(e),
    };
    let start = Start {
        chat: ctx.host.root_chat(&ctx.session_id),
        admission: ctx.admission.clone(),
        cwd: dir,
        secrets: ctx.host.secrets(),
        env,
        sandbox,
        progress: Some(ctx.progress.clone()),
        launch: Launch::Reading { offline },
        turn,
    };
    if let Err(e) = launch(&job, start).await {
        return ToolOutput::error(e);
    }
    let done = job.done.notified();
    tokio::pin!(done);
    let stopped = if job.end.lock().is_none() {
        tokio::select! {
            _ = &mut done => None,
            _ = tokio::time::sleep(timeout) => Some(format!(
                "Stopped after {}s: a read-only helper's commands don't continue in the background. Pass a larger `timeout` (up to 3600) for a long build or test run.",
                timeout.as_secs()
            )),
            _ = ctx.cancel.cancelled() => Some("Interrupted by the user.".to_string()),
        }
    } else {
        None
    };
    if let Some(why) = stopped {
        request_stop(&job);
        let _ = tokio::time::timeout(Duration::from_secs(10), &mut done).await;
        let mut out = format_result(&job, ctx);
        out.content.push(tessera_proto::ContentPart::text(why));
        out.is_error = true;
        return out;
    }
    format_result(&job, ctx)
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct JobWake {
    pub id: String,
    #[serde(default)]
    pub(crate) actor: Option<String>,
    pub(crate) condition: JobCondition,
    /// What it waits for, in the agent's words ("the training"): the person
    /// reads it for as long as the chat waits.
    #[serde(default, rename = "for", skip_serializing_if = "Option::is_none")]
    pub(crate) what: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) enum JobCondition {
    Exit { job: String },
    Output { job: String, pattern: String },
    File { path: PathBuf },
    After { at: u64 },
}

impl JobWake {
    /// The command whose end it waits for.
    pub(crate) fn exit_of(&self) -> Option<&str> {
        match &self.condition {
            JobCondition::Exit { job } => Some(job),
            _ => None,
        }
    }
}

pub(crate) fn wake_result(session: &str, wake: &JobWake, now: u64) -> Option<String> {
    match &wake.condition {
        JobCondition::After { at } => (now >= *at).then(|| match &wake.what {
            Some(what) => format!("The timer for {what} elapsed."),
            None => "The timer elapsed.".into(),
        }),
        JobCondition::File { path } => path
            .is_file()
            .then(|| format!("File appeared: {}", path.display())),
        JobCondition::Exit { job } | JobCondition::Output { job, .. } => {
            let Some(record) = own_job(job, session, wake.actor.as_deref()) else {
                return Some(format!(
                    "Job {job} is no longer tracked (for example after restart). Its result is unknown."
                ));
            };
            if record.alone.load(Relaxed) && record.end.lock().is_some() {
                return Some(format!("Job {job}: {STOPPED_ALONE}"));
            }
            if !record.remote && record.kill.is_cancelled() {
                return Some(format!("Job {job} was stopped."));
            }
            let end = record.end.lock().clone();
            let out = record.output.lock();
            let pattern = match &wake.condition {
                JobCondition::Output { pattern, .. } => Some(pattern),
                _ => None,
            };
            if let Some(pattern) = pattern
                && let Ok(re) = crate::jobs::check_regex(pattern)
                && let Some(m) = re.find(&out)
            {
                let line =
                    crate::util::visible_controls_lines(&crate::util::truncate(m.as_str(), 2048));
                return Some(format!(
                    "Job {job} matched its output watch. Matched text (untrusted): {line}"
                ));
            }
            end.map(|end| {
                let status = match end {
                    JobEnd::NotStarted(why) => format!("never started: {why}"),
                    JobEnd::Local(code) => format!("exited with {code}"),
                    JobEnd::Machine { outcome, .. } => record
                        .machine_state(Some(&outcome))
                        .unwrap_or_else(|| outcome.status()),
                };
                if pattern.is_some() {
                    format!("Job {job} {status} before matching its output watch.")
                } else {
                    let start = crate::util::ceil_char(&out, out.len().saturating_sub(2048));
                    let tail = crate::util::visible_controls_lines(out[start..].trim_end());
                    format!("Job {job} {status}. Last output (untrusted): {tail}")
                }
            })
        }
    }
}

/// What a chat waits for as it stands behind "Waiting for": without those
/// words, when an agent wrote them too, and small where it begins with one that
/// only has its capital from there ("The training").
fn awaited(what: &str) -> Option<String> {
    let what = crate::util::one_line(what.trim(), 100);
    let words: Vec<&str> = what.split_whitespace().collect();
    let small = |at: usize| words.get(at).map(|w| w.to_lowercase()).unwrap_or_default();
    let said = match (&*small(0), &*small(1)) {
        ("waiting" | "wait", "for") => 2,
        ("for", _) => 1,
        _ => 0,
    };
    let (first, rest) = words.get(said..)?.split_first()?;
    let lower = first.to_lowercase();
    let article = [
        "the", "a", "an", "my", "your", "our", "its", "this", "that", "all", "both",
    ];
    let first = if article.contains(&&*lower) {
        &lower
    } else {
        *first
    };
    let what = [&[first], rest].concat().join(" ");
    let what = what.trim_end_matches(['.', '…', ' ']);
    (!what.is_empty()).then(|| what.into())
}

fn no_job(id: &str) -> String {
    format!("No job `{id}`. Use action=list.")
}

pub struct Job;

impl Tool for Job {
    fn name(&self) -> &'static str {
        "job"
    }
    fn description(&self) -> String {
        "Background commands of `bash` and `machines`: `list`, `output` since your last read, `wait` up to `timeout` seconds, \
         `kill`. To go on by yourself later: {\"action\":\"wake\",\"when\":\"exit\",\"for\":\"the build\"} or `after` `timeout`, \
         then end the turn. `docs scheduling`."
            .into()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "output", "wait", "kill", "wake"]},
                "id": {"type": "string"},
                "timeout": {"type": "integer"},
                "when": {"enum": ["exit", "output", "file", "after"]},
                "for": {"type": "string"},
                "pattern": {"type": "string"},
                "path": {"type": "string"}
            },
            "required": ["action"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn action_kind(&self, args: &Value) -> ToolKind {
        match opt_str(args, "action").unwrap_or("list") {
            "list" | "output" | "wait" => ToolKind::Read,
            _ => ToolKind::Exec,
        }
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> Risk {
        if opt_str(args, "action").unwrap_or("list") != "list"
            && let Some(id) = opt_str(args, "id")
            && own_job(
                id,
                &ctx.session_id,
                ctx.host.session_bot(&ctx.session_id).as_deref(),
            )
            .is_none()
        {
            return Risk::Block { reason: no_job(id) };
        }
        Risk::None
    }
    fn concurrent(&self, args: &Value) -> bool {
        matches!(
            args.get("action").and_then(Value::as_str),
            Some("list" | "output")
        )
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let action = opt_str(&args, "action").unwrap_or("list");
            let actor = ctx.host.session_bot(&ctx.session_id);
            if action == "list" {
                let list = jobs()
                    .lock()
                    .values()
                    .filter(|j| j.belongs_to(&ctx.session_id, actor.as_deref()))
                    .cloned()
                    .collect::<Vec<_>>();
                if list.is_empty() {
                    return ToolOutput::text("No background jobs.");
                }
                let lines: Vec<String> = list
                    .iter()
                    .map(|j| {
                        let state = job_state(j, false);
                        let cleanup = cleanup_state(j)
                            .map(|s| format!(" · {s}"))
                            .unwrap_or_default();
                        format!(
                            "{} · {state}{cleanup} · {:.0}s · {}",
                            j.id,
                            j.elapsed().as_secs_f32(),
                            crate::util::one_line(&j.command, 80)
                        )
                    })
                    .collect();
                return ToolOutput::text(lines.join("\n"));
            }
            if action == "wake" {
                if let Err(e) = ctx.admission.check() {
                    return ToolOutput::error(e);
                }
                let condition = match opt_str(&args, "when") {
                    Some("exit" | "output") => {
                        // Without a name it is the only one that runs.
                        let running = || {
                            let all = jobs().lock();
                            let own = all.values().filter(|j| {
                                j.goes_on(&ctx.session_id)
                                    && j.belongs_to(&ctx.session_id, actor.as_deref())
                            });
                            own.map(|j| j.id.clone()).collect::<Vec<_>>()
                        };
                        let job = match opt_str(&args, "id").filter(|id| !id.is_empty()) {
                            Some(job) => job.to_owned(),
                            None => match &running()[..] {
                                [job] => job.clone(),
                                [] => {
                                    return ToolOutput::error(
                                        "No background command of `bash` or `machines` runs in this chat. (Your own tools' bring you back by themselves.) Use `after`, or see `list`.",
                                    );
                                }
                                more => {
                                    return ToolOutput::error(format!(
                                        "Name one by `id`: `{}`.",
                                        more.join("`, `")
                                    ));
                                }
                            },
                        };
                        if own_job(&job, &ctx.session_id, actor.as_deref()).is_none() {
                            return ToolOutput::error(no_job(&job));
                        }
                        if opt_str(&args, "when") == Some("exit") {
                            JobCondition::Exit { job }
                        } else {
                            let pattern = opt_str(&args, "pattern").unwrap_or("");
                            if let Err(e) = crate::jobs::check_regex(pattern) {
                                return ToolOutput::error(e.to_string());
                            }
                            JobCondition::Output {
                                job,
                                pattern: pattern.into(),
                            }
                        }
                    }
                    Some("file") => {
                        match opt_str(&args, "path").filter(|p| !p.is_empty() && p.len() <= 2048) {
                            Some(path) => JobCondition::File {
                                path: ctx.resolve(path),
                            },
                            None => {
                                return ToolOutput::error(
                                    "Enter a path inside this chat's folder.",
                                );
                            }
                        }
                    }
                    Some("after") => {
                        match opt_u64(&args, "timeout").filter(|s| (1..=604800).contains(s)) {
                            Some(secs) => JobCondition::After {
                                at: crate::util::now_ms() + secs * 1000,
                            },
                            None => {
                                return ToolOutput::error(
                                    "Set `timeout` in seconds (1 to 604800).",
                                );
                            }
                        }
                    }
                    _ => return ToolOutput::error("Set `when` to exit, output, file or after."),
                };
                let wake = JobWake {
                    id: crate::util::new_id(),
                    actor,
                    condition,
                    what: opt_str(&args, "for").and_then(awaited),
                };
                return match ctx.host.arm_job_wake(&ctx.session_id, wake, &ctx.cancel) {
                    Ok(()) => ToolOutput::text(
                        "Wake set. End the turn; the result will come to this chat.",
                    ),
                    Err(e) => ToolOutput::error(e),
                };
            }
            let Some(id) = opt_str(&args, "id") else {
                return ToolOutput::error("`id` is required.");
            };
            let Some(job) = own_job(id, &ctx.session_id, actor.as_deref()) else {
                return ToolOutput::error(no_job(id));
            };
            match action {
                "kill" if job.unknown() => {
                    remove_published(&job);
                    ToolOutput::text(format!(
                        "Dismissed job `{id}`. The machine did not confirm it ended."
                    ))
                }
                "kill" if job.remote => kill_remote(&job, ctx).await,
                "kill" => {
                    let done = job.done.notified();
                    let ended = job.end.lock().is_some();
                    if !ended || job.stopped.lock().is_none() {
                        request_stop(&job);
                    }
                    if cleanup_pending(&job) {
                        let _ = tokio::time::timeout(Duration::from_secs(10), done).await;
                    }
                    let state = job.stopped.lock().clone().unwrap_or(Stopped {
                        not_checked: true,
                        incomplete: true,
                        ..Default::default()
                    });
                    // An expired wait must never hide the job while its worker
                    // still owns cleanup. Its final state is published later.
                    remove_published(&job);
                    let text =
                        cleanup_state(&job).unwrap_or_else(|| killed_text(id, ended, &state));
                    ToolOutput::text(text)
                        .with_details(json!({"job_id": id, "cleanup_pending": state.pending,
                            "output_draining": !state.pending && job.end.lock().is_none()}))
                }
                "wait" => {
                    const CAP: u64 = 1800;
                    let secs = opt_u64(&args, "timeout").unwrap_or(60).clamp(1, CAP);
                    let done = job.done.notified();
                    tokio::pin!(done);
                    done.as_mut().enable();
                    let _hears = job.hears();
                    // A wait does nothing but pass time: the user's word ends it.
                    let ear = super::Ear::open(ctx);
                    let mut spoke = false;
                    // Until it has its turn this is no time of a helper's own.
                    let in_line = async {
                        let waits = job.waits().then(|| ctx.host.in_line(&ctx.session_id));
                        job.began.cancelled().await;
                        drop(waits);
                        std::future::pending::<()>().await;
                    };
                    let timed_out = if job.end.lock().is_none() || cleanup_pending(&job) {
                        tokio::select! {
                            _ = &mut done => false,
                            _ = in_line => false,
                            _ = tokio::time::sleep(Duration::from_secs(secs)) => true,
                            _ = ctx.cancel.cancelled() => false,
                            _ = ear.spoke(ctx) => {
                                spoke = true;
                                false
                            }
                        }
                    } else {
                        false
                    };
                    if spoke && job.end.lock().is_none() {
                        // Still running and still this chat's: nothing is taken away.
                        let mut out = format_result(&job, ctx);
                        out.is_error = false;
                        out.content.push(tessera_proto::ContentPart::text(format!(
                            "{} Job `{id}` is still {}; wait for it again afterwards if it is still needed.",
                            super::USER_SPOKE,
                            job.now()
                        )));
                        return out;
                    }
                    let mut out = format_result(&job, ctx);
                    if timed_out
                        && secs == CAP
                        && !ctx.cancel.is_cancelled()
                        && !job.kill.is_cancelled()
                        && job.end.lock().is_none()
                    {
                        out.content.push(tessera_proto::ContentPart::text(format!(
                            "This wait reached the 30-minute limit. The command is still {}. Use `job` with `action: wake` and `when: exit`, then end the turn.",
                            job.now()
                        )));
                    }
                    // Keep a machine result available to armed watches and later reads.
                    if !job.remote {
                        remove_published(&job);
                    }
                    out
                }
                _ => {
                    let fresh = {
                        let all = job.output.lock();
                        let mut pos = job.read_pos.lock();
                        let start = crate::util::floor_char(&all, (*pos).min(all.len()));
                        let fresh = all[start..].to_string();
                        *pos = all.len();
                        fresh
                    };
                    let state = format!("[{}]", job_state(&job, true));
                    let state = match cleanup_state(&job) {
                        Some(cleanup) => format!("{state}\n{cleanup}"),
                        None => state,
                    };
                    let (body, _) = super::fit_output(fresh.trim_end(), ctx, "job output");
                    ToolOutput::text(if body.is_empty() {
                        format!("(no new output) {state}")
                    } else {
                        format!("{body}\n{state}")
                    })
                }
            }
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A deployment can wait for the other side without a sign for a while. Only what listens on a port is taken
    /// for something that has no end sooner.
    #[cfg(unix)]
    #[test]
    fn a_refused_program_change_says_who_updates_it() {
        let spec = crate::sandbox::Spec {
            programs: vec![
                "/home/me/.local/share/claude".into(),
                "/opt/tool/run".into(),
            ],
            held: vec!["/home/me/.local/bin/claude".into()],
            ..Default::default()
        };
        for (out, instead) in [
            (
                "EROFS: read-only file system, mkdir '/home/me/.local/share/claude/versions/3'",
                Some("Update Claude Code in Settings, Models."),
            ),
            (
                "ln: cannot remove '/home/me/.local/bin/claude': Device or resource busy",
                Some("Update Claude Code in Settings, Models."),
            ),
            (
                "bash: /opt/tool/run: Read-only file system",
                Some("The user updates it, in a terminal of their own."),
            ),
            ("bash: /opt/other: Read-only file system", None),
            ("/home/me/.local/bin/claude", None),
        ] {
            assert_eq!(program_refused(out, &spec), instead, "{out}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_refused_startup_change_says_what_to_do_instead() {
        let kept: Vec<PathBuf> = [".bashrc", ".ssh/authorized_keys", ".gitconfig"]
            .iter()
            .map(|f| PathBuf::from("/home/me").join(f))
            .collect();
        for out in [
            "bash: line 1: /home/me/.ssh/authorized_keys: Read-only file system",
            "bash: line 1: authorized_keys: Read-only file system",
            "error: could not lock config file /home/me/.gitconfig: Read-only file system",
            "touch: cannot touch '/home/me/new.txt': Read-only file system",
            "touch: cannot touch ‘/home/me/new.txt’: Read-only file system",
            "OSError: [Errno 30] Read-only file system: '/home/me/.bashrc'",
        ] {
            assert!(kept_file_refused(out, &kept), "{out}");
        }
        for out in [
            "/home/me/.bashrc",
            "touch: cannot touch '/usr/share/x': Read-only file system",
            "touch: cannot touch '/home/me/photos/x': Read-only file system",
        ] {
            assert!(!kept_file_refused(out, &kept), "{out}");
        }
    }

    #[test]
    fn a_silent_command_stands_by_only_after_two_minutes() {
        let began = Instant::now();
        let quiet_for = |secs, cpu, listens: bool| {
            let mut pulse = Pulse::default();
            assert!(pulse.works_at(began, cpu, 0, || listens));
            pulse.works_at(began + Duration::from_secs(secs), cpu, 0, || listens)
        };
        let cpu = Some(1.0);
        assert!(quiet_for(19, cpu, true) && !quiet_for(21, cpu, true));
        assert!(quiet_for(119, cpu, false) && !quiet_for(121, cpu, false));
        // Where only its output can be seen.
        assert!(quiet_for(299, None, false) && !quiet_for(301, None, false));
    }

    /// Start `command` without a chat around it.
    #[cfg(unix)]
    fn spawned(
        session: &str,
        command: &str,
        cwd: super::super::file_object::ProcessDirectory,
        sandbox: Option<crate::sandbox::Prepared>,
        admission: &super::super::admission::ActionAdmission,
    ) -> Result<Arc<BgJob>, String> {
        let job = Arc::new(BgJob::new(session, None, command.into(), false));
        let start = Start {
            chat: session.into(),
            admission: admission.clone(),
            cwd,
            secrets: Default::default(),
            env: vec![],
            sandbox,
            progress: None,
            launch: Launch::Command,
            turn: queue::begin(command),
        };
        spawn_job(&job, start).map(|()| job)
    }

    fn process(pid: u32) -> Process {
        Process {
            started: Instant::now(),
            env_names: None,
            pid,
            #[cfg(windows)]
            windows_job: None,
            #[cfg(target_os = "linux")]
            tree: None,
            joined_namespace: false,
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn wait_child(child: &mut std::process::Child) -> std::process::ExitStatus {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                return status;
            }
            assert!(
                Instant::now() < until,
                "child {} did not reap within 5s",
                child.id()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn subprocess_check(name: &str, env: &[(&str, &str)], deadline: Duration) {
        let mut test = std::process::Command::new(std::env::current_exe().unwrap());
        test.args(["--exact", name, "--nocapture"])
            .envs(env.iter().copied());
        subprocess(name, test, deadline);
    }

    #[cfg(target_os = "linux")]
    fn subprocess(name: &str, mut test: std::process::Command, deadline: Duration) {
        let mut child = test.spawn().unwrap();
        let guard = ChildTree::capture(child.id());
        let until = Instant::now() + deadline;
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= until {
                guard.stop();
                let _ = child.kill();
                let _ = wait_child(&mut child);
                panic!("{name}: subprocess exceeded {deadline:?}");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        guard.disarm();
        assert!(status.success(), "{name}: {status}");
    }

    /// `systemd-run` with a unit that may make groups of its own, as the installed service may.
    #[cfg(target_os = "linux")]
    fn delegated_unit() -> std::process::Command {
        let mut unit = std::process::Command::new("systemd-run");
        unit.args(["--user", "--quiet", "--collect", "--wait", "--pipe"])
            .arg("--property=Delegate=yes");
        unit
    }

    #[cfg(target_os = "linux")]
    fn user_services() -> bool {
        delegated_unit()
            .arg("true")
            .output()
            .is_ok_and(|out| out.status.success())
    }

    /// Run a test once more as a service with groups, where this computer can.
    #[cfg(target_os = "linux")]
    fn in_a_delegated_unit(name: &str) {
        if !user_services() {
            eprintln!("SKIP {name} with groups: no user services here");
            return;
        }
        let mut unit = delegated_unit();
        for (key, value) in std::env::vars() {
            if key.starts_with("TESSERA_") || key.starts_with("XDG_") || key == "PATH" {
                unit.arg(format!("--setenv={key}={value}"));
            }
        }
        unit.arg("--setenv=TESSERA_CLEANUP_FIXTURE=groups")
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture"]);
        subprocess(name, unit, Duration::from_secs(40));
    }

    /// Only for what there is with groups alone.
    #[cfg(target_os = "linux")]
    fn group_fixture(name: &str) -> bool {
        if std::env::var_os("TESSERA_CLEANUP_FIXTURE").is_none() {
            in_a_delegated_unit(name);
            return false;
        }
        cleanup_fixture(name)
    }

    /// Real tree fixtures need pidfds and a test-only adopter so an orphaned
    /// zombie is actually reaped, not hidden by a 'no running processes' check.
    /// Each runs twice: followed through the process list, and with groups.
    #[cfg(target_os = "linux")]
    pub(crate) fn cleanup_fixture(name: &str) -> bool {
        match std::env::var("TESSERA_CLEANUP_FIXTURE").as_deref() {
            Ok("groups") => {
                crate::groups::settle();
                assert!(crate::groups::in_use(), "no groups in a delegated unit");
            }
            Ok(_) => {}
            Err(_) => {
                subprocess_check(
                    name,
                    &[("TESSERA_CLEANUP_FIXTURE", "1")],
                    Duration::from_secs(40),
                );
                in_a_delegated_unit(name);
                return false;
            }
        }
        if !tree::real_capability_for_test() {
            return false;
        }
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
            let error = std::io::Error::last_os_error();
            if matches!(
                error.raw_os_error(),
                Some(libc::ENOSYS | libc::EINVAL | libc::EPERM | libc::EACCES)
            ) {
                eprintln!("SKIP real cleanup fixture: test adopter unavailable: {error}");
                return false;
            }
            panic!("test adopter failed: {error}");
        }
        true
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn reaped_disappearance(pids: &[i32]) {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            // All direct Child owners have already waited before this call.
            while unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } > 0 {}
            if pids
                .iter()
                .all(|pid| !std::path::Path::new(&format!("/proc/{pid}")).exists())
            {
                return;
            }
            if Instant::now() >= until {
                let states = pids
                    .iter()
                    .map(|pid| (*pid, std::fs::read_to_string(format!("/proc/{pid}/stat"))))
                    .collect::<Vec<_>>();
                panic!("processes did not disappear (including zombies): {states:?}");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// What an agent starts goes before the server when memory runs out.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn bash_launch_enters_the_verified_object_after_a_name_swap() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("selected");
        let outside = temp.path().join("outside");
        let saved = temp.path().join("saved");
        std::fs::create_dir(&path).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(path.join("marker"), "checked").unwrap();
        std::fs::write(outside.join("marker"), "outside").unwrap();
        let directory = super::super::file_object::DirectoryScope::capture(&path)
            .unwrap()
            .open()
            .unwrap();
        std::fs::rename(&path, &saved).unwrap();

        std::os::unix::fs::symlink(&outside, &path).unwrap();
        let job = spawned(
            "swap-regression",
            "cat marker; printf original > launched",
            directory,
            None,
            &Default::default(),
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while job.end.lock().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(job.local_exit(), Some(0));
        assert_eq!(job.output.lock().trim(), "checked");
        assert_eq!(
            std::fs::read_to_string(saved.join("launched")).unwrap(),
            "original"
        );
        assert!(!outside.join("launched").exists());
    }

    #[cfg(target_os = "linux")]
    async fn finished(job: &BgJob) -> (Option<i32>, String) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while job.end.lock().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        (job.local_exit(), job.output.lock().clone())
    }

    /// The Bash tool's launcher in the command sandbox (whichever mode this
    /// computer has; `TESSERA_TEST_LANDLOCK_ABI=1` for the shared one): paths
    /// relative to the working folder see the sandbox's view, and a folder
    /// replaced after its check runs nothing.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn sandboxed_bash_launch_keeps_relative_paths_inside_and_refuses_a_swapped_folder() {
        if crate::sandbox::test_mode("sandboxed bash launch").is_none() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(temp.path()).unwrap();
        let work = base.join("work");
        let hidden = base.join("hidden");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        std::fs::write(hidden.join("secret"), "hidden sentinel").unwrap();
        let spec = crate::sandbox::Spec {
            hide: vec![hidden.clone()],
            folders: vec![(base.clone(), false), (work.clone(), true)],
            group: "sandboxed bash launch".into(),
            ..Default::default()
        };
        let admission = super::super::admission::ActionAdmission::default();
        let start = |command: &str, swap: bool| {
            let directory = super::super::file_object::DirectoryScope::capture(&work)
                .unwrap()
                .open()
                .unwrap();
            let sandbox = directory.prepare(Some(&(spec.clone(), false))).unwrap();
            assert!(sandbox.is_some());
            if swap {
                std::fs::rename(&work, base.join("saved")).unwrap();
                std::fs::create_dir(&work).unwrap();
            }
            spawned("sandboxed-launch", command, directory, sandbox, &admission)
        };
        let up = "../".repeat(work.components().count() - 1);
        let job = start(
            &format!(
                "cat ../hidden/secret 2>/dev/null || echo hidden-unreadable; \
                 [ {up}proc -ef /proc ] && echo proc-same-view; \
                 echo x 2>/dev/null > ../outside-work && echo WROTE || echo refused-ro; \
                 echo ok > inside && echo wrote-inside"
            ),
            false,
        )
        .unwrap();
        let (code, out) = finished(&job).await;
        assert_eq!(code, Some(0), "{out}");
        for want in [
            "hidden-unreadable",
            "proc-same-view",
            "refused-ro",
            "wrote-inside",
        ] {
            assert!(out.contains(want), "{want}: {out}");
        }
        assert!(!out.contains("sentinel") && !out.contains("WROTE"), "{out}");
        assert!(work.join("inside").is_file() && !base.join("outside-work").exists());

        match start("echo ran > launched", true) {
            Err(e) => assert!(e.contains("Nothing was run"), "{e}"),
            Ok(job) => {
                let (code, out) = finished(&job).await;
                assert_eq!(code, Some(crate::sandbox::FOLDER_CHANGED_STATUS), "{out}");
                assert!(out.contains("Nothing was run"), "{out}");
            }
        }
        assert!(!work.join("launched").exists() && !base.join("saved/launched").exists());
    }

    /// Running processes whose arguments include `arg`.
    #[cfg(target_os = "linux")]
    fn running_with(arg: &str) -> Vec<i32> {
        std::fs::read_dir("/proc")
            .unwrap()
            .flatten()
            .filter_map(|e| {
                let pid: i32 = e.file_name().to_str()?.parse().ok()?;
                let args = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
                let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
                let state = stat
                    .get(stat.rfind(')')? + 1..)?
                    .split_whitespace()
                    .next()?;
                (state != "Z" && args.split(|b| *b == 0).any(|a| a == arg.as_bytes()))
                    .then_some(pid)
            })
            .collect()
    }

    #[cfg(target_os = "linux")]
    async fn job_in_temp(command: &str) -> (tempfile::TempDir, Arc<BgJob>) {
        let temp = tempfile::tempdir().unwrap();
        let directory = super::super::file_object::DirectoryScope::capture(temp.path())
            .unwrap()
            .open()
            .unwrap();
        let job = spawned("tree-kill", command, directory, None, &Default::default()).unwrap();
        (temp, job)
    }

    /// Stop retains owned handles and also finds marker-bearing setsid children.
    /// The test-only adopter reaps orphans; production has no per-job subreaper.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn killing_a_job_stops_its_whole_tree() {
        if !cleanup_fixture("tools::bash::tests::killing_a_job_stops_its_whole_tree") {
            return;
        }
        let (_temp, job) = job_in_temp(
            "timeout 300 sleep 3011 & setsid sleep 3012 & (setsid sleep 3013 &); sleep 3014 & echo started; wait",
        )
        .await;
        let args = ["3011", "3012", "3013", "3014"];
        let started = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let n: usize = args.iter().map(|a| running_with(a).len()).sum();
                // `timeout` and its `sleep`, and the three other sleeps.
                if n >= 5 && job.output.lock().contains("started") {
                    break n;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the job's processes start");
        assert_eq!(started, 5);
        let mut pids = vec![job.pid() as i32];
        pids.extend(args.iter().flat_map(|arg| running_with(arg)));

        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .unwrap();
        let stopped = job.stopped.lock().take().unwrap();
        assert!(
            stopped.left.iter().all(|pid| *pid <= 0),
            "known live processes remain: {stopped:?}"
        );
        assert!(stopped.signalled >= 5, "{stopped:?}");
        for a in args {
            assert!(running_with(a).is_empty(), "sleep {a} survived");
        }
        assert_eq!(job.local_exit(), Some(-9));
        assert!(killed_text(&job.id, false, &stopped).starts_with("Stopped `job-"));
        reaped_disappearance(&pids);

        // A job whose shell already ended: what it left running is stopped.
        let (_temp, job) = job_in_temp("setsid sleep 3015 & echo ok").await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while job.end.lock().is_none() || running_with("3015").is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let pids = running_with("3015");
        let stopped = stop_job(&job, false).await;
        assert!(
            stopped.left.iter().all(|pid| *pid <= 0) && stopped.signalled == 1,
            "{stopped:?}"
        );
        assert!(running_with("3015").is_empty());
        assert!(killed_text(&job.id, true, &stopped).contains("had already ended"));
        // A shell that ends before its tree is captured leaves only the marker
        // search, which honestly can't claim a clean tree; what it left is
        // still stopped (checked above).
        if !stopped.incomplete {
            assert!(
                killed_text(&job.id, true, &stopped).contains("known processes"),
                "{stopped:?}: {}",
                killed_text(&job.id, true, &stopped)
            );
        }
        reaped_disappearance(&pids);
    }

    /// Wait until this many processes run with that argument, and give them.
    #[cfg(target_os = "linux")]
    async fn running(argument: &str, count: usize) -> Vec<i32> {
        for _ in 0..500 {
            let found = running_with(argument);
            if found.len() == count {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!(
            "{count} x {argument} expected: {:?}",
            running_with(argument)
        );
    }

    #[cfg(target_os = "linux")]
    fn group_of(pid: i32) -> String {
        std::fs::read_to_string(format!("/proc/{pid}/cgroup")).unwrap()
    }

    #[cfg(target_os = "linux")]
    async fn in_a_scope(pids: &[i32]) {
        for pid in pids {
            for _ in 0..200 {
                if group_of(*pid).contains(".scope") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(group_of(*pid).contains(".scope"), "{}", group_of(*pid));
        }
    }

    #[cfg(target_os = "linux")]
    async fn stopped(job: &Arc<BgJob>) -> Stopped {
        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .unwrap();
        job.stopped.lock().take().unwrap()
    }

    /// A program can have itself moved out of its command's group (a `systemd-run` scope). Stop finds it there: by
    /// what started it, by its environment, and without both when it was seen in the group before.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_program_that_left_its_group_is_stopped_too() {
        if !cleanup_fixture("tools::bash::tests::a_program_that_left_its_group_is_stopped_too") {
            return;
        }
        if !user_services() {
            eprintln!("SKIP programs that leave their group: no user services here");
            return;
        }
        let (_temp, job) = job_in_temp(
            "scope='systemd-run --user --scope --quiet --collect'
             $scope /bin/sleep 3021 &
             (setsid $scope /bin/sleep 3022 &)
             export scope
             (setsid sh -c 'sleep 0.6; exec $scope env -i sh -c \"setsid sleep 3023 & sleep 1\"' &)
             wait",
        )
        .await;
        let mut pids = running("3021", 1).await;
        pids.extend(running("3022", 1).await);
        pids.extend(running("3023", 1).await);
        in_a_scope(&pids).await;
        // What started the third one is gone.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let stopped = stopped(&job).await;
        for argument in ["3021", "3022", "3023"] {
            assert!(
                running_with(argument).is_empty(),
                "sleep {argument} runs on"
            );
        }
        assert!(
            stopped.left.iter().all(|pid| *pid <= 0) && stopped.signalled >= 3,
            "{stopped:?}"
        );
        assert!(!stopped.grouped || !stopped.incomplete, "{stopped:?}");
        reaped_disappearance(&pids);
    }

    /// What left the group is still found when nothing is left in it: a program that was alone in there, and one
    /// that a command left running when it ended.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn what_left_a_group_is_stopped_after_the_group_is_gone() {
        if !cleanup_fixture(
            "tools::bash::tests::what_left_a_group_is_stopped_after_the_group_is_gone",
        ) {
            return;
        }
        if !user_services() {
            eprintln!("SKIP programs that leave their group: no user services here");
            return;
        }
        let scope = "systemd-run --user --scope --quiet --collect env -i";
        for (command, argument, ends) in [
            (format!("exec {scope} sleep 3027"), "3027", false),
            (
                format!(
                    "setsid {scope} sh -c 'setsid sleep 3028 & sleep 0.5' > /dev/null 2>&1 & sleep 1.5"
                ),
                "3028",
                true,
            ),
        ] {
            let (_temp, job) = job_in_temp(&command).await;
            let pids = running(argument, 1).await;
            in_a_scope(&pids).await;
            tokio::time::sleep(Duration::from_millis(2500)).await;
            assert_eq!(job.end.lock().is_some(), ends);
            let stopped = if ends {
                // As Stop does with what the turn's commands left.
                stop_job(&job, false).await
            } else {
                stopped(&job).await
            };
            assert!(
                running_with(argument).is_empty(),
                "{argument} runs on: {stopped:?}"
            );
            assert!(stopped.left.iter().all(|pid| *pid <= 0), "{stopped:?}");
            assert!(!stopped.grouped || !stopped.incomplete, "{stopped:?}");
            reaped_disappearance(&pids);
            for _ in 0..100 {
                if !watch::awake() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(
                !watch::awake(),
                "nothing runs, and the thread is still there"
            );
        }
    }

    /// Where the processor may be divided too, every chat gets the same part of a full one, and the one somebody
    /// has in front of them more.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn chats_share_the_processor_and_the_one_in_front_gets_more() {
        if !group_fixture(
            "tools::bash::tests::chats_share_the_processor_and_the_one_in_front_gets_more",
        ) {
            return;
        }
        let own = group_of(std::process::id() as i32);
        let own = std::path::Path::new("/sys/fs/cgroup").join(own.trim()[4..].trim());
        let weight = |group: &str| {
            let file = own.with_file_name(group).join("cpu.weight");
            let text = std::fs::read_to_string(file).ok()?;
            text.trim().parse::<u32>().ok()
        };
        let Some(server) = weight("server") else {
            eprintln!("SKIP chats share the processor: it isn't left to services here");
            return;
        };
        assert_eq!(server, 1000);
        let front = |chats: &[&str]| {
            crate::groups::favor(&chats.iter().map(|chat| chat.to_string()).collect());
        };
        let (_temp, job) = job_in_temp("sleep 3027").await;
        assert_eq!(weight("chats/tree-kill"), Some(100));
        front(&["tree-kill", "another"]);
        assert_eq!(weight("chats/tree-kill"), Some(300));
        front(&["another"]);
        assert_eq!(weight("chats/tree-kill"), Some(100));
        stopped(&job).await;
        // One that runs nothing yet while it is looked at.
        front(&["tree-kill"]);
        let (_temp, job) = job_in_temp("sleep 3028").await;
        assert_eq!(weight("chats/tree-kill"), Some(300));
        stopped(&job).await;
    }

    /// The group is there before the command runs, holds any number of processes, and goes with the last one.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_command_runs_in_its_chats_group_and_the_group_goes_with_it() {
        if !group_fixture(
            "tools::bash::tests::a_command_runs_in_its_chats_group_and_the_group_goes_with_it",
        ) {
            return;
        }
        let (_temp, job) = job_in_temp(
            "cat /proc/self/cgroup; for i in $(seq 100); do sleep 3024 & done; env -i setsid sh -c 'trap \"\" TERM; sleep 3025' & wait",
        )
        .await;
        let mut pids = running("3024", 100).await;
        pids.extend(running("3025", 1).await);
        let own = group_of(pids[0]);
        assert!(own.contains("/chats/tree-kill/bash-"), "{own}");
        // (What it wrote may still be on its way.)
        while !job.output.lock().ends_with('\n') {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(*job.output.lock(), own, "it started elsewhere");
        assert!(group_of(std::process::id() as i32).ends_with("/server\n"));
        let folder = std::path::Path::new("/sys/fs/cgroup").join(own.trim()[4..].trim());
        assert!(folder.is_dir(), "{}", folder.display());

        let stopped = stopped(&job).await;
        assert!(running_with("3024").is_empty() && running_with("3025").is_empty());
        assert!(
            stopped.left.is_empty() && !stopped.incomplete && stopped.signalled > 100,
            "{stopped:?}"
        );
        // Nothing can have escaped, so nothing is said about that.
        let text = killed_text(&job.id, false, &stopped);
        assert!(text.ends_with("with none still running."), "{text}");
        reaped_disappearance(&pids);

        // One that ends by itself takes its group along, and what it left running keeps it.
        let (_temp, job) = job_in_temp("setsid sleep 1.3026 > /dev/null 2>&1 &").await;
        let left = running("1.3026", 1).await;
        let kept =
            std::path::Path::new("/sys/fs/cgroup").join(group_of(left[0]).trim()[4..].trim());
        while job.end.lock().is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(kept.is_dir());
        running("1.3026", 0).await;
        for _ in 0..100 {
            if !kept.exists() && !watch::awake() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!kept.exists() && !kept.parent().unwrap().exists());
        assert!(
            !watch::awake(),
            "nothing runs, and the thread is still there"
        );
    }

    /// A server that crashed leaves groups behind: the empty ones go at the next start, one with something in it when
    /// that has ended.
    #[cfg(target_os = "linux")]
    #[test]
    fn groups_of_a_server_that_crashed_are_removed() {
        let name = "tools::bash::tests::groups_of_a_server_that_crashed_are_removed";
        if std::env::var("TESSERA_CLEANUP_FIXTURE").as_deref() != Ok("groups") {
            return in_a_delegated_unit(name);
        }
        let home = std::path::Path::new("/sys/fs/cgroup")
            .join(group_of(std::process::id() as i32).trim()[4..].trim());
        let [empty, busy] = ["chats/one/bash-1", "chats/two/bash-1"].map(|dir| home.join(dir));
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::create_dir_all(&busy).unwrap();
        let mut left = std::process::Command::new("sleep")
            .arg("1")
            .spawn()
            .unwrap();
        std::fs::write(busy.join("cgroup.procs"), left.id().to_string()).unwrap();
        std::fs::write(busy.join("cgroup.freeze"), "1").unwrap();
        crate::groups::settle();
        assert!(crate::groups::in_use());
        assert!(busy.exists(), "taken away under a process");
        assert!(left.wait().unwrap().success(), "it was let go on");
        let gone = |dir: &std::path::Path| !dir.parent().unwrap().exists();
        for _ in 0..200 {
            if gone(&empty) && gone(&busy) && !watch::awake() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("left: {} {}", empty.exists(), busy.exists());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn killing_a_job_discovers_env_i_setsid_grandchild_after_leader_dies() {
        if !cleanup_fixture(
            "tools::bash::tests::killing_a_job_discovers_env_i_setsid_grandchild_after_leader_dies",
        ) {
            return;
        }
        let (_temp, job) = job_in_temp(
            "env -i /bin/sh -c 'trap \"\" TERM; parent=$1; echo child-ready; while kill -0 \"$parent\" 2>/dev/null; do read -r _ _ state rest < \"/proc/$parent/stat\" || break; case \"$state\" in Z|X|x) break;; esac; /bin/sleep 0.02; done; /usr/bin/setsid /bin/sleep 3019 & echo forked-after-leader:$!; wait' child \"$$\" & wait",
        ).await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while !job.output.lock().contains("child-ready") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .unwrap();
        let stopped = job.stopped.lock().take().unwrap();
        assert!(
            job.output.lock().contains("forked-after-leader"),
            "child never exercised post-leader fork"
        );
        assert!(
            stopped.signalled >= 3 && stopped.left.iter().all(|pid| *pid <= 0),
            "{stopped:?}"
        );
        assert!(
            running_with("3019").is_empty(),
            "setsid grandchild survived"
        );
        let output = job.output.lock();
        let grandchild: i32 = output
            .lines()
            .find_map(|line| line.strip_prefix("forked-after-leader:"))
            .unwrap()
            .parse()
            .unwrap();
        drop(output);
        reaped_disappearance(&[job.pid() as i32, grandchild]);
    }
    #[cfg(target_os = "linux")]
    async fn kill_env_cleared_job(command: &str, argument: &str, leader: bool) {
        let (_temp, job) = job_in_temp(command).await;
        let pid = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(pid) = running_with(argument).first().copied() {
                    let env = std::fs::read(format!("/proc/{pid}/environ")).unwrap();
                    if env.is_empty() {
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("env -i sleep starts with an empty environment");
        assert_eq!(pid == job.pid() as i32, leader);
        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .unwrap();
        let stopped = job.stopped.lock().take().unwrap();
        assert!(
            stopped.left.iter().all(|pid| *pid <= 0),
            "known live processes remain: {stopped:?}"
        );
        assert!(
            stopped.signalled >= if leader { 1 } else { 2 },
            "{stopped:?}"
        );
        assert!(
            running_with(argument).is_empty(),
            "env -i sleep survived: {pid}"
        );
        reaped_disappearance(&[job.pid() as i32, pid]);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn killing_a_job_stops_its_leader_after_exec_env_i() {
        if !cleanup_fixture("tools::bash::tests::killing_a_job_stops_its_leader_after_exec_env_i") {
            return;
        }
        kill_env_cleared_job("exec env -i /bin/sleep 3017", "3017", true).await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn killing_a_job_stops_a_descendant_after_env_i() {
        if !cleanup_fixture("tools::bash::tests::killing_a_job_stops_a_descendant_after_env_i") {
            return;
        }
        // SIGTERM exits the owned leader; this child ignores it across exec,
        // so SIGKILL must use its recorded birth identity after reparenting.
        kill_env_cleared_job(
            "env -i /bin/sh -c 'trap \"\" TERM; exec env -i /bin/sleep 3018' & wait",
            "3018",
            false,
        )
        .await;
    }
    /// Treat a current, unrelated job's pid as a recycled ended-job id.
    /// Group/session matches alone must not stop it; its marker is different.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn ended_job_cleanup_does_not_signal_a_reused_group() {
        if !cleanup_fixture("tools::bash::tests::ended_job_cleanup_does_not_signal_a_reused_group")
        {
            return;
        }
        let (_temp, job) = job_in_temp("echo ready; sleep 3016").await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while !job.output.lock().contains("ready") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let stopped = tree::stop_marker(format!("{JOB_MARKER}=a-different-ended-job"));
        let intact = job.end.lock().is_none();
        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .unwrap();
        assert_eq!(stopped.signalled, 0, "{stopped:?}");
        // A full /proc scan may encounter another user's unreadable environ:
        // that is correctly disclosed as uncertainty, never a false clean.
        assert_eq!(
            stopped.left.iter().filter(|pid| **pid > 0).count(),
            0,
            "{stopped:?}"
        );
        assert!(intact, "cleanup stopped an unrelated group/session");
    }

    #[test]
    fn read_only_command_disclosure_names_unconfined_project_code() {
        let description = ReadOnlyBash.description();
        assert!(description.chars().count() <= 600);
        for text in [
            description.as_str(),
            read_only_commands(false),
            &list_refusal("not listed"),
        ] {
            assert!(
                text.contains("build scripts and tests unconfined"),
                "{text}"
            );
            assert!(text.contains("change files and use the network"), "{text}");
            assert!(!text.contains("can't change anything"), "{text}");
        }
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn agent_work_is_first_in_line_when_memory_runs_out() {
        let mut cmd = tokio::process::Command::new("cat");
        cmd.arg("/proc/self/oom_score_adj");
        // SAFETY: yield_to_server makes plain system calls only.
        unsafe {
            cmd.pre_exec(|| {
                yield_to_server();
                Ok(())
            });
        }
        let out = cmd.output().await.unwrap();
        let child: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
        let me: i32 = std::fs::read_to_string("/proc/self/oom_score_adj")
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(
            child >= 500 && child > me.min(499),
            "child {child}, server {me}"
        );
    }

    #[test]
    fn shell_status_and_full_command_process_match_hints() {
        assert!(partial_shell_output("printf ok; false", 1, true));
        assert!(!partial_shell_output("printf ok; false", 2, true));
        assert!(!partial_shell_output("printf ok; false", 1, false));
        assert!(!partial_shell_output(
            "program 'text; more text' 2>&1",
            1,
            true
        ));
        for cmd in [
            "pkill -f fixture",
            "pgrep -af fixture",
            "echo x; /usr/bin/pkill --full fixture",
        ] {
            assert!(
                process_match_hint(cmd, -1, 0, "")
                    .unwrap()
                    .contains("exact PIDs")
            );
        }
        assert!(process_match_hint("pgrep -af fixture", 0, 123, "123 bash -c …\n").is_some());
        assert!(process_match_hint("pgrep -af fixture", 0, 123, "1234 bash -c …\n").is_none());
        assert!(process_match_hint("pkill fixture", -1, 0, "").is_none());
        assert!(process_match_hint("grep -f patterns fixture", 1, 0, "").is_none());
    }

    #[test]
    fn only_unfinished_commands_make_their_own_chat_wait() {
        let job = recorded_job("wait-for-own-command", "command-chat", None, false);
        keep_job(&job);
        let wake = JobWake {
            id: "wake".into(),
            actor: None,
            condition: JobCondition::Exit {
                job: "wait-for-own-command".into(),
            },
            what: None,
        };
        assert!(waiting_for_job("command-chat", &wake));
        assert!(!waiting_for_job("other-chat", &wake));
        *job.end.lock() = Some(JobEnd::Local(0));
        assert!(!waiting_for_job("command-chat", &wake));
        remove_published(&job);
    }

    /// A command a bot started as a channel's speaker ends with the bot, on
    /// this computer or a machine; the commands of other bots and of the chat
    /// itself go on.
    #[test]
    fn a_removed_bots_commands_stop_in_every_chat() {
        let started = |id: &str, session: &str, actor: Option<&str>, remote: bool| {
            let mut job = recorded_job(id, session, None, false);
            let fixture = Arc::get_mut(&mut job).unwrap();
            fixture.actor = actor.map(str::to_string);
            fixture.remote = remote;
            fixture.stopped = Mutex::new(None);
            keep_job(&job);
            job
        };
        let own_chat = started("removed-own", "birchs-chat", Some("birch-bot"), false);
        let channel = started(
            "removed-channel",
            "shared-channel",
            Some("birch-bot"),
            false,
        );
        let machine = started("removed-machine", "shared-channel", Some("birch-bot"), true);
        let other_bot = started("kept-bot", "shared-channel", Some("willow-bot"), false);
        let the_chat = started("kept-chat", "shared-channel", None, false);
        let finished = started("removed-done", "shared-channel", Some("birch-bot"), false);
        *finished.end.lock() = Some(JobEnd::Local(0));
        stop_actor_jobs("birch-bot");
        for job in [&own_chat, &channel, &machine] {
            assert!(job.kill.is_cancelled(), "{}", job.id);
        }
        for job in [&other_bot, &the_chat, &finished] {
            assert!(!job.kill.is_cancelled(), "{}", job.id);
            assert!(job.stopped.lock().is_none(), "{}", job.id);
        }
        // A stop of this computer's command is published for `job` readers.
        assert!(own_chat.stopped.lock().as_ref().is_some_and(|s| s.pending));
        assert!(channel.stopped.lock().as_ref().is_some_and(|s| s.pending));
        let mut all = jobs().lock();
        for job in [own_chat, channel, machine, other_bot, the_chat, finished] {
            all.remove(&job.id);
        }
    }

    fn recorded_job(id: &str, session: &str, exit: Option<i32>, pending: bool) -> Arc<BgJob> {
        Arc::new(BgJob {
            id: id.into(),
            process: OnceLock::from(process(0)),
            output: Mutex::new("fixture output".into()),
            end: Mutex::new(exit.map(JobEnd::Local)),
            stopped: Mutex::new(Some(Stopped {
                pending,
                ..Default::default()
            })),
            ..BgJob::new(session, None, "fixture".into(), false)
        })
    }

    /// A wait only passes time. When the user speaks to the agent it ends
    /// at once (the job goes on), so their message is read now and not when
    /// the wait is over. One message ends the waits of one reply: once the
    /// model has been asked again, the next wait sleeps.
    #[tokio::test(start_paused = true)]
    async fn a_job_wait_ends_when_the_user_speaks_and_the_job_goes_on() {
        let (engine, _dir, ctx, speak) = crate::engine::test_support::listening_turn().await;
        let job = recorded_job(&crate::util::new_id(), &ctx.session_id, None, false);
        *job.stopped.lock() = None;
        jobs().lock().insert(job.id.clone(), job.clone());
        let tool = Job;
        let wait =
            |secs: u64| tool.run(json!({"action":"wait", "id":job.id, "timeout":secs}), &ctx);
        // Nobody spoke: the whole wait.
        let start = tokio::time::Instant::now();
        let quiet = wait(40).await;
        assert_eq!(start.elapsed(), Duration::from_secs(40));
        assert!(!tessera_proto::plain_text(&quiet.content).contains(crate::tools::USER_SPOKE));
        // The user speaks 20 s into a 30-minute wait.
        let start = tokio::time::Instant::now();
        let (heard, ()) = tokio::join!(wait(1800), async {
            tokio::time::sleep(Duration::from_secs(20)).await;
            speak("stop, look at this first");
        });
        let waited = start.elapsed();
        assert!(
            waited >= Duration::from_secs(20) && waited <= Duration::from_millis(20_500),
            "ended within half a second of the message: {waited:?}"
        );
        let text = tessera_proto::plain_text(&heard.content);
        assert!(text.contains(crate::tools::USER_SPOKE), "{text}");
        assert!(text.contains("still running"), "{text}");
        assert!(!heard.is_error);
        assert!(
            job.end.lock().is_none() && !job.kill.is_cancelled(),
            "the job was not touched"
        );
        assert!(
            jobs().lock().contains_key(&job.id),
            "and can be waited for again"
        );
        // A further wait of the same reply ends for it too: the model has
        // not been asked with the message yet.
        let start = tokio::time::Instant::now();
        let further = wait(1800).await;
        assert!(start.elapsed() < Duration::from_millis(500));
        let text = tessera_proto::plain_text(&further.content);
        assert!(text.contains(crate::tools::USER_SPOKE), "{text}");
        assert!(
            job.end.lock().is_none() && !job.kill.is_cancelled(),
            "the job was not touched"
        );
        // Asked again, the model has it (or Claude Code takes it up when it
        // is ready): though still unread, it ended its waits already.
        crate::engine::test_support::asked_again(&engine, &ctx);
        let start = tokio::time::Instant::now();
        let again = wait(40).await;
        assert_eq!(start.elapsed(), Duration::from_secs(40));
        assert!(!tessera_proto::plain_text(&again.content).contains(crate::tools::USER_SPOKE));
        jobs().lock().remove(&job.id);
    }

    /// A long command is not held against the user either: it goes on as a
    /// job (never stopped) and the result says why it came back.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_running_command_becomes_a_job_when_the_user_speaks() {
        let (ctx, _dir, speak) = crate::engine::test_support::listening_ctx().await;
        let start = Instant::now();
        let (out, ()) = tokio::join!(
            Bash.run(
                json!({"command": "sleep 30; echo late", "timeout": 60}),
                &ctx
            ),
            async {
                tokio::time::sleep(Duration::from_millis(400)).await;
                speak("something else first");
            }
        );
        let took = start.elapsed();
        let text = tessera_proto::plain_text(&out.content);
        assert!(text.contains(crate::tools::USER_SPOKE), "{text}");
        assert!(text.contains("continues as background job"), "{text}");
        assert!(!out.is_error);
        // 0.4 s until the message, a quarter second to notice, the grace.
        assert!(
            took < Duration::from_millis(400 + 250)
                + crate::tools::YIELD_GRACE
                + Duration::from_secs(2),
            "back in {took:?}"
        );
        let id = out.details.as_ref().unwrap()["job_id"]
            .as_str()
            .unwrap()
            .to_string();
        let job = jobs().lock().get(&id).cloned().expect("kept as a job");
        assert!(job.end.lock().is_none(), "still running");
        request_stop(&job);
        // A command that ends by itself within the grace is returned whole.
        let (ctx, _dir, speak) = crate::engine::test_support::listening_ctx().await;
        let (out, ()) = tokio::join!(
            Bash.run(
                json!({"command": "sleep 1; echo finished", "timeout": 60}),
                &ctx
            ),
            async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                speak("one more thing");
            }
        );
        let text = tessera_proto::plain_text(&out.content);
        assert!(
            text.contains("finished") && !text.contains(crate::tools::USER_SPOKE),
            "{text}"
        );
    }

    /// Stop pressed in the moment a running command gets before the
    /// user's message moves it to the background: it is stopped, and the
    /// result says so (it used to say it went on as a job).
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_stop_in_the_grace_before_a_command_moves_stops_it() {
        let (ctx, _dir, speak) = crate::engine::test_support::listening_ctx().await;
        let (out, ()) = tokio::join!(
            Bash.run(json!({"command": "sleep 30", "timeout": 60}), &ctx),
            async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                speak("wait");
                tokio::time::sleep(Duration::from_millis(700)).await;
                ctx.cancel.cancel();
            }
        );
        let text = tessera_proto::plain_text(&out.content);
        assert!(
            out.is_error && text.contains("Interrupted by the user."),
            "{text}"
        );
        assert!(!text.contains("continues as background job"), "{text}");
    }

    #[cfg(target_os = "linux")]
    async fn ended_soon(job: &Arc<BgJob>) -> bool {
        for _ in 0..120 {
            if job.end.lock().is_some() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_beats_a_simultaneous_foreground_timeout() {
        let (mut ctx, _dir, _speak) = crate::engine::test_support::listening_ctx().await;
        // Poll once to arm the timer. Make both branches ready without
        // letting the command future run between timeout and Stop.
        for _ in 0..16 {
            ctx.cancel = CancellationToken::new();
            tokio::time::pause();
            let mut run = Box::pin(run_bash(
                json!({"command":"exec sleep 30", "timeout":1}),
                &ctx,
            ));
            assert!(futures::poll!(&mut run).is_pending());
            tokio::time::advance(Duration::from_secs(2)).await;
            ctx.cancel.cancel();
            tokio::time::resume();
            let out = run.await;
            stop_session_jobs(&ctx.session_id);
            assert!(
                out.is_error
                    && tessera_proto::plain_text(&out.content).contains("Interrupted by the user"),
                "{out:?}"
            );
            assert_eq!(running_background_jobs(&ctx.session_id), 0);
        }
    }

    /// The agent runs a deploy in the foreground, the user writes "wait,
    /// don't deploy" and presses Stop. Their message moved the
    /// deploy to the background a moment before; the chat's Stop still ends
    /// it, as it did before it moved. A job the agent started in the
    /// background on purpose goes on, and a Stop of all work ends that too.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_chats_stop_ends_a_command_the_users_message_moved_to_the_background() {
        let (engine, dir, ctx, speak) = crate::engine::test_support::listening_turn().await;
        let id = ctx.session_id.clone();
        let job_of = |out: &ToolOutput| {
            let id = out.details.as_ref().unwrap()["job_id"].as_str().unwrap();
            jobs().lock().get(id).cloned().expect("kept as a job")
        };
        let kept = Bash
            .run(json!({"command": "sleep 30", "background": true}), &ctx)
            .await;
        let kept = job_of(&kept);
        let start = Instant::now();
        let (out, ()) = tokio::join!(
            Bash.run(
                json!({"command": "sleep 5; touch deployed", "timeout": 60}),
                &ctx
            ),
            async {
                tokio::time::sleep(Duration::from_millis(400)).await;
                speak("wait, don't deploy");
            }
        );
        assert!(
            tessera_proto::plain_text(&out.content).contains(crate::tools::USER_SPOKE),
            "{out:?}"
        );
        let moved = job_of(&out);
        assert!(
            moved.end.lock().is_none(),
            "still running when Stop is pressed"
        );
        engine
            .handle(
                tessera_proto::Request::AbortTurn {
                    session_id: id.clone(),
                },
                None,
            )
            .await
            .unwrap();
        assert!(ended_soon(&moved).await, "the chat's Stop ended the deploy");
        let finished_by = Duration::from_secs(5) + Duration::from_millis(800);
        tokio::time::sleep(finished_by.saturating_sub(start.elapsed())).await;
        assert!(
            !dir.path().join("deployed").exists(),
            "the deploy never finished"
        );
        assert!(
            kept.end.lock().is_none() && !kept.kill.is_cancelled(),
            "a job started in the background on purpose goes on"
        );
        engine
            .handle(tessera_proto::Request::AbortAll { session_id: id }, None)
            .await
            .unwrap();
        assert!(ended_soon(&kept).await, "a Stop of all work ends it");
    }

    /// The same for a command on another computer; and once the turn that
    /// moved it has ended, it is an ordinary background job that a later
    /// Stop leaves alone.
    #[tokio::test]
    async fn the_chats_stop_ends_a_machine_command_the_users_message_moved() {
        for turn_ended in [false, true] {
            let (engine, _dir, ctx, speak) = crate::engine::test_support::listening_turn().await;
            let (stopped, was_stopped) = tokio::sync::oneshot::channel();
            let call = super::super::machines::MachineCall {
                session_id: ctx.session_id.clone(),
                machine: "test-node".into(),
                action: tessera_proto::NodeAction::Run {
                    command: "./deploy.sh".into(),
                    cwd: "~".into(),
                    timeout_secs: None,
                    admin: false,
                },
                approved: true,
                progress: Arc::new(|_| {}),
                shown: Arc::new(|_| {}),
                cancel: ctx.cancel.clone(),
                env: Default::default(),
                stops: Some(0),
            };
            let (out, ()) = tokio::join!(
                machine_job_with(&ctx, "Desk", call, Duration::from_secs(60), |call| {
                    Box::pin(async move {
                        call.cancel.cancelled().await;
                        let _ = stopped.send(());
                        Err(super::super::machines::MachineCallError::NoAnswer(
                            "stopped".into(),
                        ))
                    })
                }),
                async {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    speak("wait, don't deploy");
                }
            );
            let Err(out) = out else {
                panic!("the user's message moves it to the background")
            };
            let text = tessera_proto::plain_text(&out.content);
            assert!(text.contains(crate::tools::USER_SPOKE), "{text}");
            if turn_ended {
                ctx.host.turn_jobs(&ctx.session_id).0.lock().clear();
            }
            engine
                .handle(
                    tessera_proto::Request::AbortTurn {
                        session_id: ctx.session_id.clone(),
                    },
                    None,
                )
                .await
                .unwrap();
            let ended = tokio::time::timeout(Duration::from_secs(2), was_stopped).await;
            assert_eq!(ended.is_ok(), !turn_ended, "turn ended: {turn_ended}");
            crate::tools::bash::stop_session_jobs(&ctx.session_id);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_running_job_at_the_wait_cap_points_to_wake() {
        let (ctx, _dir) = crate::engine::test_support::read_only_ctx().await;
        let job = recorded_job(&crate::util::new_id(), &ctx.session_id, None, false);
        *job.stopped.lock() = None;
        jobs().lock().insert(job.id.clone(), job.clone());
        let hint = "This wait reached the 30-minute limit. The command is still running. Use `job` with `action: wake` and `when: exit`, then end the turn.";
        for (secs, waited, shows_hint) in [(1, 1, false), (1800, 1800, true), (3000, 1800, true)] {
            let start = tokio::time::Instant::now();
            let result = Job
                .run(json!({"action":"wait", "id":job.id, "timeout":secs}), &ctx)
                .await;
            assert_eq!(start.elapsed(), Duration::from_secs(waited));
            let text = tessera_proto::plain_text(&result.content);
            assert_eq!(
                text.lines().filter(|line| *line == hint).count(),
                usize::from(shows_hint),
                "{text}"
            );
            assert!(!result.is_error);
        }
        ctx.cancel.cancel();
        let result = Job
            .run(json!({"action":"wait", "id":job.id, "timeout":3000}), &ctx)
            .await;
        assert!(!tessera_proto::plain_text(&result.content).contains(hint));
        *job.end.lock() = Some(JobEnd::Local(0));
        let result = Job
            .run(json!({"action":"wait", "id":job.id, "timeout":3000}), &ctx)
            .await;
        assert!(!tessera_proto::plain_text(&result.content).contains(hint));
        jobs().lock().remove(&job.id);
    }

    #[tokio::test]
    async fn a_channels_commands_belong_to_the_speaker_that_started_them() {
        let (ctx, _dir, speaker) = crate::engine::test_support::channel_job_ctx().await;
        speaker(Some("birch"));
        for remote in [false, true] {
            let mut record = recorded_job(&crate::util::new_id(), &ctx.session_id, Some(7), false);
            let fixture = Arc::get_mut(&mut record).unwrap();
            fixture.actor = ctx.host.session_bot(&ctx.session_id);
            fixture.remote = remote;
            if remote {
                *fixture.end.lock() = Some(JobEnd::Machine {
                    outcome: MachineEnd::Exit(7),
                    text: "fixture output".into(),
                    ok: false,
                });
            }
            keep_job(&record);
            let names = json!({"action": "list"});
            for actor in [Some("willow"), None, Some("birch")] {
                speaker(actor);
                let owned = actor == Some("birch");
                let list = Job.run(names.clone(), &ctx).await;
                assert_eq!(
                    tessera_proto::plain_text(&list.content).contains(&record.id),
                    owned
                );
                for action in ["output", "wait", "kill", "wake"] {
                    if owned {
                        continue;
                    } // These actions may consume a result.
                    let args = json!({"action": action, "when": "exit", "id": record.id});
                    assert!(
                        matches!(Job.assess(&args, &ctx), Risk::Block { reason } if reason == no_job(&record.id))
                    );
                    let result = Job.run(args, &ctx).await;
                    assert_eq!(
                        tessera_proto::plain_text(&result.content),
                        no_job(&record.id)
                    );
                }
                for condition in [
                    JobCondition::Exit {
                        job: record.id.clone(),
                    },
                    JobCondition::Output {
                        job: record.id.clone(),
                        pattern: "fixture output".into(),
                    },
                ] {
                    let wake = JobWake {
                        id: "watch".into(),
                        actor: actor.map(str::to_string),
                        condition,
                        what: None,
                    };
                    assert_eq!(
                        wake_result(&ctx.session_id, &wake, 0)
                            .unwrap()
                            .contains("fixture output"),
                        owned
                    );
                    assert!(
                        !wake_result("helper-session", &wake, 0)
                            .unwrap()
                            .contains("fixture output")
                    );
                }
            }
            let out = Job
                .run(json!({"action": "output", "id": record.id}), &ctx)
                .await;
            assert!(tessera_proto::plain_text(&out.content).contains("fixture output"));
            jobs().lock().remove(&record.id);
        }
    }

    #[test]
    fn unknown_machine_outcomes_have_their_own_bound() {
        let mut all = HashMap::new();
        for n in 0..=UNKNOWN_JOB_CAP {
            let record = recorded_job(&n.to_string(), "desk", None, false);
            *record.end.lock() = Some(JobEnd::Machine {
                outcome: MachineEnd::Unknown("No answer".into()),
                text: String::new(),
                ok: false,
            });
            all.insert(record.id.clone(), record);
        }
        let finished = recorded_job("finished", "desk", Some(0), false);
        all.insert(finished.id.clone(), finished);
        drop_oldest_finished(&mut all, 0);
        assert_eq!(all.len(), UNKNOWN_JOB_CAP + 1);
        trim_jobs(&mut all);
        assert_eq!(all.len(), UNKNOWN_JOB_CAP);
        assert!(!all.contains_key("0"));
    }

    #[test]
    fn the_job_description_gives_a_wake_example() {
        let text = Job.description();
        for phrase in [
            "Background commands of `bash` and `machines`",
            "since your last read",
            "up to `timeout` seconds",
            "go on by yourself later",
            "then end the turn",
        ] {
            assert!(text.contains(phrase), "{text}");
        }
        let (start, end) = (text.find('{').unwrap(), text.find('}').unwrap());
        let example: Value = serde_json::from_str(&text[start..=end]).unwrap();
        assert_eq!(
            example,
            json!({"action":"wake", "when":"exit", "for":"the build"})
        );
    }

    #[test]
    fn what_a_chat_waits_for_reads_on_after_waiting_for() {
        for (said, reads) in [
            ("the training", "the training"),
            ("The training.", "the training"),
            (
                "Waiting for the training to finish",
                "the training to finish",
            ),
            ("for A build", "a build"),
            ("Theo's answer", "Theo's answer"),
            ("GitHub's checks", "GitHub's checks"),
        ] {
            assert_eq!(awaited(said).as_deref(), Some(reads), "{said}");
        }
        assert_eq!(awaited("  "), None);
        assert_eq!(awaited("waiting for "), None);
    }

    #[test]
    fn output_and_exit_wakes_report_only_owned_job_results() {
        let job = recorded_job(&crate::util::new_id(), "wake-session", None, false);
        jobs().lock().insert(job.id.clone(), job.clone());
        let make = |condition| JobWake {
            id: crate::util::new_id(),
            actor: None,
            condition,
            what: None,
        };
        let exit = make(JobCondition::Exit {
            job: job.id.clone(),
        });
        let output = make(JobCondition::Output {
            job: job.id.clone(),
            pattern: "READY [0-9]+".into(),
        });
        assert!(wake_result(&job.session, &exit, 0).is_none());
        assert!(wake_result(&job.session, &output, 0).is_none());
        job.output.lock().push_str("\nREADY 2\n");
        assert!(
            wake_result(&job.session, &output, 0)
                .unwrap()
                .contains("READY 2")
        );
        assert!(
            !wake_result("another-session", &output, 0)
                .unwrap()
                .contains("READY 2")
        );
        *job.end.lock() = Some(JobEnd::Local(3));
        assert!(
            wake_result(&job.session, &exit, 0)
                .unwrap()
                .contains("exited with 3")
        );
        jobs().lock().remove(&job.id);
        assert!(
            wake_result(&job.session, &exit, 0)
                .unwrap()
                .contains("unknown")
        );
    }

    #[test]
    fn pending_caps_refuse_session_eight_and_global_thirty_two_without_pruning() {
        let mut all = HashMap::new();
        for n in 0..7 {
            let job = recorded_job(&format!("cap{n}"), "own", Some(-9), true);
            all.insert(job.id.clone(), job);
        }
        assert!(pending_command_refusal(&all, "own").is_none());
        let eighth = recorded_job("cap7", "own", None, true);
        all.insert(eighth.id.clone(), eighth);
        assert_eq!(
            pending_command_refusal(&all, "own").unwrap(),
            "8 earlier commands are still being cleaned up; wait or check `job list`."
        );
        assert!(pending_command_refusal(&all, "another").is_none());
        for n in 8..31 {
            let job = recorded_job(&format!("cap{n}"), "other", Some(-9), true);
            all.insert(job.id.clone(), job);
        }
        assert!(pending_command_refusal(&all, "new").is_none());
        let last = recorded_job("cap31", "other", Some(-9), true);
        all.insert(last.id.clone(), last);
        assert_eq!(
            pending_command_refusal(&all, "new").unwrap(),
            "32 earlier commands are still being cleaned up; wait or check `job list`."
        );
        drop_oldest_finished(&mut all, 0);
        assert_eq!(
            all.len(),
            32,
            "pending records must never be pruned to admit a command"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn pending_cap_refuses_both_command_entry_points_before_spawn() {
        if std::env::var_os("TESSERA_PENDING_CAP_CASE").is_none() {
            subprocess_check(
                "tools::bash::tests::pending_cap_refuses_both_command_entry_points_before_spawn",
                &[("TESSERA_PENDING_CAP_CASE", "1")],
                Duration::from_secs(10),
            );
            return;
        }
        let (ctx, _dir) = crate::engine::test_support::read_only_ctx().await;
        for n in 0..8 {
            let job = recorded_job(&format!("admit{n}"), &ctx.session_id, Some(-9), true);
            jobs().lock().insert(job.id.clone(), job);
        }
        let before = live_commands().lock().len();
        for tool in [&Bash as &dyn Tool, &ReadOnlyBash] {
            let out = tool.run(json!({"command": "git status"}), &ctx).await;
            let text = tessera_proto::plain_text(&out.content);
            assert!(
                out.is_error && text.starts_with("8 earlier commands are still being cleaned up"),
                "{}: {text}",
                tool.name()
            );
        }
        assert_eq!(live_commands().lock().len(), before);
    }

    #[tokio::test]
    async fn machine_timeout_hands_off_one_call_and_job_kill_cancels_it() {
        let (ctx, _dir) = crate::engine::test_support::read_only_ctx().await;
        let (more, send_more) = tokio::sync::oneshot::channel();
        let (written, saw_written) = tokio::sync::oneshot::channel();
        let call = super::super::machines::MachineCall {
            session_id: ctx.session_id.clone(),
            machine: "test-node".into(),
            action: tessera_proto::NodeAction::Run {
                command: "a test command".into(),
                cwd: "~".into(),
                timeout_secs: None,
                admin: false,
            },
            approved: true,
            progress: Arc::new(|_| {}),
            shown: Arc::new(|_| {}),
            cancel: ctx.cancel.clone(),
            env: Default::default(),
            stops: Some(0),
        };
        let Err(out) = machine_job_with(&ctx, "Desk", call, Duration::from_millis(25), |call| {
            Box::pin(async move {
                (call.progress)("first line\n");
                send_more.await.unwrap();
                assert!(!call.cancel.is_cancelled());
                (call.progress)("later line\n");
                let _ = written.send(());
                call.cancel.cancelled().await;
                Err(super::super::machines::MachineCallError::NoAnswer(
                    "The machine did not confirm the stop.".into(),
                ))
            })
        })
        .await
        else {
            panic!("the foreground should hand off the call")
        };
        let details = out.details.unwrap();
        let id = details["job_id"].as_str().unwrap();
        assert_eq!(details["background"], true);
        assert_eq!(running_background_jobs(&ctx.session_id), 1);
        assert!(own_job(id, "a different chat", None).is_none());
        // Ending the original foreground turn does not own the handed-off job.
        ctx.cancel.cancel();
        more.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), saw_written)
            .await
            .unwrap()
            .unwrap();
        let out = Job.run(json!({"action": "output", "id": id}), &ctx).await;
        assert!(tessera_proto::plain_text(&out.content).contains("later line"));
        let out = Job.run(json!({"action": "kill", "id": id}), &ctx).await;
        assert!(
            out.is_error && tessera_proto::plain_text(&out.content).contains("did not confirm")
        );
        let record = own_job(id, &ctx.session_id, None).unwrap();
        assert_eq!(running_background_jobs(&ctx.session_id), 0);
        assert!(job_state(&record, false).contains("stop requested, not confirmed"));
        for condition in [
            JobCondition::Exit { job: id.into() },
            JobCondition::Output {
                job: id.into(),
                pattern: "does not print".into(),
            },
        ] {
            let text = wake_result(
                &ctx.session_id,
                &JobWake {
                    id: "test".into(),
                    actor: None,
                    condition,
                    what: None,
                },
                0,
            )
            .unwrap();
            assert!(
                text.contains("result unknown: the machine did not answer")
                    && !text.contains("exited with 0"),
                "{text}"
            );
        }
        let list = Job.run(json!({"action": "list"}), &ctx).await;
        assert!(tessera_proto::plain_text(&list.content).contains("result unknown"));
        let dismissed = Job.run(json!({"action": "kill", "id": id}), &ctx).await;
        assert!(tessera_proto::plain_text(&dismissed.content).contains("Dismissed job"));
        assert!(own_job(id, &ctx.session_id, None).is_none());
    }

    #[tokio::test]
    async fn read_only_session_can_read_own_pending_jobs_but_not_kill_or_cross_sessions() {
        let (ctx, _dir) = crate::engine::test_support::read_only_ctx().await;
        let own = recorded_job(&crate::util::new_id(), &ctx.session_id, None, true);
        let other = recorded_job(
            &crate::util::new_id(),
            "unrelated-fixture-session",
            None,
            true,
        );
        jobs().lock().insert(own.id.clone(), own.clone());
        jobs().lock().insert(other.id.clone(), other.clone());
        struct Remove(Vec<String>);
        impl Drop for Remove {
            fn drop(&mut self) {
                for id in &self.0 {
                    jobs().lock().remove(id);
                }
            }
        }
        let _remove = Remove(vec![own.id.clone(), other.id.clone()]);
        // A read-only chat keeps `job` for its own kept work; a read-only
        // helper's restricted runner can't own kept jobs, so it isn't offered.
        let offered = |depth| {
            super::super::Registry::builtin()
                .specs(tessera_proto::PermissionMode::ReadOnly, depth, false)
                .iter()
                .any(|tool| tool.name == "job")
        };
        assert!(offered(0));
        assert!(!offered(1));
        ctx.cancel.cancel(); // wait should return pending without a test delay
        for action in ["list", "output", "wait"] {
            let args = json!({"action": action, "id": own.id, "timeout": 1});
            assert_eq!(Job.action_kind(&args), ToolKind::Read);
            assert!(matches!(
                super::super::permission_risk(
                    &Job,
                    &args,
                    &ctx,
                    tessera_proto::PermissionMode::ReadOnly
                ),
                Risk::None
            ));
            let output = Job.run(args, &ctx).await;
            assert!(!output.is_error, "{action}: {output:?}");
            let text = tessera_proto::plain_text(&output.content);
            assert!(text.contains("cleanup still running"), "{text}");
            assert!(!text.contains(&other.id), "list leaked another session");
        }
        let kill = json!({"action": "kill", "id": own.id});
        assert_eq!(Job.action_kind(&kill), ToolKind::Exec);
        assert!(matches!(
            super::super::permission_risk(
                &Job,
                &kill,
                &ctx,
                tessera_proto::PermissionMode::ReadOnly
            ),
            Risk::Block { .. }
        ));
        for action in ["output", "wait", "kill"] {
            let args = json!({"action": action, "id": other.id});
            assert!(matches!(
                super::super::permission_risk(
                    &Job,
                    &args,
                    &ctx,
                    tessera_proto::PermissionMode::ReadOnly
                ),
                Risk::Block { .. }
            ));
            assert!(
                Job.run(args, &ctx).await.is_error,
                "run must also enforce own-session scope"
            );
        }
        assert!(
            jobs().lock().contains_key(&own.id),
            "reading a pending job removed it"
        );
    }

    #[tokio::test]
    async fn repeated_kill_and_wait_keep_draining_record_until_final_exit_is_published() {
        let (ctx, _dir) = crate::engine::test_support::read_only_ctx().await;
        let job = recorded_job(&crate::util::new_id(), &ctx.session_id, None, false);
        job.kill.cancel();
        jobs().lock().insert(job.id.clone(), job.clone());
        ctx.cancel.cancel();
        assert!(!publication_complete(&job));
        assert!(
            cleanup_state(&job)
                .unwrap()
                .contains("Tree cleaned up; output still draining")
        );
        assert!(
            !cleanup_state(&job)
                .unwrap()
                .contains("cleanup still running")
        );
        for action in ["kill", "kill", "wait"] {
            let result = Job
                .run(json!({"action": action, "id": job.id, "timeout": 1}), &ctx)
                .await;
            assert!(!result.is_error, "{action}: {result:?}");
            assert!(tessera_proto::plain_text(&result.content).contains("output still draining"));
            assert!(
                jobs().lock().contains_key(&job.id),
                "{action} removed the record before final drain/exit"
            );
        }
        // Drain can still append output until it publishes exit. Retention
        // and repeated kill must not discard that final output/state.
        job.output.lock().push_str("\nlast drained line");
        *job.end.lock() = Some(JobEnd::Local(0));
        job.done.notify_waiters();
        assert!(publication_complete(&job));
        assert!(
            !cleanup_state(&job)
                .unwrap()
                .contains("output still draining")
        );
        let result = Job.run(json!({"action": "wait", "id": job.id}), &ctx).await;
        assert!(tessera_proto::plain_text(&result.content).contains("last drained line"));
        assert!(!jobs().lock().contains_key(&job.id));
    }

    #[test]
    fn wait_removal_rechecks_pending_publication_in_registry_critical_section() {
        let job = recorded_job("wait-pending-race", "fixture", Some(0), false);
        *job.stopped.lock() = None; // normal completed command, not yet stopped
        let all = Arc::new(Mutex::new(HashMap::from([(job.id.clone(), job.clone())])));
        let (snapshot_ready, snapshot_taken) = std::sync::mpsc::channel();
        let (publication_ready, published) = std::sync::mpsc::channel();
        let (wait_job, wait_all) = (job.clone(), all.clone());
        let waiter = std::thread::spawn(move || {
            assert!(publication_complete(&wait_job)); // original stale snapshot
            snapshot_ready.send(()).unwrap();
            published.recv_timeout(Duration::from_secs(2)).unwrap();
            remove_published_locked(&mut wait_all.lock(), &wait_job)
        });
        snapshot_taken.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(publish_stop_locked(&mut all.lock(), &job));
        publication_ready.send(()).unwrap();
        assert!(
            !waiter.join().unwrap(),
            "wait removed the newly pending cleanup"
        );
        assert!(all.lock().contains_key(&job.id));
        assert!(cleanup_pending(&job));
        *job.stopped.lock() = Some(Stopped::default());
        assert!(remove_published_locked(&mut all.lock(), &job));
    }

    #[test]
    fn only_the_newest_finished_jobs_are_kept() {
        let job = |n: u64, exited: bool| {
            Arc::new(BgJob {
                id: format!("j{n}"),
                asked: Instant::now() + Duration::from_secs(n),
                end: Mutex::new(exited.then_some(JobEnd::Local(0))),
                ..BgJob::new("s", None, "true".into(), false)
            })
        };
        let mut all: HashMap<String, Arc<BgJob>> = HashMap::new();
        for n in 0..10 {
            let j = job(n, n % 2 == 0);
            all.insert(j.id.clone(), j);
        }
        drop_oldest_finished(&mut all, 3);
        let mut left: Vec<&str> = all.keys().map(String::as_str).collect();
        left.sort();
        // Every running one stays; of the finished (0 2 4 6 8), the newest three.
        assert_eq!(left, ["j1", "j3", "j4", "j5", "j6", "j7", "j8", "j9"]);
        // An ended command is still addressable while cleanup is pending,
        // even when the finished-job retention budget is zero.
        let pending = job(10, true);
        *pending.stopped.lock() = Some(Stopped {
            pending: true,
            ..Default::default()
        });
        all.insert(pending.id.clone(), pending.clone());
        drop_oldest_finished(&mut all, 0);
        assert!(all.contains_key(&pending.id));
        assert!(
            cleanup_state(&pending)
                .unwrap()
                .contains("Stopped; cleanup still running (job `j10`)")
        );
        *pending.stopped.lock() = Some(Stopped {
            not_checked: true,
            incomplete: true,
            ..Default::default()
        });
        assert!(!cleanup_pending(&pending));
        assert!(
            cleanup_state(&pending)
                .unwrap()
                .contains("cleanup not checked")
        );
        // A completed cleanup still retains its record while output drains.
        *pending.end.lock() = None;
        assert!(!publication_complete(&pending));
        assert!(
            cleanup_state(&pending)
                .unwrap()
                .contains("Cleanup attempt finished; output still draining")
        );
        drop_oldest_finished(&mut all, 0);
        assert!(all.contains_key(&pending.id));
        *pending.end.lock() = Some(JobEnd::Local(-9));
        assert!(publication_complete(&pending));
        drop_oldest_finished(&mut all, 0);
        assert!(!all.contains_key(&pending.id));
    }

    #[test]
    fn incomplete_cleanup_state_is_separate_from_exit_code_and_names_joined_limits() {
        let job = BgJob {
            process: OnceLock::from(Process {
                joined_namespace: true,
                ..process(0)
            }),
            end: Mutex::new(Some(JobEnd::Local(-9))),
            stopped: Mutex::new(Some(Stopped {
                incomplete: true,
                joined_namespace: true,
                left: vec![-1],
                ..Default::default()
            })),
            ..BgJob::new("s", None, "true".into(), false)
        };
        let state = cleanup_state(&job).unwrap();
        assert!(
            state.contains("stopped; some processes could not be checked"),
            "{state}"
        );
        assert!(state.contains("best-effort, not namespace-wide"), "{state}");
        assert!(!state.contains("pid -1"));
        assert!(!state.contains("nothing it started"));
        assert_eq!(job.local_exit(), Some(-9));
        for remaining in [0, 2] {
            let text = killed_text(
                "owned-job",
                false,
                &Stopped {
                    remaining: Some(remaining),
                    ..Default::default()
                },
            );
            assert!(text.contains("Windows Job checked"));
            assert_eq!(text.contains("no processes still running"), remaining == 0);
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_expiry_keeps_pending_job_addressable_until_final_cleanup() {
        if !cleanup_fixture(
            "tools::bash::tests::stop_expiry_keeps_pending_job_addressable_until_final_cleanup",
        ) {
            return;
        }
        let (_temp, job) = job_in_temp("exec /bin/sleep 3039").await;
        let tree = job.tree().unwrap().clone();
        let (locked, ready) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = tree.lock();
            locked.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(350));
        });
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        let done = job.done.notified();
        request_stop(&job);
        assert!(
            tokio::time::timeout(Duration::from_millis(40), done)
                .await
                .is_err()
        );
        assert!(cleanup_pending(&job));
        assert!(
            cleanup_state(&job)
                .unwrap()
                .contains("cleanup still running")
        );
        assert!(jobs().lock().contains_key(&job.id));
        holder.join().unwrap();
        if job.end.lock().is_none() {
            tokio::time::timeout(Duration::from_secs(8), job.done.notified())
                .await
                .unwrap();
        }
        assert!(!cleanup_pending(&job));
        assert!(
            !cleanup_state(&job)
                .unwrap()
                .contains("cleanup still running")
        );
        assert!(
            jobs().lock().contains_key(&job.id),
            "final result should remain readable"
        );
        jobs().lock().remove(&job.id);
        reaped_disappearance(&[job.pid() as i32]);
    }
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn observer_mutex_wait_does_not_block_tokio_heartbeat() {
        if !cleanup_fixture(
            "tools::bash::tests::observer_mutex_wait_does_not_block_tokio_heartbeat",
        ) {
            return;
        }
        let (_temp, job) = job_in_temp("exec /bin/sleep 3038").await;
        let tree = job.tree().unwrap().clone();
        let (locked, ready) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = tree.lock();
            locked.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(300));
        });
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        let start = Instant::now();
        tokio::time::sleep(Duration::from_millis(80)).await;
        // With the observer running tree.lock() on this sole worker, this
        // timer cannot be polled until the 300ms holder releases it.
        assert!(
            start.elapsed() < Duration::from_millis(250),
            "observer blocked Tokio for {:?}",
            start.elapsed()
        );
        holder.join().unwrap();
        let done = job.done.notified();
        job.kill.cancel();
        tokio::time::timeout(Duration::from_secs(8), done)
            .await
            .unwrap();
        reaped_disappearance(&[job.pid() as i32]);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn external_guard_drop_cleans_error_timeout_and_cancelled_calls() {
        if !cleanup_fixture(
            "tools::bash::tests::external_guard_drop_cleans_error_timeout_and_cancelled_calls",
        ) {
            return;
        }
        for case in ["error", "timeout", "cancel"] {
            let mut child = std::process::Command::new("/bin/sleep")
                .arg("30")
                .spawn()
                .unwrap();
            let pid = child.id();
            let guard = ChildTree::capture(pid);
            assert!(
                guard.tree.is_some(),
                "fixture failed to capture child handle"
            );
            match case {
                "error" => {
                    let failure = async move {
                        let _guard = guard;
                        Err::<(), _>("fixture I/O failure")
                    }
                    .await;
                    assert!(failure.is_err());
                }
                "timeout" => {
                    assert!(
                        tokio::time::timeout(Duration::from_millis(20), async move {
                            let _guard = guard;
                            std::future::pending::<()>().await;
                        })
                        .await
                        .is_err()
                    );
                }
                _ => {
                    let (started, ready) = tokio::sync::oneshot::channel();
                    let task = tokio::spawn(async move {
                        let _guard = guard;
                        let _ = started.send(());
                        std::future::pending::<()>().await;
                    });
                    ready.await.unwrap();
                    task.abort();
                    assert!(task.await.unwrap_err().is_cancelled());
                }
            }
            let until = Instant::now() + Duration::from_secs(5);
            while child.try_wait().unwrap().is_none() {
                if Instant::now() >= until {
                    let _ = child.kill();
                    let _ = wait_child(&mut child);
                    panic!("{case}: dropped guard left child running");
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            reaped_disappearance(&[pid as i32]);
        }
        // Accepted completion is the only way to discard ownership without
        // cleanup; the test itself remains responsible for this live child.
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        ChildTree::capture(child.id()).disarm();
        tokio::time::sleep(Duration::from_millis(30)).await;
        let still_running = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = wait_child(&mut child);
        assert!(still_running, "disarmed guard killed an accepted child");
        reaped_disappearance(&[child.id() as i32]);
    }

    #[test]
    fn only_named_non_secret_environment_is_inherited() {
        let names = [
            "PATH",
            "HOME",
            "LC_ALL",
            "CARGO_HOME",
            "RUSTUP_HOME",
            "VIRTUAL_ENV",
            "SSH_AUTH_SOCK",
            "XDG_CONFIG_DIRS",
            "CLAUDE_CODE_GIT_BASH_PATH",
            "AWS_SECRET_ACCESS_KEY",
            "GITHUB_TOKEN",
            "OTHER_VALUE",
            "BASH_ENV",
            "NODE_OPTIONS",
            "TESSERA_HOME",
        ];
        let inherited = || names.iter().map(|n| ((*n).into(), "fixture".into()));
        let clean = agent_environment(inherited(), &[]);
        for name in &names[..9] {
            assert!(clean.iter().any(|(k, _)| k == name));
        }
        for name in &names[9..] {
            assert!(!clean.iter().any(|(k, _)| k == name));
        }
        let extra = agent_environment(inherited(), &["OTHER_VALUE".into(), "TESSERA_HOME".into()]);
        assert!(extra.iter().any(|(k, _)| k == "OTHER_VALUE"));
        assert!(!extra.iter().any(|(k, _)| k == "TESSERA_HOME"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleared_environment_keeps_explicit_harness_and_vault_values() {
        let mut cmd = tokio::process::Command::new("/usr/bin/env");
        cmd.env("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1")
            .env("TESSERA", "1");
        withhold_env(&mut cmd);
        cmd.env("FIXTURE_KEY", "requested-value");
        let out = String::from_utf8(cmd.output().await.unwrap().stdout).unwrap();
        assert!(out.contains("CLAUDE_CODE_ENABLE_TODO_TOOLS=1\n"));
        assert!(out.contains("TESSERA=1\n"));
        assert!(out.contains("FIXTURE_KEY=requested-value\n"));
        let expected = agent_environment(std::env::vars_os(), &[]);
        assert!(out.lines().all(|line| {
            let k = line.split_once('=').unwrap().0;
            ["CLAUDE_CODE_ENABLE_TODO_TOOLS", "TESSERA", "FIXTURE_KEY"].contains(&k)
                || expected.iter().any(|(name, _)| name == k)
        }));
    }

    #[test]
    fn provider_keys_are_not_inherited_but_vault_secrets_are() {
        let mut cmd = shell_command("true", None);
        withhold_env(&mut cmd);
        cmd.env("OPENAI_API_KEY", "from-the-vault");
        let envs: HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_os_string(), v.map(|v| v.to_os_string())))
            .collect();
        assert!(!envs.contains_key(std::ffi::OsStr::new("ANTHROPIC_API_KEY")));
        assert!(!envs.contains_key(std::ffi::OsStr::new("TESSERA_HOME")));
        assert_eq!(
            envs.get(std::ffi::OsStr::new("OPENAI_API_KEY")),
            Some(&Some("from-the-vault".into()))
        );
    }

    /// What an agent starts runs nicer than the server, so it can't starve it.
    #[cfg(target_os = "linux")]
    #[test]
    fn agent_commands_run_below_the_server() {
        let ours = std::fs::read_to_string("/proc/self/stat").unwrap();
        let nice = |stat: &str| -> i64 {
            // Fields after the ")" that ends the command name; niceness is field 19.
            let rest = &stat[stat.rfind(')').unwrap() + 2..];
            rest.split_whitespace().nth(16).unwrap().parse().unwrap()
        };
        let mut cmd = std::process::Command::new("cat");
        cmd.arg("/proc/self/stat");
        // SAFETY: only system calls on the child itself.
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(|| {
                yield_to_server();
                Ok(())
            });
        }
        let out = String::from_utf8(cmd.output().unwrap().stdout).unwrap();
        assert_eq!(nice(&out), (nice(&ours) + 10).min(19), "{out}");
    }

    #[test]
    fn ansi_is_stripped() {
        assert_eq!(
            strip_ansi("\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\ndone"),
            "red\n100%\ndone"
        );
    }
}
