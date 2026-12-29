//! The line for what agents run on this computer.
//!
//! A processor that forty programs fight over gets no more done than one that works through them, and often less:
//! threads wait for threads that wait themselves, and the memory runs out. So a command that needs the processor
//! starts while there is room for it, and waits for its turn when there is none. One that hardly needs it
//! (`git status`, `ls`) starts at once however much runs, and so does one that turned out to be quick before.
//!
//! Of a new one nobody knows that yet. Most are over in a moment, and somebody waits for each of them. So they start on
//! a full machine too, as many at once as the last new ones allow: did most of those need the processor, or hardly any?
//! After two seconds it is known of each.
//!
//! Nobody waits for ever. Something of ours always runs, a chat with nothing at work comes before one that has, but
//! whoever was passed by often enough is the next. And now and then one is let in although there is no room, more
//! rarely the more there is to do already.
//!
//! While there is room nothing is watched: when a command starts, the machine's counters and each command's own are
//! read once, and the difference to the last time tells what is in use. Only while something waits this happens twice
//! a second, and the first in line does it for all.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::{Notify, oneshot};

use crate::load::Reading;

mod threads;
mod words;

#[cfg(test)]
pub(crate) use threads::THREADS;
#[cfg(not(test))]
pub(super) use threads::THREADS;
pub(crate) use threads::{Threads, limit};
pub(crate) use words::runs_on;

/// So long after its start nobody can say yet what a command takes.
const NEW: Duration = Duration::from_secs(2);
/// Below this share of one processor a command doesn't count.
const BUSY: f64 = 0.35;
/// A command that needed less processor time than this in all was quick, in seconds.
const QUICK: f64 = 1.5;
/// There is room for one more while this much of a processor is free.
const ROOM: f64 = 0.5;
/// Two looks less than this apart tell nothing: the machine counts in hundredths of a second.
const APART: Duration = Duration::from_millis(200);
/// A look this long ago says little about now.
const STALE: Duration = Duration::from_secs(5);
/// How often the first in line looks.
const TICK: Duration = Duration::from_millis(500);
/// So many that came later may go before a command, for each one its chat has at work. The other: before one of which
/// nobody knows whether it needs the processor at all.
const PASSED: usize = 8;
const PASSED_UNKNOWN: usize = 2;
/// Whatever runs, one more may start when nothing has for so many seconds. The first ones of many chats share that,
/// down to a minute each.
const LONGEST: f64 = 600.0;
const LEAST: f64 = 60.0;
/// The odds that a new command needs the processor, as long as nothing is known of others.
const EVEN: f64 = 0.5;
/// However few of the last ones did, the next may.
const RARE: f64 = 0.02;
/// New ones start on any machine, however full, while no more of them than this will need it by the odds.
const ALWAYS: f64 = 0.1;
/// Of so many commands it is remembered what they needed.
const KNOWN: usize = 1024;

/// What a command can be asked for, in seconds so far.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Spent {
    Working,
    /// Ready to work while others had the processor.
    HeldUp,
}
type Meter = Box<dyn Fn(Spent) -> Option<f64> + Send>;

/// Where a command runs. For now that is always this computer. Sending one to another of the user's begins here.
pub(crate) enum Place {
    Here,
}

/// Its turn has come.
pub(crate) struct Turn {
    /// To be kept as long as the command runs.
    pub(crate) ticket: Ticket,
    /// How many threads it should use: `None` if it may decide that by itself.
    pub(crate) threads: Option<Threads>,
    pub(crate) place: Place,
}

/// One command from its start to its end.
pub(crate) struct Ticket(u64);

impl Ticket {
    /// It runs now, and this is what it has used of the processor. (Asked while the line is locked: it must not
    /// come back here.)
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    pub(crate) fn meter(&self, meter: impl Fn(Spent) -> Option<f64> + Send + 'static) {
        if let Some(running) = QUEUE.lock().running.get_mut(&self.0) {
            running.meter = Some(Box::new(meter));
        }
    }

    /// Its call ends at once and the command goes on: how long it takes can't be learned from that.
    pub(crate) fn goes_on(&self) {
        if let Some(running) = QUEUE.lock().running.get_mut(&self.0) {
            running.goes_on = true;
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        QUEUE.lock().end(self.0, Instant::now());
    }
}

static QUEUE: LazyLock<Mutex<Queue>> = LazyLock::new(Default::default);

/// Get in line. What hardly needs the processor, or finds room, has its turn at once. `chat`: a helper's is the one it
/// works for. `may`: whether it may start anything now (not while the server winds down); the answer comes at once.
pub(crate) fn line_up(
    command: &str,
    chat: &str,
    may: impl Fn() -> bool + Send + 'static,
) -> Waiting {
    let command = Command::new(command, chat);
    let (tell, go) = oneshot::channel();
    let first = Arc::new(Notify::new());
    let mut queue = QUEUE.lock();
    let (id, now) = (queue.number(), Instant::now());
    if !command.light {
        queue.look(now);
    }
    let waiter = Waiter {
        command,
        passed: 0,
        may: Box::new(may),
        tell,
        first: first.clone(),
    };
    queue.waiting.insert(id, waiter);
    queue.admit(now);
    drop(queue);
    Waiting { id, go, first }
}

/// A command that can't wait starts now: somebody else waits for it.
pub(crate) fn begin(command: &str) -> Turn {
    let command = Command::new(command, "");
    let mut queue = QUEUE.lock();
    let (id, now) = (queue.number(), Instant::now());
    queue.look(now);
    let threads = queue.threads(&command, now);
    queue.run(id, command, threads, false, now);
    drop(queue);
    Turn::here(id, threads)
}

/// A program that runs commands itself (Claude Code) starts whenever it has to. It counts with what all of them use.
/// Nothing is said to it of threads: it lives for many turns, and what is right now would hold for all its commands.
pub(crate) fn begin_host(chat: &str) -> Ticket {
    let command = Command {
        chat: chat.into(),
        light: true,
        exact: 0,
        alike: None,
    };
    let mut queue = QUEUE.lock();
    let (id, now) = (queue.number(), Instant::now());
    queue.run(id, command, None, false, now);
    Ticket(id)
}

/// The chats somebody has open in front of them now.
pub(crate) fn looked_at(chats: HashSet<String>) {
    {
        let mut queue = QUEUE.lock();
        if queue.looked_at == chats {
            return;
        }
        queue.looked_at = chats.clone();
    }
    crate::groups::favor(&chats);
}

impl Turn {
    fn here(id: u64, threads: Option<Threads>) -> Self {
        Self {
            ticket: Ticket(id),
            threads,
            place: Place::Here,
        }
    }
}

/// A place in the line. Who drops it leaves the line.
pub(crate) struct Waiting {
    id: u64,
    go: oneshot::Receiver<Turn>,
    /// It is the first now.
    first: Arc<Notify>,
}

impl Waiting {
    /// Its turn, if that has come already.
    pub(crate) fn now(&mut self) -> Option<Turn> {
        self.go.try_recv().ok()
    }

    /// Whoever stops waiting for this may go on later. It is there only once.
    pub(crate) async fn turn(&mut self) -> Turn {
        loop {
            // Whoever becomes the first goes on with the half second of the one before.
            let next = {
                let queue = QUEUE.lock();
                let last = queue.looks[1].map_or(TICK, |last| last.at.elapsed());
                (queue.first == Some(self.id)).then(|| TICK.saturating_sub(last))
            };
            tokio::select! {
                biased;
                Ok(turn) = &mut self.go => return turn,
                _ = self.first.notified() => {}
                _ = tokio::time::sleep(next.unwrap_or_default()), if next.is_some() => {
                    let mut queue = QUEUE.lock();
                    let now = Instant::now();
                    queue.look(now);
                    queue.admit(now);
                }
            }
        }
    }
}

impl Drop for Waiting {
    /// (A turn that had come and wasn't taken ends with the channel.)
    fn drop(&mut self) {
        let mut queue = QUEUE.lock();
        if queue.waiting.remove(&self.id).is_some() {
            queue.wake_first();
        }
    }
}

/// A command as the line knows it. Of its words only numbers are kept.
struct Command {
    chat: Arc<str>,
    /// Hardly uses the processor, by what it is (`git status`, `sleep`).
    light: bool,
    /// This command, whatever numbers are in it.
    exact: u64,
    /// The same programs with the same first words (`cargo test`).
    alike: Option<u64>,
}

impl Command {
    fn new(command: &str, chat: &str) -> Self {
        Self {
            chat: chat.into(),
            light: words::light(command),
            exact: words::number_of(command),
            alike: words::alike(command).map(|words| words::number_of(&words)),
        }
    }

