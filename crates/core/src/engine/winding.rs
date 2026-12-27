//! Winding down before a restart: while a hold is on, nothing new starts,
//! what runs goes on to its end, and whoever asked hears what still works.
//!
//! Every place where a chat is about to do something asks here first
//! ([`Inner::may_start`]): a step of its model, a tool that changes
//! something, a helper. What waits here counts as not started, so after the
//! restart it goes on as if nothing had been.
//!
//! The hold is a lease, one for everybody who asks. It ends with the last of
//! them: when that is taken back, when the server restarts, and by itself
//! once nobody renews it, so a script that died never leaves a server that
//! stands still.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tessera_proto::{WindDown, WindDownWork};
use tokio_util::sync::CancellationToken;

use super::{Host, Inner, Rt};
use crate::tools::Ear;
use crate::util::one_line;

/// What a chat says while it waits here.
const WAITS: &str = "Waiting for a restart";
/// No lease is longer, whatever was asked for.
const LONGEST: Duration = Duration::from_secs(3600);

pub(super) struct Winding {
    st: Mutex<State>,
    /// Told whenever the hold changed.
    changed: tokio::sync::watch::Sender<()>,
}

#[derive(Default)]
struct State {
    /// By who asks: the chat whose own command it is (it goes on, as it
    /// restarts the server next), or the name of a command outside of any
    /// chat. None: all who give no name.
    leases: HashMap<Option<String>, Lease>,
    /// Nothing starts in this process again.
    stopping: bool,
    chats: HashMap<String, Chat>,
}

struct Lease {
    until: Instant,
    /// The command it is asked from (its `TESSERA_JOB`).
    job: Option<String>,
}

/// A chat with work in hand.
struct Chat {
    works: u32,
    /// Its calls that wait: here, for the user, or for work that is counted
    /// by itself (its helpers). One is enough for a chat Tessera runs step by
    /// step.
    rests: Vec<String>,
    /// Whether it works, where that takes more than one such call to tell
    /// (Claude Code runs several at once; its loop says it).
    pace: Option<bool>,
    /// When it began what it does now.
    since: Instant,
}

impl Chat {
    fn at_work(&self) -> bool {
        self.works > 0 && self.pace.unwrap_or(self.rests.is_empty())
    }
}

impl Default for Winding {
    fn default() -> Self {
        Self {
            st: Default::default(),
            changed: tokio::sync::watch::channel(()).0,
        }
    }
}

impl State {
    /// Until when `id` may start nothing (`Some(None)`: for good).
    fn held(&mut self, id: &str) -> Option<Option<Instant>> {
        if self.stopping {
            return Some(None);
        }
        let now = Instant::now();
        self.leases.retain(|_, lease| lease.until > now);
        let asks = (self.leases.keys()).any(|by| by.as_deref() == Some(id));
        let last = self.leases.values().map(|lease| lease.until).max()?;
        (!asks).then_some(Some(last))
    }
}

/// `chat` has work in hand while this lives.
pub(super) struct AtWork(Arc<Winding>, String);
/// The call (third) of `chat` only waits while this lives.
pub(super) struct AtRest(Arc<Winding>, String, String);
/// `chat` says itself whether it works while this lives.
pub(super) struct Pace(Arc<Winding>, String);

impl Pace {
    pub(super) fn set(&self, works: bool) {
        if let Some(c) = self.0.st.lock().chats.get_mut(&self.1)
            && c.pace != Some(works)
        {
            c.pace = Some(works);
            c.since = Instant::now();
        }
    }
}

impl Drop for Pace {
    fn drop(&mut self) {
        if let Some(c) = self.0.st.lock().chats.get_mut(&self.1) {
            c.pace = None;
        }
    }
}

impl Drop for AtWork {
    fn drop(&mut self) {
        let mut st = self.0.st.lock();
        if let Some(c) = st.chats.get_mut(&self.1) {
            c.works -= 1;
            if c.works == 0 && c.rests.is_empty() {
                st.chats.remove(&self.1);
            }
        }
    }
}

impl Drop for AtRest {
    fn drop(&mut self) {
        let mut st = self.0.st.lock();
        if let Some(c) = st.chats.get_mut(&self.1) {
            if let Some(i) = c.rests.iter().position(|call| *call == self.2) {
                c.rests.swap_remove(i);
            }
            c.since = Instant::now();
            if c.works == 0 && c.rests.is_empty() {
                st.chats.remove(&self.1);
            }
        }
    }
}