    /// By which it is remembered, the closest first.
    fn names(&self) -> [Option<u64>; 2] {
        [Some(self.exact), self.alike]
    }

    fn is_like(&self, other: &Command) -> bool {
        self.exact == other.exact || (self.alike.is_some() && self.alike == other.alike)
    }
}

/// What is known of a command before it runs.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    /// Hardly needs the processor, or only for a moment.
    Light,
    Unknown,
    /// Needs so many processors for so many seconds.
    Heavy {
        processors: f64,
        lasts: f64,
    },
}

/// What a command needed the last times.
struct Known {
    /// Processor time in all, in seconds.
    secs: f64,
    /// Processors on average.
    processors: f64,
    /// When it was last of use: the older ones are forgotten first.
    used: u64,
}

/// Of the last commands that were new: how many turned out to need the processor.
struct Odds {
    share: f64,
    at: Option<Instant>,
}

impl Odds {
    /// The longer ago that was, the less it says about the next one.
    fn now(&self, now: Instant) -> f64 {
        let ago = (self.at).map_or(0.0, |at| now.saturating_duration_since(at).as_secs_f64());
        (EVEN + (self.share - EVEN) * 0.5f64.powf(ago / 600.0)).max(RARE)
    }

    fn saw(&mut self, heavy: bool, now: Instant) {
        let this = if heavy { 1.0 } else { 0.0 };
        self.share = self.now(now) * 0.9 + this * 0.1;
        self.at = Some(now);
    }
}

struct Running {
    command: Command,
    since: Instant,
    /// Processors it will need, by what is known. If nothing is, the odds that it needs one.
    expected: f64,
    known: bool,
    /// It was new, and by now counts among those that needed the processor or those that didn't.
    judged: bool,
    /// It is known to need the processor, or was let in without room: those that came before it and still wait were
    /// told that it went first.
    counts: bool,
    /// As many processors as it was told it may use.
    told: f64,
    meter: Option<Meter>,
    /// When it was last looked at, and what it had used by then.
    seen: (Instant, f64),
    /// The same for the time others held it up.
    held_up: (Instant, f64),
    /// Processors in use between the last two looks.
    takes: Option<f64>,
    /// What it would have taken if nobody had held it up.
    wants: f64,
    /// Needs the processor: by what is known, and later by what it does.
    heavy: bool,
    /// It was seen to.
    proven: bool,
    goes_on: bool,
}

impl Running {
    fn is_new(&self, now: Instant) -> bool {
        now - self.since < NEW
    }

    /// Nobody can say yet whether it needs the processor.
    fn is_unclear(&self, now: Instant) -> bool {
        !self.known && !self.judged && self.heavy && self.is_new(now)
    }

    /// Processors it will be using before long, for one that starts beside it: what is likely, and at most.
    fn may_take(&self, next: &Command, now: Instant) -> (f64, f64) {
        if !self.is_new(now) {
            // One that can't be measured counts as part of what else the machine does.
            let takes = self.takes.unwrap_or(0.0);
            (takes, takes)
        } else if !self.heavy {
            (0.0, 0.0)
        } else if self.known {
            (self.expected, self.expected)
        } else if self.command.is_like(next) {
            // Many of the same at once: this one does what the next may do.
            (self.told, self.told)
        } else {
            // It needs one processor by the odds, and may take all it was told.
            (self.expected, self.told)
        }
    }

    /// Processors it needs, as far as that can be told.
    fn needs(&self, now: Instant) -> f64 {
        let takes = self.takes.unwrap_or(0.0);
        if self.heavy && self.is_new(now) {
            takes.max(self.expected)
        } else {
            takes
        }
    }

    /// Read what it has used by now. `full`: nothing was free meanwhile. True: it needs the processor, and that is
    /// news.
    fn look(&mut self, now: Instant, full: bool) -> bool {
        let old = !self.is_new(now);
        let ask = |spent| self.meter.as_ref().and_then(|meter| meter(spent));
        let rate = |(at, before): (Instant, f64), total: f64| {
            let secs = (now - at).as_secs_f64();
            (secs > 0.0).then(|| (total - before).max(0.0) / secs)
        };
        let Some((used, takes)) =
            ask(Spent::Working).and_then(|used| Some((used, rate(self.seen, used)?)))
        else {
            // Nobody will ever know.
            self.heavy &= !old || self.proven;
            return false;
        };
        // Little may be all it got. (What only wakes up now and then has to wait at times too, but not all the time.)
        let hardly = takes < 0.05;
        let little = old && takes < BUSY && (full || !hardly);
        let held_up = little.then(|| ask(Spent::HeldUp)).flatten();
        let more = held_up.and_then(|total| rate(self.held_up, total));
        if let Some(total) = held_up {
            self.held_up = (now, total);
        }
        self.seen = (now, used);
        self.takes = Some(takes);
        self.wants = takes + more.unwrap_or(0.0);
        if !old {
            return false;
        }
        let busy = self.wants >= if hardly { 0.9 } else { BUSY };
        // Where nobody can say what held it up, a full machine did.
        let nobody_can = held_up.is_none() && !hardly;
        self.heavy = busy || (self.heavy && little && full && nobody_can);
        let news = busy && !self.proven;
        self.proven |= busy;
        news
    }
}

struct Waiter {
    command: Command,
    /// How many started that came later.
    passed: usize,
    may: Box<dyn Fn() -> bool + Send>,
    tell: oneshot::Sender<Turn>,
    first: Arc<Notify>,
}

/// One in line that may be the next.
struct Next<'a> {
    id: u64,
    command: &'a Command,
    /// Others went before it often enough.
    passed: bool,
    /// Processors its chat has at work already.
    share: f64,
    looked_at: bool,
}

/// How full the machine is.
#[derive(Clone, Copy, Debug)]
struct Room {
    cores: f64,
    /// Processors nobody uses.
    free: f64,
    /// Our commands that need the processor, each as one at least, and what others use of it.
    crowd: f64,
    /// Our commands that need the processor. New ones count by the odds, here as above.
    heavy: f64,
    /// Those of which nobody can say yet, and how many of them need it by the odds.
    unclear: (usize, f64),
    /// There is memory for something big.
    memory: bool,
}

struct Queue {
    next: u64,
    running: BTreeMap<u64, Running>,
    waiting: BTreeMap<u64, Waiter>,
    /// Who was told to look for the others.
    first: Option<u64>,
    /// The last two looks at the machine.
    looks: [Option<Reading>; 2],
    /// What those took at the last look that ended since, in processors.
    gone: f64,
    /// What they used after it, in seconds. `None`: one of them can't be asked any more.
    ended: Option<f64>,
    /// What had ended by the last look took between the last two, in processors.
    past: Option<f64>,
    memory: bool,
    odds: Odds,
    known: HashMap<u64, Known>,
    /// Counts what was learned.
    uses: u64,
    looked_at: HashSet<String>,
}

impl Default for Queue {
    fn default() -> Self {
        Self {
            next: 0,
            running: BTreeMap::new(),
            waiting: BTreeMap::new(),
            first: None,
            looks: [None, None],
            gone: 0.0,
            ended: Some(0.0),
            past: Some(0.0),
            memory: true,
            odds: Odds {
                share: EVEN,
                at: None,
            },
            known: HashMap::new(),
            uses: 0,
            looked_at: HashSet::new(),
        }
    }
}

impl Queue {
    fn number(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    /// Read what the machine and each command have used by now.
    fn look(&mut self, now: Instant) {
        if self.looks[1].is_some_and(|last| now - last.at < APART) {
            return;
        }
        self.memory = crate::budget::memory_for_more();
        self.looked(Reading::now(), now);
    }

    fn looked(&mut self, machine: Reading, now: Instant) {
        let apart = self.looks[1].map_or(0.0, |last| (machine.at - last.at).as_secs_f64());
        self.looks = [self.looks[1], Some(machine)];
        self.gone = 0.0;
        let ended = self.ended.replace(0.0);
        self.past = ended.map(|used| if apart > 0.0 { used / apart } else { 0.0 });
        let busy = self.busy().map(|(_, busy)| busy);
        let full = busy.is_some_and(|busy| busy > machine.cores() * 0.9);
        // Others like one that is at it needn't start to show the same.
        let at_it: Vec<_> = (self.running.values_mut())
            .filter_map(|running| {
                let wants = if running.look(now, full) {
                    running.wants
                } else {
                    0.0
                };
                (running.proven && !running.command.light)
                    .then(|| (running.command.names(), running.seen.1, wants))
            })
            .collect();
        for (names, used, wants) in at_it {
            self.learn(names, used, wants, true);
        }
        let mut went_first = Vec::new();
        for (id, running) in &mut self.running {
            let clear = running.proven || !running.is_new(now);
            if clear && !running.known && !running.judged {
                running.judged = true;
                // (Of one that can't be measured only this can be said: it wasn't over in a moment.)
                let heavy = running.proven || running.takes.is_none();
                self.odds.saw(heavy, now);
                if running.proven && !std::mem::replace(&mut running.counts, true) {
                    went_first.push(*id);
                }
            }
        }
        for id in went_first {
            self.passes(id);
        }
    }

    /// Whoever came before this one and still waits was passed by.
    fn passes(&mut self, id: u64) {
        for (_, waiter) in self.waiting.range_mut(..id) {
            waiter.passed += 1;
        }
    }

    /// The time between the last two looks, and how many processors were busy in it.
    fn busy(&self) -> Option<(Duration, f64)> {
        let [Some(before), Some(last)] = &self.looks else {
            return None;
        };
        Some((last.at - before.at, last.busy_since(before)?))
    }

    /// Processors in use by what isn't ours, as far as that can be told. True: that includes those of ours that run for
    /// longer already.
    fn others(&self, now: Instant) -> Option<(f64, bool)> {
        let takes = |all: bool| -> f64 {
            let ours = self.running.values().filter(|r| all || r.is_new(now));
            ours.filter_map(|running| running.takes).sum()
        };
        if let Some(((apart, busy), past)) = self.busy().zip(self.past)
            && apart <= STALE
        {
            return Some(((busy - past - self.gone - takes(true)).max(0.0), false));
        }
        // What something took on average for so long says little about now. The kernel can tell, for all together. (Of
        // one moment: there is always something small at it.)
        let wanted = self.looks[1].and_then(|last| last.wanted())? - 1.0;
        Some(((wanted - self.gone - takes(false)).max(0.0), true))
    }

    fn threads(&self, command: &Command, now: Instant) -> Option<Threads> {
        let last = self.looks[1].as_ref()?;
        // Where there is no telling, only what began just now counts. (On a full machine this one had to wait, and then
        // the last look isn't long ago.)
        let (others, all) = self.others(now).unwrap_or((0.0, true));
        let rest = |takes: fn((f64, f64)) -> f64| {
            let running = self.running.values().filter(|r| !all || r.is_new(now));
            let ours = running.map(|running| takes(running.may_take(command, now)));
            let (free, busy) = ours.fold((last.cores() - others, 0), |(free, busy), takes| {
                (free - takes, busy + usize::from(takes >= BUSY))
            });
            (free, busy + others.round() as usize)
        };
        threads::advice(last.on, last.cores(), rest(|two| two.0), rest(|two| two.1))
    }

    fn room(&self, now: Instant) -> Room {
        let (others, all) = self.others(now).unwrap_or_else(|| {
            // The average since the last look is better than nothing: the next look comes soon.
            let ours = self.running.values().filter_map(|running| running.takes);
            let busy = self.busy().map_or(0.0, |(_, busy)| busy);
            let past = self.past.unwrap_or(0.0) + self.gone;
            ((busy - past - ours.sum::<f64>()).max(0.0), false)
        });
        let cores = self.looks[1].map_or(1.0, |last| last.cores());
        let mut room = Room {
            cores,
            free: cores - others,
            crowd: others,
            heavy: 0.0,
            unclear: (0, 0.0),
            memory: self.memory,
        };
        for running in self.running.values() {
            let counted = all && !running.is_new(now);
            let need = if counted { 0.0 } else { running.needs(now) };
            room.free -= need;
            if running.heavy {
                let unclear = running.is_unclear(now);
                let one = if unclear { running.expected } else { 1.0 };
                room.heavy += one;
                room.crowd += if counted { 0.0 } else { need.max(one) };
                if unclear {
                    room.unclear = (room.unclear.0 + 1, room.unclear.1 + one);
                }
            }
        }
        room
    }

    /// The same for one that stands in line. What is like it does the same: if it needs the processor, they all do.
    fn room_for(&self, command: &Command, room: &Room, now: Instant) -> Room {
        let mut room = *room;
        if room.unclear.0 > 0 {
            let alike = self.running.values().filter(|r| r.is_unclear(now));
            for running in alike.filter(|running| running.command.is_like(command)) {
                let more = (1.0 - running.needs(now)).max(0.0);
                room.free -= more;
                room.crowd += more;
                room.heavy += 1.0 - running.expected;
                room.unclear.1 += 1.0 - running.expected;
            }
        }
        room
    }

    fn kind(&self, command: &Command) -> Kind {
        if command.light {
            return Kind::Light;
        }
        let mut names = command.names().into_iter().flatten();
        match names.find_map(|name| self.known.get(&name)) {
            None => Kind::Unknown,
            Some(known) if known.secs < QUICK || known.processors < BUSY => Kind::Light,
            Some(known) => Kind::Heavy {
                processors: known.processors,
                lasts: known.secs / known.processors,
            },
        }
    }

    /// Remember what a command needed. The last time counts as much as all before; `busy`: it is at it right now.
    fn learn(&mut self, names: [Option<u64>; 2], secs: f64, processors: f64, busy: bool) {
        self.uses += 1;
        for name in names.into_iter().flatten() {
            let known = self.known.entry(name).or_insert(Known {
                secs,
                processors,
                used: 0,
            });
            known.used = self.uses;
            if busy {
                known.secs = known.secs.max(secs).max(QUICK);
                known.processors = known.processors.max(processors);
            } else {
                known.secs = (known.secs + secs) / 2.0;
                known.processors = (known.processors + processors) / 2.0;
            }
        }
        if self.known.len() > KNOWN {
            let mut uses: Vec<u64> = self.known.values().map(|known| known.used).collect();
            let half = *uses.select_nth_unstable(KNOWN / 2).1;
            self.known.retain(|_, known| known.used > half);
        }
    }

    /// `in_time`: there was no room for it, but it was time to let one in.
    fn run(
        &mut self,
        id: u64,
        command: Command,
        threads: Option<Threads>,
        in_time: bool,
        now: Instant,
    ) {
        let on = self.looks[1].map_or(1.0, |last| last.on);
        let told = threads.and_then(|threads| threads.parts);
        let told = told.map_or(on, |parts| parts as f64);
        let kind = self.kind(&command);
        let (heavy, expected) = match kind {
            Kind::Light => (false, 0.0),
            Kind::Unknown => (true, self.odds.now(now)),
            Kind::Heavy { processors, .. } => (true, processors.min(told)),
        };
        let counts = in_time || matches!(kind, Kind::Heavy { .. });
        if counts {
            self.passes(id);
        }
        let running = Running {
            command,
            since: now,
            expected,
            known: kind != Kind::Unknown,
            judged: false,
            counts,
            told,
            meter: None,
            seen: (now, 0.0),
            held_up: (now, 0.0),
            takes: None,
            wants: 0.0,
            heavy,
            proven: false,
            goes_on: false,
        };
        self.running.insert(id, running);
    }

    fn end(&mut self, id: u64, now: Instant) {
        let Some(ran) = self.running.remove(&id) else {
            return;
        };
        self.gone += ran.takes.unwrap_or(0.0);
        let used = ran.meter.as_ref().and_then(|meter| meter(Spent::Working));
        // (One of a chat without a meter is part of what a program uses that goes on.)
        if ran.meter.is_some() || ran.command.chat.is_empty() {
            let since = (now - ran.seen.0).as_secs_f64();
            let late = used.map(|used| (used - ran.seen.1).max(0.0));
            let late = late.or(ran.takes.map(|takes| takes * since));
            self.ended = self.ended.zip(late).map(|(all, late)| all + late);
        }
        if !ran.command.light && !ran.goes_on {
            let secs = (now - ran.since).as_secs_f64().max(0.001);
            let seen = Some(ran.seen.1).filter(|used| *used > 0.0);
            // It can't be told any more, but in so short a time it wasn't much. (Of one without a meter nobody would
            // hear when it takes long the next time.)
            let short = secs < QUICK;
            let little = (short && ran.meter.is_some()).then_some(0.0);
            let used = used.or(seen).or(little);
            if !ran.known && !ran.judged {
                let heavy = |used: f64| used >= QUICK && used / secs >= BUSY;
                let heavy = used.map_or(!short, heavy);
                self.odds.saw(heavy, now);
                if heavy && !ran.counts {
                    self.passes(id);
                }
            }
            if let Some(used) = used {
                // On a full machine it got less than it needs.
                let held_up = ran.proven || (ran.heavy && ran.takes.is_some());
                let least = if held_up { ran.wants.max(BUSY) } else { 0.0 };
                let processors = (used / secs).max(least);
                self.learn(ran.command.names(), used, processors, false);
            }
        }
        self.admit(now);
    }

    /// Let in who may start now.
    fn admit(&mut self, now: Instant) {
        while let Some((id, in_time)) = self.next(now) {
            let Some(waiter) = self.waiting.remove(&id) else {
                break;
            };
            let threads = (!waiter.command.light)
                .then(|| self.threads(&waiter.command, now))
                .flatten();
            self.run(id, waiter.command, threads, in_time, now);
            if let Err(turn) = waiter.tell.send(Turn::here(id, threads)) {
                // It is leaving right now. The ticket would ask for the lock that is held here.
                std::mem::forget(turn.ticket);
                self.running.remove(&id);
            }
        }
        self.wake_first();
    }

    /// While something waits somebody has to look, and that is the first in line.
    fn wake_first(&mut self) {
        let first = self.waiting.first_key_value();
        let id = first.map(|(id, _)| *id);
        if id != self.first {
            self.first = id;
            if let Some((_, waiter)) = first {
                waiter.first.notify_one();
            }
        }
    }

    /// The next one that may start now. True: there is no room for it, but it is time to let one in.
    fn next(&self, now: Instant) -> Option<(u64, bool)> {
        if self.waiting.is_empty() {
            return None;
        }
        let room = self.room(now);
        // Processors each chat has at work.
        let mut at_work: HashMap<&str, f64> = HashMap::new();
        for running in self.running.values() {
            *at_work.entry(&running.command.chat).or_default() += running.needs(now);
        }
        let waiting = self.waiting.iter().filter(|(_, waiter)| (waiter.may)());
        let mut line: Vec<Next> = waiting
            .map(|(&id, waiter)| {
                let command = &waiter.command;
                let looked_at = self.looked_at.contains(&*command.chat);
                let work = at_work.get(&*command.chat).copied().unwrap_or(0.0);
                let passed = self.passed_over(id, waiter);
                Next {
                    id,
                    command,
                    passed,
                    // The one in front of the user's eyes gets twice as much.
                    share: if looked_at { work / 2.0 } else { work },
                    looked_at,
                }
            })
            .collect();
        let place = |next: &Next| if next.passed { -1.0 } else { next.share };
        line.sort_by(|a, b| place(a).total_cmp(&place(b)).then(a.id.cmp(&b.id)));
        line.into_iter().find_map(|next| {
            let room = self.room_for(next.command, &room, now);
            Some((next.id, self.lets_in(&next, &room, now)?))
        })
    }

    /// Whether it let others go first for long enough. (Those of its chat that came later don't make that longer.)
    fn passed_over(&self, id: u64, waiter: &Waiter) -> bool {
        let most = match self.kind(&waiter.command) {
            Kind::Unknown => PASSED_UNKNOWN,
            _ => PASSED,
        };
        waiter.passed >= most && {
            let before = self.running.range(..id).filter(|(_, running)| {
                running.heavy && running.command.chat == waiter.command.chat
            });
            waiter.passed >= most * before.count()
        }
    }

    /// Whether it may start now, and if so, whether only because it is time to let one in.
    fn lets_in(&self, next: &Next, room: &Room, now: Instant) -> Option<bool> {
        let kind = self.kind(next.command);
        let unknown = kind == Kind::Unknown;
        // Nothing else of its chat is at work, or it is its turn anyway.
        let first = next.share < BUSY || next.passed;
        let waited_for = next.share < BUSY && next.looked_at;
        if kind == Kind::Light || (waited_for && room.memory) {
            return Some(false);
        }
        // Each takes memory, and nobody knows how much: a few new ones at once, until it is clear what they are.
        let at_once = if room.memory {
            room.cores * 2.0 + 8.0
        } else {
            2.0
        };
        let (unclear, by_odds) = (room.unclear.0 as f64, room.unclear.1);
        if unknown && unclear >= at_once {
            return None;
        }
        // Another new one finds room only if all of them may turn out to need the processor.
        let more = if unknown { unclear - by_odds } else { 0.0 };
        let fits = room.free - more >= ROOM || room.heavy + more < room.cores / 4.0;
        // Something of ours always runs.
        if (fits && room.memory) || room.heavy < EVEN {
            return Some(false);
        }
        // There is no room.
        let rounds = (room.crowd - room.cores).max(0.0) / room.cores.max(1.0);
        let full = rounds + if room.memory { 0.0 } else { 1.5 };
        if unknown {
            let need = by_odds + self.odds.now(now);
            let may = (room.cores / 4.0).max(1.0) * 0.25f64.powf(full);
            if need <= may.max(ALWAYS) {
                return Some(false);
            }
        }
        // But what runs may never end, so now and then one comes in: the longer after the last one the more there is to
        // do. One that is over by now doesn't count.
        let apart = match kind {
            // Its chat has others at work: about as long as it takes itself.
            Kind::Heavy { lasts, .. } if !first => {
                let least = if room.memory { 1.0 } else { 10.0 };
                lasts.clamp(least, 60.0) * 4f64.powf(rounds)
            }
            Kind::Unknown if !first && !next.looked_at => 0.25 * 16f64.powf(full),
            _ => 0.25 * 4f64.powf(full),
        };
        let longest = if fits {
            // A processor is free. Only the memory is short, and may stay so.
            10.0
        } else if first && room.memory {
            (LONGEST / self.waiting.len().max(1) as f64).max(LEAST)
        } else {
            LONGEST
        };
        let apart = Duration::from_secs_f64(apart.min(longest));
        let new = self.running.iter().filter(|(id, running)| {
            let new = now.saturating_duration_since(running.since) < apart;
            let counts = running.counts || (unknown && running.is_unclear(now));
            // (One that was passed by often enough waits for none of those that did it.)
            new && running.heavy && counts && (!next.passed || **id < next.id)
        });
        // As many at a time as the machine is big.
        let most = if room.memory { room.cores / 16.0 } else { 1.0 };
        ((new.count() as f64) < most.floor().max(1.0)).then_some(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};

    /// A machine with `cores` processors, commands that use what they are said to, and a clock that is moved by hand.
    struct Machine {
        queue: Queue,
        now: Instant,
        cores: f64,
        /// How long its processors stood idle, all added up, in seconds.
        idle: f64,
        /// Processors somebody else wants.
        others: f64,
        /// How many processors each command wants, and what it has used, in millionths of a second.
        works: BTreeMap<u64, (f64, Arc<AtomicU64>)>,
        /// What it has to do in all, in seconds. The others never end by themselves.
        ends: BTreeMap<u64, f64>,
        told: BTreeMap<u64, oneshot::Receiver<Turn>>,
    }

    impl Machine {
        fn new(cores: f64) -> Self {
            let mut machine = Self {
                queue: Queue::default(),
                now: Instant::now(),
                cores,
                idle: 0.0,
                others: 0.0,
                works: BTreeMap::new(),
                ends: BTreeMap::new(),
                told: BTreeMap::new(),
            };
            machine.look();
            machine
        }

        fn look(&mut self) {
            let reading = Reading::for_test(self.now, self.cores, self.idle);
            self.queue.looked(reading, self.now);
        }

        fn ask(&mut self, chat: &str, command: &str, wants: f64) -> u64 {
            let (tell, go) = oneshot::channel();
            let id = self.queue.number();
            let waiter = Waiter {
                command: Command::new(command, chat),
                passed: 0,
                may: Box::new(|| true),
                tell,
                first: Default::default(),
            };
            self.queue.waiting.insert(id, waiter);
            self.told.insert(id, go);
            self.works.insert(id, (wants, Default::default()));
            self.queue.admit(self.now);
            self.started();
            id
        }

        fn started(&mut self) {
            for (id, go) in &mut self.told {
                if let Ok(turn) = go.try_recv() {
                    // Its end is said by hand here.
                    std::mem::forget(turn.ticket);
                    let used = self.works[id].1.clone();
                    let running = self.queue.running.get_mut(id).unwrap();
                    running.meter = Some(Box::new(move |spent| match spent {
                        Spent::Working => Some(used.load(Relaxed) as f64 / 1e6),
                        Spent::HeldUp => None,
                    }));
                }
            }
        }

        /// Time goes by. Every command gets what it wants, or its part of a full machine, and the first in line looks.
        fn pass_in(&mut self, secs: f64, step: f64) {
            for _ in 0..(secs / step) as usize {
                let works = self.works.iter();
                let works: Vec<_> = works.filter(|(id, _)| self.runs(**id)).collect();
                let wanted = self.others + works.iter().map(|(_, (wants, _))| wants).sum::<f64>();
                let part = (self.cores / wanted.max(0.001)).min(1.0);
                for (_, (wants, used)) in works {
                    used.fetch_add((wants * part * step * 1e6) as u64, Relaxed);
                }
                self.idle += (self.cores - wanted * part).max(0.0) * step;
                self.now += Duration::from_secs_f64(step);
                self.look();
                self.queue.admit(self.now);
                self.started();
            }
        }

        fn pass(&mut self, secs: f64) {
            self.pass_in(secs, TICK.as_secs_f64());
        }

        /// As it goes on a real machine: a command ends when its work is done, somebody looks when one is asked for or
        /// waits, and in between chats do what `each` says.
        fn live(&mut self, secs: f64, mut each: impl FnMut(&mut Self)) {
            let step = 0.05;
            for _ in 0..(secs / step) as usize {
                let works = self.works.iter();
                let works: Vec<_> = works.filter(|(id, _)| self.runs(**id)).collect();
                let wanted = self.others + works.iter().map(|(_, (wants, _))| wants).sum::<f64>();
                let part = (self.cores / wanted.max(0.001)).min(1.0);
                for (_, (wants, used)) in works {
                    used.fetch_add((wants * part * step * 1e6) as u64, Relaxed);
                }
                self.idle += (self.cores - wanted * part).max(0.0) * step;
                self.now += Duration::from_secs_f64(step);
                let done = |(id, work): (&u64, &f64)| {
                    let used = self.works[id].1.load(Relaxed) as f64 / 1e6;
                    (used >= *work).then_some(*id)
                };
                for id in self.ends.iter().filter_map(done).collect::<Vec<_>>() {
                    self.ends.remove(&id);
                    self.end(id);
                }
                let last = self.queue.looks[1].unwrap().at;
                if !self.queue.waiting.is_empty() && self.now - last >= TICK {
                    self.look();
                    self.queue.admit(self.now);
                    self.started();
                }
                each(self);
            }
        }

        /// A command with so much to do, in seconds of one processor.
        fn ask_for(&mut self, chat: &str, command: &str, work: f64) -> u64 {
            if self.now - self.queue.looks[1].unwrap().at >= APART {
                self.look();
            }
            let id = self.ask(chat, command, 1.0);
            self.ends.insert(id, work);
            id
        }

        /// It needed so many processors for so many seconds the last time.
        fn knows(&mut self, command: &str, processors: f64, lasts: f64) {
            let names = Command::new(command, "x").names();
            self.queue
                .learn(names, processors * lasts, processors, false);
        }

        /// Seconds until it has its turn, at most as many as said.
        fn waits(&mut self, id: u64, most: f64) -> f64 {
            let from = self.now;
            let secs = |m: &Self| (m.now - from).as_secs_f64();
            while !self.runs(id) && secs(self) < most {
                self.pass(0.5);
            }
            secs(self)
        }

        /// What is said to a command that starts now, for builds and for calculations.
        fn threads(&self, command: &str) -> Option<(Option<usize>, Option<usize>)> {
            let threads = self.queue.threads(&Command::new(command, "x"), self.now)?;
            Some((threads.parts, threads.math))
        }

        fn end(&mut self, id: u64) {
            self.queue.end(id, self.now);
            self.works.remove(&id);
            self.told.remove(&id);
            self.started();
        }

        fn runs(&self, id: u64) -> bool {
            self.queue.running.contains_key(&id)
        }

        fn of(&self, chat: &str) -> usize {
            let running = self.queue.running.values();
            running.filter(|r| &*r.command.chat == chat).count()
        }

        /// Again and again the one that has run longest ends.
        fn go_on(&mut self, times: usize) {
            for _ in 0..times {
                let running = self.queue.running.iter();
                let id = *running.min_by_key(|(_, r)| r.since).unwrap().0;
                self.end(id);
                self.pass(3.0);
            }
        }
    }

    #[test]
    fn as_many_start_as_there_is_room_for_and_the_rest_waits_its_turn() {
        let mut m = Machine::new(8.0);
        let ids: Vec<u64> = (0..40)
            .map(|_| m.ask("a", "python3 check.py", 1.0))
            .collect();
        assert_eq!(m.of("a"), 8);
        m.pass(20.0);
        let at_once = m.of("a");
        assert!((8..=14).contains(&at_once), "{at_once} run at once");
        // Each that ends makes room for one, in the order they came, and all of them run.
        let mut most = 0;
        while let Some(id) = ids.iter().copied().find(|id| m.runs(*id)) {
            m.end(id);
            m.pass(1.0);
            most = most.max(m.of("a"));
        }
        assert!(m.queue.waiting.is_empty() && m.queue.running.is_empty());
        assert!(most <= at_once, "{most} ran at once in the end");
    }

    #[test]
    fn what_hardly_needs_the_processor_never_waits() {
        let mut m = Machine::new(2.0);
        for _ in 0..10 {
            m.ask("a", "make all", 1.0);
        }
        m.pass(10.0);
        assert!(!m.queue.waiting.is_empty());
        let id = m.ask("a", "git status --short", 0.0);
        assert!(m.runs(id));
        // One that was quick the last time doesn't either, whatever it is.
        let id = m.ask("b", "python3 count.py 3", 0.0);
        m.pass(2.0);
        assert!(m.runs(id));
        m.end(id);
        for i in 0..5 {
            let id = m.ask("a", &format!("python3 count.py {i}"), 0.0);
            assert!(m.runs(id), "{i}");
        }
    }

    #[test]
    fn chats_take_turns_and_the_one_in_front_gets_more() {
        let mut m = Machine::new(12.0);
        // One swarm was there first, with everything it has.
        for _ in 0..60 {
            m.ask("a", "npm test", 1.0);
        }
        m.pass(10.0);
        let one = m.ask("b", "npm run build", 1.0);
        m.pass(2.0);
        assert!(
            m.runs(one),
            "a chat with nothing at work doesn't wait for a swarm"
        );
        for _ in 0..40 {
            m.ask("b", "npm run build", 1.0);
            m.ask("c", "npm run lint", 1.0);
        }
        m.go_on(30);
        let shares = [m.of("a"), m.of("b"), m.of("c")];
        assert!(shares.iter().all(|n| (3..=6).contains(n)), "{shares:?}");
        // The user opens the last one.
        m.queue.looked_at = HashSet::from(["c".to_string()]);
        m.go_on(20);
        let shares = [m.of("a"), m.of("b"), m.of("c")];
        assert!(
            shares[2] >= shares[0] + 2 && shares[2] >= shares[1] + 2 && shares[0] > 0,
            "{shares:?}"
        );
    }

    #[test]
    fn something_always_runs_and_nobody_waits_for_ever() {
        // Others have the whole machine.
        let mut m = Machine::new(4.0);
        m.others = 40.0;
        m.pass(3.0);
        let first = m.ask("a", "make one", 1.0);
        assert!(m.runs(first));
        for _ in 0..6 {
            m.ask("a", "make more", 1.0);
        }
        m.pass(5.0);
        // Another chat's comes in soon, more of its own only later.
        let before = m.of("a");
        let other = m.ask("b", "make all", 1.0);
        m.pass(10.0);
        assert!(m.runs(other), "{before} of the other chat run");
        assert!(m.of("a") <= before + 1);
        // Even if nothing ever ends.
        m.pass_in(8.0 * 3600.0, 5.0);
        assert!(m.queue.waiting.is_empty(), "{} wait", m.queue.waiting.len());
    }

    /// On a small computer something may be busy for ever: what comes after it waits as long as it takes itself, not
    /// longer.
    #[test]
    fn a_short_one_doesnt_wait_long_for_one_that_never_ends() {
        let mut m = Machine::new(1.0);
        let short = m.ask("a", "npm test", 1.0);
        m.pass(4.0);
        m.end(short);
        let long = m.ask("a", "cargo build", 1.0);
        m.pass(200.0);
        m.end(long);
        m.ask("a", "python3 server.py", 1.0);
        m.pass(3.0);
        let short = m.ask("a", "npm test", 1.0);
        assert!(!m.runs(short));
        m.pass(2.0);
        assert!(m.runs(short));
        m.pass(8.0);
        m.end(short);
        m.pass(1.0);
        let long = m.ask("a", "cargo build", 1.0);
        m.pass(30.0);
        assert!(!m.runs(long), "it lasts for minutes");
        m.pass(30.0);
        assert!(m.runs(long));
    }

    /// A chat that does one thing after the other, with some seconds in between.
    struct Steps {
        chat: String,
        /// How it asks for the next one (each is new to the line), and how much there is to do.
        command: &'static str,
        work: f64,
        between: f64,
        at: Option<(u64, Instant)>,
        next: Instant,
        /// How long each took, from asking for it to its end.
        took: Vec<f64>,
    }

    impl Steps {
        fn new(
            chat: String,
            command: &'static str,
            work: f64,
            between: f64,
            from: Instant,
        ) -> Self {
            Self {
                chat,
                command,
                work,
                between,
                at: None,
                next: from,
                took: Vec::new(),
            }
        }

        fn go_on(&mut self, m: &mut Machine) {
            if let Some((id, since)) = self.at
                && !m.works.contains_key(&id)
            {
                self.took.push((m.now - since).as_secs_f64());
                self.at = None;
                self.next = m.now + Duration::from_secs_f64(self.between);
            }
            if self.at.is_none() && m.now >= self.next {
                // (Numbers in a command say nothing to the line, so this one is spelled.)
                let spelled = format!("{}{}", self.chat, self.took.len());
                let spelled: String = (spelled.bytes())
                    .map(|b| if b.is_ascii_digit() { b - b'0' + b'a' } else { b } as char)
                    .collect();
                let command = self.command.replace("NEW", &spelled);
                self.at = Some((m.ask_for(&self.chat, &command, self.work), m.now));
            }
        }
    }

    /// Most of what agents do are small things that nobody ran before. Somebody waits for each.
    #[test]
    fn small_new_things_dont_wait_for_the_big_ones() {
        for (cores, big, small) in [(1.0, 3, 4), (4.0, 8, 12), (10.0, 14, 30), (32.0, 40, 40)] {
            let mut m = Machine::new(cores);
            let from = m.now;
            let build = |i| Steps::new(format!("big {i}"), "cargo test", 90.0, 5.0, from);
            let step = |i| Steps::new(format!("small {i}"), "python3 -c 'NEW'", 0.2, 3.0, from);
            let mut chats: Vec<Steps> = (0..big).map(build).collect();
            chats.extend((0..small).map(step));
            m.live(400.0, |m| chats.iter_mut().for_each(|chat| chat.go_on(m)));
            // The first ones teach it.
            let took = chats[big..].iter().flat_map(|chat| &chat.took[5..]);
            let (n, all) = took.fold((0, 0.0), |(n, all), secs| (n + 1, all + secs));
            let mean = all / n as f64;
            assert!(
                mean < 1.0,
                "{cores} processors: {mean:.1} s for each of {n}"
            );
            // And the big ones keep to their number.
            let running = m.queue.running.values().filter(|r| r.heavy && r.known);
            let running = running.count() as f64;
            assert!(running <= cores * 2.0 + 1.0, "{running} on {cores}");
        }
    }

    /// What the user waits for goes first, but it doesn't keep the others out, whatever it is.
    #[test]
    fn the_chats_in_front_dont_hold_up_the_others() {
        for (cores, chats) in [(1.0, 1), (4.0, 1), (10.0, 1), (4.0, 6)] {
            for (command, work) in [
                ("python3 -c 'NEW'", 0.3),
                ("NEW all", 5.0),
                ("npm test", 5.0),
            ] {
                let mut m = Machine::new(cores);
                let front = |i| format!("front {i}");
                m.queue.looked_at = (0..chats).map(front).collect();
                for i in 0..(cores * 3.0) as usize {
                    m.ask(&format!("busy {i}"), "python3 train.py", 1.0);
                    m.pass(20.0);
                }
                let steps = |i| Steps::new(front(i), command, work, 1.0, m.now);
                let mut front: Vec<Steps> = (0..chats).map(steps).collect();
                m.live(60.0, |m| front.iter_mut().for_each(|chat| chat.go_on(m)));
                let id = m.ask("other", "npm run build", 1.0);
                let asked = m.now;
                let mut began = None;
                m.live(120.0, |m| {
                    front.iter_mut().for_each(|chat| chat.go_on(m));
                    if began.is_none() && m.runs(id) {
                        began = Some((m.now - asked).as_secs_f64());
                    }
                });
                let began = began.unwrap_or(f64::INFINITY);
                assert!(began < 60.0, "{cores} processors, {command}: {began} s");
                // Nor do they hold it up.
                let took = front.iter().flat_map(|chat| &chat.took);
                let longest = took.fold(0.0f64, |a, b| a.max(*b));
                let most = work * (chats as f64 / cores + 4.0) * 1.5 + 1.0;
                assert!(
                    longest < most,
                    "{cores}, {command}: {longest} s, not {most}"
                );
            }
        }
    }

    /// Everything at work goes on for ever, and each chat wants to start one more thing.
    #[test]
    fn the_first_ones_of_many_chats_come_in_within_the_hour() {
        for cores in [1.0, 4.0, 16.0] {
            let mut m = Machine::new(cores);
            for i in 0..40 {
                m.ask(&format!("chat {i}"), "python3 train.py", 1.0);
            }
            m.pass(3600.0);
            assert!(m.queue.waiting.is_empty(), "{cores}, the first of each");
        }
    }

    /// One chat has something at work that never ends, the others always have something new to do: what else the one
    /// wants to run has its turn too.
    #[test]
    fn nobody_is_let_wait_for_ever_by_those_that_come_later() {
        for (cores, chats) in [(1.0, 4), (4.0, 24), (16.0, 48)] {
            for known in [true, false] {
                let mut m = Machine::new(cores);
                if known {
                    m.knows("npm run build", 1.0, 60.0);
                }
                m.ask("a", "python3 server.py", 1.0);
                m.pass(5.0);
                let mut steps: Vec<(u64, String)> = Vec::new();
                for chat in 0..chats {
                    let chat = format!("other {chat}");
                    steps.push((m.ask(&chat, "python3 step.py", 1.0), chat));
                }
                m.pass(1.0);
                let id = m.ask("a", "npm run build", 1.0);
                let from = m.now;
                while !m.runs(id) {
                    m.pass(0.5);
                    for (step, chat) in &mut steps {
                        if m.works[step].1.load(Relaxed) >= 5_000_000 {
                            m.end(*step);
                            *step = m.ask(chat, "python3 step.py", 1.0);
                        }
                    }
                    let secs = (m.now - from).as_secs_f64();
                    assert!(secs < 90.0, "{cores} processors, {chats} others, {known}");
                }
            }
        }
    }

    #[test]
    fn little_memory_is_no_reason_to_wait_for_long_beside_a_free_processor() {
        for (takes, command) in [(0.4, "cargo build"), (1.0, "cargo build"), (1.0, "make x")] {
            let mut m = Machine::new(16.0);
            m.knows("cargo build", 4.0, 100.0);
            m.queue.memory = false;
            m.ask("a", "python3 watch.py", takes);
            m.pass(30.0);
            let id = m.ask("a", command, 4.0);
            let first = m.waits(id, 100.0);
            let id = m.ask("a", command, 4.0);
            let second = m.waits(id, 100.0);
            assert!(first <= 20.0 && second <= 20.0, "{first} s, {second} s");
        }
    }

    #[test]
    fn with_little_memory_left_big_ones_come_one_after_the_other() {
        let mut m = Machine::new(16.0);
        m.queue.memory = false;
        let first = m.ask("a", "cargo build", 2.0);
        let second = m.ask("a", "cargo test", 2.0);
        assert!(m.runs(first) && !m.runs(second));
        m.pass(3.0);
        assert!(!m.runs(second));
        m.queue.memory = true;
        m.pass(0.5);
        assert!(m.runs(second));
    }

    #[test]
    fn what_a_command_needed_counts_the_next_time() {
        let mut m = Machine::new(16.0);
        let kind = |m: &Machine, command: &str| m.queue.kind(&Command::new(command, "x"));
        assert_eq!(kind(&m, "cargo test -p core"), Kind::Unknown);
        let id = m.ask("a", "cargo test -p core", 6.0);
        m.pass(3.0);
        // Seen while it runs.
        let Kind::Heavy { processors, .. } = kind(&m, "cargo test -p core") else {
            panic!("not seen to need the processor");
        };
        assert!((5.5..=6.5).contains(&processors), "{processors}");
        m.pass(20.0);
        // And how long it is at it by now.
        let Kind::Heavy { lasts, .. } = kind(&m, "cargo test -p core") else {
            panic!("forgotten while it runs");
        };
        assert!((20.0..=25.0).contains(&lasts), "{lasts}");
        m.end(id);
        // With other options too, and in another chat.
        assert!(matches!(
            kind(&m, "cd /x && cargo test -p core --lib 2>&1 | tail -5"),
            Kind::Heavy { .. }
        ));
        assert_eq!(kind(&m, "cargo fmt --all"), Kind::Unknown);
        // One failure right at the start doesn't make it a quick one.
        let id = m.ask("a", "cargo test -p core", 1.0);
        m.pass(0.5);
        m.end(id);
        assert!(matches!(kind(&m, "cargo test -p core"), Kind::Heavy { .. }));
        // A call that only starts it says nothing about it.
        let id = m.ask("a", "npm run e2e", 4.0);
        m.queue.running.get_mut(&id).unwrap().goes_on = true;
        m.pass(0.5);
        m.end(id);
        assert_eq!(kind(&m, "npm run e2e"), Kind::Unknown);
        // One that only waits is known as that, however long it takes.
        let id = m.ask("a", "python3 server.py", 0.01);
        m.pass(120.0);
        m.end(id);
        assert_eq!(kind(&m, "python3 server.py"), Kind::Light);
        // The list doesn't grow for ever, and what was just used stays.
        for i in 0..3000u64 {
            m.queue.learn([Some(i), None], 9.0, 1.0, false);
        }
        assert!(m.queue.known.len() <= KNOWN && m.queue.known.contains_key(&2999));
    }

    #[test]
    fn one_that_got_little_of_a_full_machine_still_counts() {
        let heavy = |held_up: Option<f64>, idle: f64| {
            let mut queue = Queue::default();
            let from = Instant::now();
            queue.looked(Reading::for_test(from, 4.0, 0.0), from);
            queue.run(1, Command::new("python3 a.py", "a"), None, false, from);
            let secs = Arc::new(AtomicU64::new(0));
            let clock = secs.clone();
            let running = queue.running.get_mut(&1).unwrap();
            running.meter = Some(Box::new(move |spent| {
                let secs = clock.load(Relaxed) as f64;
                match spent {
                    Spent::Working => Some(secs * 0.1),
                    Spent::HeldUp => Some(secs * held_up?),
                }
            }));
            for at in 1..=6 {
                secs.store(at, Relaxed);
                let now = from + Duration::from_secs(at);
                queue.looked(Reading::for_test(now, 4.0, idle * at as f64), now);
            }
            // That it needs the processor is remembered only when it was seen to.
            let known = queue.kind(&Command::new("python3 a.py", "b")) != Kind::Unknown;
            assert_eq!(known, held_up == Some(0.9));
            queue.running[&1].heavy
        };
        assert!(heavy(Some(0.9), 0.0), "it was all it got");
        assert!(!heavy(Some(0.0), 0.0), "it was all it wanted");
        // Where nobody can say how long others held it up.
        assert!(heavy(None, 0.0), "nothing was free");
        assert!(!heavy(None, 2.0), "there was enough for it");
    }

    /// Thirty that are at it on one processor: each gets next to nothing. A server that waits for somebody gets as much.
    #[test]
    fn a_very_full_machine_is_seen_to_be_full() {
        for (held_up, crowd) in [(0.97, 30.1), (0.3, 0.1)] {
            let mut queue = Queue::default();
            let from = Instant::now();
            queue.looked(Reading::for_test(from, 1.0, 0.0), from);
            let secs = Arc::new(AtomicU64::new(0));
            for id in 0..30 {
                queue.run(id, Command::new("python3 a.py", "a"), None, false, from);
                let clock = secs.clone();
                queue.running.get_mut(&id).unwrap().meter = Some(Box::new(move |spent| {
                    let secs = clock.load(Relaxed) as f64;
                    Some(match spent {
                        Spent::Working => secs * 0.03,
                        Spent::HeldUp => secs * held_up,
                    })
                }));
            }
            for at in 1..=6 {
                secs.store(at, Relaxed);
                let now = from + Duration::from_secs(at);
                queue.looked(Reading::for_test(now, 1.0, 0.0), now);
            }
            let room = queue.room(from + Duration::from_secs(6));
            assert!((room.crowd - crowd).abs() < 0.2, "{held_up}: {room:?}");
        }
    }

    /// What a command takes counts once, not again as something else on the machine.
    #[test]
    fn what_is_free_is_what_neither_commands_nor_others_take() {
        let mut m = Machine::new(16.0);
        m.others = 3.0;
        let id = m.ask("a", "make -j8", 8.0);
        m.pass(3.0);
        let room = m.queue.room(m.now);
        assert!((room.free - 5.0).abs() < 0.1, "{room:?}");
        assert!((room.crowd - 11.0).abs() < 0.1, "{room:?}");
        assert_eq!(m.threads("make"), Some((Some(5), Some(5))));
        m.end(id);
        let room = m.queue.room(m.now);
        assert!(
            (room.free - 13.0).abs() < 0.1,
            "right after its end: {room:?}"
        );
        assert_eq!(m.threads("make"), None);
    }

    /// A build uses the number of threads it is told at its start all the way through.
    #[test]
    fn a_build_on_a_free_machine_is_told_nothing() {
        for cores in [4.0, 16.0, 32.0] {
            // A short one ended since the last look, or a second ago.
            let mut m = Machine::new(cores);
            m.pass(10.0);
            let short = m.ask("a", "cargo build", cores);
            m.pass(3.0);
            m.now += Duration::from_millis(100);
            m.end(short);
            assert_eq!(m.threads("cargo test"), None, "{cores}, right after it");
            m.pass_in(1.0, 1.0);
            assert_eq!(m.threads("cargo test"), None, "{cores}, a second later");
            // One that nobody ever looked at while it ran.
            let short = m.ask("a", "make", cores);
            m.now += Duration::from_secs(3);
            m.works[&short].1.fetch_add((cores * 3e6) as u64, Relaxed);
            m.end(short);
            m.now += Duration::from_secs(1);
            m.idle += cores;
            m.look();
            assert_eq!(m.threads("cargo test"), None, "{cores}, never looked at");
            // Beside others of the same moment that nobody knows yet. (A calculation is told, it may be five of them.)
            for name in ["a", "b", "c"] {
                m.ask("a", &format!("python3 -c 'print({name})'"), 0.0);
            }
            let parts = m.threads("cargo test").and_then(|(parts, _)| parts);
            assert_eq!(
                parts.filter(|_| cores > 12.0),
                None,
                "{cores}, beside three"
            );
            // Beside three of the same kind it gets its part.
            for _ in 0..3 {
                m.ask("a", "cargo test", cores);
            }
            let (parts, _) = m.threads("cargo test").unwrap();
            assert!(parts.unwrap() as f64 <= (cores / 4.0).max(2.0), "{parts:?}");
        }
    }

    /// The same where nobody looked for long, so that only the average since then is known.
    #[test]
    fn what_is_over_or_quiet_by_now_costs_a_build_no_threads() {
        for cores in [4.0, 8.0, 16.0, 64.0] {
            for secs in [3, 10, 60, 600] {
                let long = Duration::from_secs(secs);
                let after = |goes_on: bool, chat: &str, metered: bool, wanting: Option<f64>| {
                    let mut m = Machine::new(cores);
                    m.pass(10.0);
                    let build = m.ask(chat, "npm run watch", cores);
                    if !metered {
                        m.queue.running.get_mut(&build).unwrap().meter = None;
                    }
                    m.now += long;
                    m.works[&build]
                        .1
                        .fetch_add((cores * 1e6) as u64 * secs, Relaxed);
                    if !goes_on {
                        m.end(build);
                    }
                    m.now += long;
                    m.idle += cores * secs as f64;
                    let mut reading = Reading::for_test(m.now, cores, m.idle);
                    reading.wanting = wanting;
                    m.queue.looked(reading, m.now);
                    let alone = m.threads("cargo test");
                    // Many of the same after a quiet time are told all the same.
                    for _ in 0..10 {
                        m.ask("b", "cargo test", cores);
                    }
                    let running = m.of("b") as f64;
                    let part =
                        |least: f64| Some((cores / (running + 1.0)).max(least).round() as usize);
                    let few = (part((cores / 4.0).clamp(2.0, 4.0)), part(2.0));
                    assert_eq!(m.threads("cargo test"), Some(few), "{running} on {cores}");
                    alone
                };
                assert_eq!(after(false, "a", true, None), None, "{cores}, {secs} s");
                assert_eq!(after(false, "a", true, Some(0.0)), None);
                // A command of another computer's server, that nothing is known of.
                assert_eq!(after(false, "", false, None), None);
                assert_eq!(after(false, "", false, Some(0.0)), None);
                // One that goes on and waits for something now.
                if secs * 2 > STALE.as_secs() {
                    assert_eq!(after(true, "a", true, None), None);
                    assert_eq!(after(true, "a", true, Some(0.0)), None);
                }
            }
        }
        // What else is at it now the kernel can tell.
        let mut m = Machine::new(16.0);
        m.now += Duration::from_secs(60);
        let mut reading = Reading::for_test(m.now, 16.0, 16.0 * 60.0);
        reading.wanting = Some(13.0);
        m.queue.looked(reading, m.now);
        assert_eq!(m.threads("cargo test"), Some((Some(4), Some(4))));
        assert!((m.queue.room(m.now).free - 4.0).abs() < 0.1);
    }

    /// Nobody ever hears when one without a meter takes long, so a short time says nothing either.
    #[test]
    fn a_short_time_says_nothing_of_one_that_cant_be_measured() {
        let mut m = Machine::new(8.0);
        let id = m.ask("a", "cargo test --all", 1.0);
        m.queue.running.get_mut(&id).unwrap().meter = None;
        m.pass(0.5);
        m.end(id);
        let kind = m.queue.kind(&Command::new("cargo test --all", "b"));
        assert_eq!(kind, Kind::Unknown);
    }

    /// (The line of this very process: other tests stand in it too.)
    #[tokio::test]
    async fn a_ticket_counts_until_it_is_dropped_and_a_place_until_it_is_left() {
        let turn = begin("python3 mine.py");
        let id = turn.ticket.0;
        turn.ticket.meter(|_| Some(1.0));
        assert!(QUEUE.lock().running[&id].meter.is_some());
        drop(turn);
        assert!(!QUEUE.lock().running.contains_key(&id));

        let may = Arc::new(AtomicBool::new(false));
        let asked = may.clone();
        let mut held = line_up("true", "wound down", move || asked.load(Relaxed));
        assert!(held.now().is_none(), "it started although it may not");
        let left = line_up("true", "wound down", || false);
        let id = left.id;
        assert!(QUEUE.lock().waiting.contains_key(&id));
        drop(left);
        assert!(!QUEUE.lock().waiting.contains_key(&id));
        // Whoever stops waiting for a while loses nothing.
        let soon = Duration::from_millis(700);
        assert!(tokio::time::timeout(soon, held.turn()).await.is_err());
        may.store(true, Relaxed);
        let turn = tokio::time::timeout(Duration::from_secs(20), held.turn())
            .await
            .unwrap();
        let id = turn.ticket.0;
        assert!(QUEUE.lock().running.contains_key(&id));
        drop((held, turn));
        assert!(!QUEUE.lock().running.contains_key(&id));
        // A turn nobody took.
        let place = line_up("true", "a", || true);
        let id = place.id;
        assert!(QUEUE.lock().running.contains_key(&id));
        drop(place);
        assert!(!QUEUE.lock().running.contains_key(&id));
    }
}