impl Winding {
    fn chat<'a>(st: &'a mut State, id: &str) -> &'a mut Chat {
        st.chats.entry(id.to_string()).or_insert_with(|| Chat {
            works: 0,
            rests: Vec::new(),
            pace: None,
            since: Instant::now(),
        })
    }

    pub(super) fn at_work(self: &Arc<Self>, id: &str) -> AtWork {
        Self::chat(&mut self.st.lock(), id).works += 1;
        AtWork(self.clone(), id.to_string())
    }

    pub(super) fn at_rest(self: &Arc<Self>, id: &str, call: &str) -> AtRest {
        let mut st = self.st.lock();
        Self::chat(&mut st, id).rests.push(call.to_string());
        AtRest(self.clone(), id.to_string(), call.to_string())
    }

    /// Call it only for a chat with work in hand.
    pub(super) fn paced(self: &Arc<Self>, id: &str) -> Pace {
        let pace = Pace(self.clone(), id.to_string());
        pace.set(true);
        pace
    }

    /// Which of a chat's calls only wait now.
    pub(super) fn resting(&self, id: &str) -> HashSet<String> {
        let st = self.st.lock();
        st.chats
            .get(id)
            .map(|c| c.rests.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Whether `id` may start nothing new now.
    pub(super) fn holds(&self, id: &str) -> bool {
        self.st.lock().held(id).is_some()
    }

    /// Whether anybody holds new work, or the server stops.
    fn on(&self) -> bool {
        self.holds("")
    }

    /// When the hold ends if nobody renews it.
    pub(super) fn until(&self) -> Option<Instant> {
        self.st.lock().held("").flatten()
    }

    /// Resolves once `id` may start nothing.
    pub(super) async fn begins(&self, id: &str) {
        let mut changed = self.changed.subscribe();
        while !self.holds(id) {
            if changed.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// Wait until `id` may start something; false: cancelled meanwhile.
    pub(super) async fn wait(&self, id: &str, cancel: &CancellationToken) -> bool {
        let mut changed = self.changed.subscribe();
        loop {
            changed.borrow_and_update();
            let until = {
                let mut st = self.st.lock();
                match st.held(id) {
                    None => {
                        if let Some(c) = st.chats.get_mut(id) {
                            c.since = Instant::now();
                        }
                        return !cancel.is_cancelled();
                    }
                    Some(until) => until,
                }
            };
            let lapses = async {
                match until {
                    Some(at) => tokio::time::sleep_until(at.into()).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                _ = cancel.cancelled() => return false,
                _ = changed.changed() => {}
                _ = lapses => {}
            }
        }
    }

    /// Begin or renew (`Some`) the lease of `by`, or end it (`None`; without a
    /// name: all of them).
    fn set(&self, lease: Option<Duration>, by: Option<String>, job: Option<&str>) {
        {
            let mut st = self.st.lock();
            match lease {
                Some(l) => {
                    let until = Instant::now() + l.min(LONGEST);
                    let job = job.map(str::to_string);
                    st.leases.insert(by, Lease { until, job });
                }
                None if by.is_some() => drop(st.leases.remove(&by)),
                None => st.leases.clear(),
            }
        }
        self.changed.send_replace(());
    }

    /// The server is stopping: what has not started stays so.
    pub(super) fn stop(&self) {
        self.st.lock().stopping = true;
        self.changed.send_replace(());
    }

    /// The chats that ask, and the commands they ask from: neither is waited
    /// for, else two would wait for each other.
    fn askers(&self) -> (HashSet<String>, HashSet<String>) {
        let st = self.st.lock();
        let chats = st.leases.keys().flatten().cloned().collect();
        let jobs = st.leases.values().filter_map(|l| l.job.clone());
        (chats, jobs.collect())
    }

    /// The chats doing something now, and for how long.
    fn working(&self) -> Vec<(String, u64)> {
        let st = self.st.lock();
        st.chats
            .iter()
            .filter(|(_, c)| c.at_work())
            .map(|(id, c)| (id.clone(), c.since.elapsed().as_secs()))
            .collect()
    }
}

impl Inner {
    /// Wait until this chat may start its next step or action (at once,
    /// unless the server winds down). `call`: the tool call that wants to
    /// start, "" for a step of the model. False: its turn was stopped
    /// meanwhile.
    pub(super) async fn may_start(&self, rt: &Rt, call: &str, cancel: &CancellationToken) -> bool {
        let id = rt.st.lock().info.id.clone();
        if self.winding.holds(&id) {
            let _rest = self.winding.at_rest(&id, call);
            self.held_line(rt, true);
            self.winding.wait(&id, cancel).await;
            self.held_line(rt, false);
        }
        // Begins now: what it did before is not how long this takes.
        self.winding.wait(&id, cancel).await
    }

    /// The same for a call of the agent the user speaks to: true if they said
    /// something while it was held back. That comes first, as it does after
    /// the restart: the call waits for what the model says to it. (Claude
    /// Code reads a message with a call's result only if it has it by then,
    /// so this waits until it does.)
    pub(super) async fn word_while_held(
        self: &Arc<Self>,
        rt: &Rt,
        call: &str,
        cancel: &CancellationToken,
    ) -> bool {
        let (host, id) = (Host(self.clone(), false), rt.st.lock().info.id.clone());
        let ear = Ear::from_now(&host, &id);
        while self.may_start(rt, call, cancel).await {
            if ear.hears(&host, &id) {
                return true;
            }
            if !ear.will_hear(&host, &id) {
                break;
            }
            tokio::time::sleep(Ear::EVERY).await;
        }
        false
    }

    /// The chat says that it waits (not over what it says already).
    pub(super) fn held_line(&self, rt: &Rt, on: bool) {
        let now = rt.st.lock().info.waiting.clone();
        match (on, now.as_deref()) {
            (true, None) => self.show_waiting(rt, Some(WAITS.into())),
            (false, Some(WAITS)) => self.show_waiting(rt, None),
            _ => {}
        }
    }

    /// Whether any chat works, or a command of one still runs.
    pub(super) fn at_work(&self) -> bool {
        !self.winding.working().is_empty()
            || !crate::tools::bash::commands_at_work(&HashSet::new(), &HashSet::new()).is_empty()
    }

    /// Hold new work for `secs` more seconds (0: no longer), and tell what
    /// still runs. `job`: the command this is asked from; the chat of an
    /// agent that runs it itself is neither waited for nor held.
    pub(super) fn wind_down(&self, secs: u32, job: Option<&str>) -> WindDown {
        let chat = job.and_then(crate::tools::bash::session_of_command);
        let by = chat.or_else(|| job.map(str::to_string));
        self.winding.set(
            (secs > 0).then(|| Duration::from_secs(secs.into())),
            by,
            job,
        );
        if secs == 0 {
            // Schedules that came due meanwhile.
            self.sched.notify_one();
            return WindDown {
                on: self.winding.on(),
                running: Vec::new(),
                standing_by: 0,
                ends: Vec::new(),
            };
        }
        let (askers, asking) = self.winding.askers();
        let mut running = self.winding.working();
        running.retain(|(id, _)| !askers.contains(id));
        // Commands in the background, one line for each chat.
        let awaited: HashSet<String> = self
            .store
            .job_wakes()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(_, wake, _)| wake.exit_of().map(str::to_string))
            .collect();
        let commands = crate::tools::bash::commands_at_work(&awaited, &asking);
        let mut standing_by = 0;
        let mut ends: Vec<(String, u64)> = Vec::new();
        for c in commands {
            // The registry is the process's, not this engine's.
            if self.store.get_session(&c.session).ok().flatten().is_none() {
                continue;
            }
            // Whoever asks restarts the server although this one still works.
            let list = if !c.works || askers.contains(&c.session) {
                standing_by += 1;
                &mut ends
            } else {
                &mut running
            };
            match list.iter_mut().find(|(id, _)| *id == c.session) {
                Some((_, secs)) => *secs = c.secs.max(*secs),
                None => list.push((c.session, c.secs)),
            }
        }
        let titled = |all: Vec<(String, u64)>| {
            all.into_iter().map(|(session_id, secs)| WindDownWork {
                title: self.wind_down_title(&session_id),
                session_id,
                secs,
            })
        };
        let mut running: Vec<_> = titled(running).chain(self.checks_at_work()).collect();
        let mut ends: Vec<_> = titled(ends).collect();
        running.sort_by_key(|w| std::cmp::Reverse(w.secs));
        ends.sort_by_key(|w| std::cmp::Reverse(w.secs));
        WindDown {
            on: true,
            running,
            standing_by,
            ends,
        }
    }

    fn wind_down_title(&self, id: &str) -> String {
        let info = self.rt(id).map(|rt| rt.st.lock().info.clone());
        match info {
            Ok(i) if i.private => "Private chat".into(),
            Ok(i) if !i.title.trim().is_empty() => {
                one_line(i.title.trim_start_matches("↳ ").trim(), 60)
            }
            _ => "New chat".into(),
        }
    }

    /// Checks of schedules (commands without a chat) that run now.
    fn checks_at_work(&self) -> Vec<WindDownWork> {
        let active: Vec<String> = self.active_checks.lock().keys().cloned().collect();
        if active.is_empty() {
            return Vec::new();
        }
        let now = crate::util::now_ms();
        self.store
            .jobs()
            .unwrap_or_default()
            .into_iter()
            .filter(|j| active.contains(&j.id))
            .map(|j| WindDownWork {
                session_id: String::new(),
                title: one_line(&j.name, 60),
                secs: j.last_run.map_or(0, |at| now.saturating_sub(at) / 1000),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn soon(f: impl Future<Output = bool>) -> Option<bool> {
        tokio::time::timeout(Duration::from_millis(80), f)
            .await
            .ok()
    }

    #[tokio::test]
    async fn a_hold_keeps_new_work_and_lets_go_when_taken_back() {
        let w = Arc::new(Winding::default());
        let go = CancellationToken::new();
        assert_eq!(soon(w.wait("a", &go)).await, Some(true));
        w.set(Some(Duration::from_secs(30)), None, None);
        assert_eq!(soon(w.wait("a", &go)).await, None);
        let (w2, go2) = (w.clone(), go.clone());
        let held = tokio::spawn(async move { w2.wait("a", &go2).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        w.set(None, None, None);
        assert!(held.await.unwrap());
        // A Stop ends the wait, and nothing starts.
        w.set(Some(Duration::from_secs(30)), None, None);
        go.cancel();
        assert_eq!(soon(w.wait("a", &go)).await, Some(false));
    }

    #[tokio::test]
    async fn a_hold_nobody_renews_ends_by_itself() {
        let w = Winding::default();
        let go = CancellationToken::new();
        w.set(Some(Duration::from_millis(40)), None, None);
        assert!(w.holds("a"));
        assert!(
            tokio::time::timeout(Duration::from_secs(5), w.wait("a", &go))
                .await
                .unwrap()
        );
        assert!(!w.holds("a"));
        // The stop of the server is for good: no lease and no end changes it.
        w.stop();
        w.set(None, None, None);
        w.set(Some(Duration::from_millis(1)), None, None);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(w.holds("a"));
    }

    #[tokio::test]
    async fn the_chat_that_asked_goes_on_and_the_others_wait() {
        let w = Winding::default();
        w.set(Some(Duration::from_secs(30)), Some("me".into()), None);
        assert!(!w.holds("me") && w.holds("a"));
        w.stop();
        assert!(w.holds("me"), "not once the server stops");
    }

    #[tokio::test]
    async fn everybody_who_asks_has_a_lease_of_their_own() {
        let w = Winding::default();
        let (long, short) = (Duration::from_secs(30), Duration::from_millis(30));
        w.set(Some(long), Some("one".into()), Some("job-1"));
        w.set(Some(short), Some("two".into()), Some("job-2"));
        assert!(!w.holds("one") && !w.holds("two") && w.holds("a"));
        // One that ends, or ends by itself, leaves the other's.
        tokio::time::sleep(short * 2).await;
        assert!(w.holds("two") && w.holds("a"));
        w.set(Some(long), None, None);
        w.set(None, Some("one".into()), None);
        assert!(w.holds("one") && w.on());
        w.set(Some(long), Some("one".into()), None);
        // From outside of any chat all of them end.
        w.set(None, None, None);
        assert!(!w.holds("a") && !w.on());
    }

    #[test]
    fn a_chat_that_only_waits_is_not_at_work() {
        let w = Arc::new(Winding::default());
        let names = |w: &Winding| {
            let mut v: Vec<String> = w.working().into_iter().map(|(id, _)| id).collect();
            v.sort();
            v
        };
        let turn = w.at_work("a");
        let _other = w.at_work("b");
        assert_eq!(names(&w), ["a", "b"]);
        // A turn inside another's end (a queued message) is the same chat.
        let inner = w.at_work("a");
        let rest = w.at_rest("a", "call");
        assert_eq!(names(&w), ["b"]);
        assert!(w.resting("a").contains("call"));
        // Claude Code: one waiting call doesn't say the others wait too.
        let pace = w.paced("a");
        assert_eq!(names(&w), ["a", "b"]);
        pace.set(false);
        assert_eq!(names(&w), ["b"]);
        drop(pace);
        drop(rest);
        drop(inner);
        assert_eq!(names(&w), ["a", "b"]);
        drop(turn);
        assert_eq!(names(&w), ["b"]);
        assert_eq!(w.st.lock().chats.len(), 1, "nothing is left behind");
    }
}
