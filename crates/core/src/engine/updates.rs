//! New versions of Tessera itself (Settings → Updates): this server looks
//! for them, installs one on itself when the user says so (or at night, when
//! they switched that on), and then asks their other computers to follow.
//!
//! What a release is and that it is real is `tessera-release`'s part; how a
//! program is replaced and comes back `crate::selfupdate`'s. Here is who may
//! ask, when, and what everybody sees of it.
//!
//! Only the user's own apps install or change settings here. Agents have no
//! way to it: no tool does it, and `tessera update` refuses inside a
//! command of theirs.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rand::Rng;
use serde::{Deserialize, Serialize};
use tessera_release::{Signed, Source, newer};

use super::*;
#[cfg(not(windows))]
use crate::selfupdate::again;
use crate::selfupdate::{self, Done, Here, Role};
use crate::store::NewNotification;

const KV: &str = "updates";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const MINUTE: u64 = 60_000;
const DAY: u64 = 24 * 60 * MINUTE;
/// Looks that fail are nobody's business for so long.
const QUIETLY: u64 = 3 * DAY;
/// After that the inbox says it, once.
const TOO_LONG: u64 = 14 * DAY;
/// What runs gets this long to come to rest before a restart.
const REST: Duration = Duration::from_secs(60);
/// The hours (the server's own time) in which a new version may install
/// itself.
const NIGHT: std::ops::Range<u8> = 2..5;
/// A computer that said it is at it and was never heard of again.
const LOST: u64 = 15 * MINUTE;

pub(super) struct Updates {
    here: Here,
    st: Mutex<State>,
    /// One look at a time.
    looking: tokio::sync::Mutex<()>,
    /// The server stops now to start again in place.
    leaving: tokio::sync::watch::Sender<bool>,
    /// By chance, so not every server asks (and restarts) at the same moment.
    chance: u64,
    /// One is being installed.
    busy: AtomicBool,
}

#[derive(Default)]
struct State {
    latest: Option<Signed>,
    /// Looks so far: who waited for one that just ended takes its answer.
    looks: u64,
    problem: Option<String>,
    step: Option<UpdateStep>,
    kept: Kept,
    computers: HashMap<String, Told>,
    /// When each of them was last heard of about it.
    heard: HashMap<String, u64>,
}

/// What outlives a restart (`kv` "updates").
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Kept {
    /// The last look that got an answer, and the last one at all.
    checked_at: Option<u64>,
    tried_at: Option<u64>,
    /// Since when they fail.
    failing_since: Option<u64>,
    /// The version the inbox told of, and the one it said didn't install.
    told: Option<String>,
    told_failed: Option<String>,
    /// It said that looking has failed for long.
    told_blind: bool,
    /// The user's other computers are to run this version too: whoever of
    /// them connects later follows then.
    computers: Option<String>,
    /// Those that tried it and went back: the version, and why.
    failed: BTreeMap<String, (String, String)>,
}

/// What a machine said about its own update.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Told {
    pub version: String,
    pub stage: Option<UpdateStage>,
    pub percent: Option<u8>,
    pub message: Option<String>,
    pub retry: bool,
    /// Which installation it is that never can.
    pub by_hand: Option<ByHand>,
}

impl Updates {
    pub(super) fn new(data_dir: &Path) -> Self {
        Self {
            here: Here::new(data_dir, Role::Server),
            st: Default::default(),
            looking: Default::default(),
            leaving: tokio::sync::watch::channel(false).0,
            chance: rand::rng().random_range(0..60 * MINUTE),
            busy: AtomicBool::new(false),
        }
    }
}

/// When to look next (unix ms).
fn due(kept: &Kept, started: u64, chance: u64) -> u64 {
    // A few minutes after the start: then it has better things to do.
    let first = started + 3 * MINUTE + chance / 8;
    let next = match (kept.failing_since, kept.tried_at, kept.checked_at) {
        (Some(_), Some(tried), _) => tried + 4 * 60 * MINUTE + chance,
        (None, _, Some(checked)) => checked + DAY + chance,
        _ => first,
    };
    next.max(first)
}

/// Whether `latest` installs itself in this hour of the server's day.
fn tonight(hour: u8, minute: u8, chance: u64, latest: &str, last: Option<&Done>) -> bool {
    // (Up to an hour into the night by chance.)
    let into = u64::from(hour.wrapping_sub(NIGHT.start)) * 60 + u64::from(minute);
    NIGHT.contains(&hour)
        && into >= chance / MINUTE
        && newer(latest, CURRENT)
        && last.is_none_or(|d| d.outcome.version != latest || d.outcome.ok || d.retry)
}

/// One of the user's other computers, as the page shows it.
fn row(
    m: &MachineInfo,
    latest: Option<&str>,
    told: Option<(&Told, u64)>,
    failed: Option<&(String, String)>,
    now: u64,
) -> ComputerUpdate {
    use ComputerUpdateState as S;
    let mut row = ComputerUpdate {
        id: m.id.clone(),
        name: m.name.clone(),
        version: m.version.clone(),
        state: S::Current,
        percent: None,
        message: None,
        command: None,
    };
    let Some(latest) = latest.filter(|l| newer(l, &m.version)) else {
        return row;
    };
    let told = told.map(|(t, at)| (t, now.saturating_sub(at) < LOST));
    let say = |s: &str| Some(s.to_string());
    if let Some((t, true)) = told
        && t.stage.is_some()
        && t.version == latest
    {
        row.state = S::Updating;
        row.percent = t.percent;
    } else if let Some((_, why)) = failed.filter(|f| f.0 == latest) {
        row.state = S::Failed;
        row.message = Some(why.clone());
    } else if !m.online {
        row.state = S::Offline;
    } else if let Some(UpdateWay::ByHand { why, command, .. }) =
        told.and_then(|(t, _)| Some(selfupdate::by_hand(t.by_hand?, None)))
    {
        // (Our own words and commands: nobody over there writes what a
        // person is told to run.)
        row.state = S::ByHand;
        row.message = Some(why);
        row.command = command;
    } else if !m.features.iter().flatten().any(|f| f == "update") {
        row.state = S::ByHand;
        row.message = say("Its Tessera is from before updates. Run this there once.");
        row.command = say(if m.os.to_lowercase().contains("windows") {
            selfupdate::HAND_LINE_WINDOWS
        } else {
            selfupdate::HAND_LINE
        });
    } else if m.scope.stopped {
        row.state = S::Offline;
        row.message = say("Tessera is stopped there.");
    } else if m.paused {
        row.state = S::Offline;
        row.message = say("It is paused.");
    } else {
        row.state = S::Ready;
        // Why the last try didn't get anywhere.
        row.message = told.and_then(|(t, _)| t.message.clone());
    }
    row
}

/// While this server proves itself the computers that follow it are part of
/// the update under way: nobody has to press anything there.
fn follows(mut row: ComputerUpdate, brings: bool) -> ComputerUpdate {
    if brings && row.state == ComputerUpdateState::Ready {
        row.state = ComputerUpdateState::Updating;
        row.message = None;
    }
    row
}

impl Engine {
    /// Resolves when the server is to stop and start again in place (its
    /// program was replaced).
    pub async fn starts_again(&self) {
        let mut leaving = self.0.updates.leaving.subscribe();
        let _ = leaving.wait_for(|l| *l).await;
    }

    /// The version that was installed stays: say so, and let the other
    /// computers follow.
    pub fn update_stays(&self) {
        self.0.after_an_update();
    }
}

impl Inner {
    pub(super) async fn updates_request(
        self: &Arc<Self>,
        req: Request,
        right: Result<(), terminals::NoShell>,
    ) -> ApiResult {
        // Installing and its settings are for the user's own apps (and the
        // terminal on this computer). Machines and voice links never get here.
        if is_update_request(&req) {
            right.map_err(terminals::NoShell::update)?;
        }
        match req {
            Request::GetUpdates => {}
            Request::CheckUpdates => self.look(true).await,
            Request::SetUpdates { check, auto } => {
                {
                    let mut c = self.config.write();
                    let old = c.updates.clone();
                    c.updates.check = check.unwrap_or(old.check);
                    c.updates.auto = auto.unwrap_or(old.auto);
                    if c.updates != old
                        && let Err(e) = c.save(&self.paths)
                    {
                        c.updates = old;
                        return Err(internal(e));
                    }
                }
                self.updates_changed();
            }
            Request::InstallUpdate { version, computers } => {
                self.install(&version, computers)?;
            }
            Request::UpdateComputer { id, version } => {
                let latest = self.newest(&version)?;
                // Asked for again: what went wrong before is forgotten.
                self.keep(|k| drop(k.failed.remove(&id)));
                self.send_update(&id, &latest).map_err(bad)?;
                self.updates_changed();
            }
            _ => return Err(bad("not an updates request")),
        }
        let me = self.clone();
        // (Finding out how this program updates may ask the system.)
        tokio::task::spawn_blocking(move || to_value(me.update_status()))
            .await
            .map_err(internal)?
    }

    fn keep(&self, change: impl FnOnce(&mut Kept)) {
        let kept = {
            let mut st = self.updates.st.lock();
            let before = st.kept.clone();
            change(&mut st.kept);
            if st.kept == before {
                return;
            }
            st.kept.clone()
        };
        if let Ok(text) = serde_json::to_string(&kept) {
            let _ = self.store.kv_set(KV, &text);
        }
    }

    pub(super) fn update_status(&self) -> UpdateStatus {
        let source = Source::current().ok();
        let machines = self.machine_list();
        let (check, auto) = {
            let c = self.config.read();
            (c.updates.check, c.updates.auto)
        };
        let now = now_ms();
        let way = self.update_way();
        let last = self.updates.here.last().map(|d| d.outcome);
        let brings = selfupdate::trial::brings_computers();
        let st = self.updates.st.lock();
        let latest = st.latest.as_ref().map(|s| {
            let r = &s.release;
            ReleaseInfo {
                version: r.version.clone(),
                date: r.date.clone(),
                notes: r.notes.clone(),
                page: source.map(|s| s.page(&r.version)).unwrap_or_default(),
                sizes: r.files.iter().map(|(p, f)| (p.clone(), f.size)).collect(),
                manifest: s.manifest.clone(),
                signature: s.signature.clone(),
            }
        });
        let newest = latest.as_ref().map(|l| l.version.clone());
        UpdateStatus {
            current: CURRENT.into(),
            platform: Some(tessera_release::cli_platform()),
            available: newest.as_ref().is_some_and(|v| newer(v, CURRENT)),
            checked_at: st.kept.checked_at,
            problem: st.problem.clone(),
            check,
            auto,
            way,
            step: st.step.clone(),
            last,
            computers: machines
                .iter()
                .map(|m| {
                    let heard = st.heard.get(&m.id).copied().unwrap_or_default();
                    let told = st.computers.get(&m.id).map(|t| (t, heard));
                    let row = row(m, newest.as_deref(), told, st.kept.failed.get(&m.id), now);
                    follows(row, brings)
                })
                .collect(),
            latest,
        }
    }

    /// How this server takes a new version. Where it can't change its
    /// program, somebody may have done it for it (`sudo tessera update`):
    /// then starting again is all that is left.
    fn update_way(&self) -> UpdateWay {
        let way = selfupdate::my_way().clone();
        if way != UpdateWay::Itself && self.updates.here.replaced() {
            return UpdateWay::Itself;
        }
        way
    }

    fn updates_changed(&self) {
        let _ = self.events.send(Event::UpdatesChanged {
            status: self.update_status(),
        });
    }

    fn update_step(&self, version: &str, stage: Option<(UpdateStage, Option<u8>)>) {
        {
            let mut st = self.updates.st.lock();
            let since = match (&st.step, stage) {
                (Some(old), Some((stage, _))) if old.stage == stage => old.since,
                _ => now_ms(),
            };
            st.step = stage.map(|(stage, percent)| UpdateStep {
                version: version.into(),
                stage,
                percent,
                since,
            });
        }
        self.updates_changed();
    }

    // ── Knowing ──────────────────────────────────────────────────────────

    /// Look whether there is a new version. Who comes while one looks waits
    /// for its answer. `asked`: a person did, and hears why it failed.
    async fn look(self: &Arc<Self>, asked: bool) {
        let before = self.updates.st.lock().looks;
        let _one = self.updates.looking.lock().await;
        if self.updates.st.lock().looks != before {
            return;
        }
        let found = match Source::current() {
            Ok(source) => tessera_release::latest(&source).await,
            Err(e) => Err(e),
        };
        self.looked(found.map_err(|e| e.to_string()), asked, now_ms());
    }

    /// What became of a look.
    fn looked(self: &Arc<Self>, found: Result<Signed, String>, asked: bool, now: u64) {
        let known = self.updates.st.lock().latest.clone();
        let old = (found.as_ref().ok()).and_then(|f| selfupdate::older(known.as_ref()?, f));
        let found = found.and_then(|f| match &old {
            Some(why) => Err(why.clone()),
            None => Ok(f),
        });
        let problem = found.as_ref().err().cloned();
        self.keep(|k| {
            k.tried_at = Some(now);
            match &problem {
                None => {
                    (k.checked_at, k.failing_since) = (Some(now), None);
                    k.told_blind = false;
                }
                Some(_) => k.failing_since = k.failing_since.or(Some(now)),
            }
        });
        let blind = {
            let mut st = self.updates.st.lock();
            st.looks += 1;
            let since = |ms| (st.kept.failing_since).is_some_and(|at| now.saturating_sub(at) >= ms);
            let (long, too_long) = (since(QUIETLY), since(TOO_LONG));
            st.problem = problem.filter(|_| asked || long || old.is_some());
            (st.problem.clone()).filter(|_| too_long && !st.kept.told_blind)
        };
        if let Some(why) = blind {
            self.keep(|k| k.told_blind = true);
            self.update_news("No look for new versions has worked for two weeks", why);
        }
        if let Ok(signed) = found {
            if let Err(e) = selfupdate::keep_known(&self.paths.data_dir, &signed) {
                tracing::warn!("couldn't keep the newest version found: {e}");
            }
            let version = signed.release.version.clone();
            self.updates.st.lock().latest = Some(signed);
            self.tell_of(&version);
        }
        // Whoever couldn't the last time.
        self.others_follow(None);
    }

    /// One silent line in the inbox for a new version, once.
    fn tell_of(&self, version: &str) {
        let told = self.updates.st.lock().kept.told.as_deref() == Some(version);
        if told || !newer(version, CURRENT) {
            return;
        }
        self.keep(|k| k.told = Some(version.into()));
        self.update_news(&format!("Tessera {version} is ready"), String::new());
    }

    fn update_news(&self, title: &str, body: String) {
        let _ = self.send_notification(NewNotification {
            title: title.into(),
            says: title.into(),
            body,
            from: "Tessera".into(),
            kind: "update".into(),
            source_key: "tessera_update".into(),
            quiet: true,
            ..Default::default()
        });
    }

    /// Looks once a day, and at night installs what it found where the user
    /// wants that.
    pub(super) async fn look_for_updates(weak: Weak<Self>) {
        if let Some(me) = weak.upgrade() {
            let _ = tokio::task::spawn_blocking(move || me.updates_at_start()).await;
        }
        loop {
            tokio::time::sleep(Duration::from_secs(5 * 60)).await;
            let Some(me) = weak.upgrade() else { return };
            let set = me.config.read().updates.clone();
            let kept = me.updates.st.lock().kept.clone();
            if set.check && now_ms() >= due(&kept, me.started_at, me.updates.chance) {
                me.look(false).await;
            }
            if set.auto {
                me.maybe_tonight();
            }
        }
    }

    /// What the last run left: what it knew, and how an update went.
    fn updates_at_start(self: &Arc<Self>) {
        let kept: Kept = self
            .store
            .kv_get(KV)
            .ok()
            .flatten()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        let latest = selfupdate::known(&self.paths.data_dir);
        {
            let mut st = self.updates.st.lock();
            st.kept = kept;
            if st.latest.is_none() {
                st.latest = latest;
            }
        }
        self.updates.here.tidy();
        // Asked of the system now, so nobody waits for it later.
        let _ = selfupdate::my_way();
        self.after_an_update();
    }

    fn after_an_update(self: &Arc<Self>) {
        let last = self.updates.here.last();
        // "… is ready" is no news once it runs.
        let told = self.updates.st.lock().kept.told.clone();
        if told.is_some_and(|v| !newer(&v, CURRENT)) {
            self.keep(|k| k.told = None);
            match self.store.settle_own_notifications("update") {
                Ok(ids) if !ids.is_empty() => {
                    let _ = self.events.send(Event::NotificationsSeen { ids });
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("settling the news of an update: {e}"),
            }
        }
        if let Some(d) = &last {
            if d.outcome.ok && d.computers && d.outcome.version == CURRENT {
                self.keep(|k| k.computers = Some(CURRENT.into()));
            }
            // Nobody was watching: the inbox says that it didn't work.
            if !d.outcome.ok && d.outcome.by_itself {
                let version = &d.outcome.version;
                let news = self.updates.st.lock().kept.told_failed.as_ref() != Some(version);
                if news && !d.retry {
                    self.keep(|k| k.told_failed = Some(version.clone()));
                    self.update_news(
                        &format!("Tessera {version} wasn't installed"),
                        d.outcome.message.clone(),
                    );
                }
            }
        }
        self.updates_changed();
        self.others_follow(None);
    }

    fn maybe_tonight(self: &Arc<Self>) {
        let latest = match &self.updates.st.lock().latest {
            Some(l) => l.release.version.clone(),
            None => return,
        };
        let now = time::OffsetDateTime::now_utc().to_offset(crate::jobs::local_offset());
        let last = self.updates.here.last();
        if tonight(
            now.hour(),
            now.minute(),
            self.updates.chance,
            &latest,
            last.as_ref(),
        ) && self.update_way() == UpdateWay::Itself
            && self.nothing_going_on()
            && let Err(e) = self.start_update(&latest, true, true)
        {
            tracing::debug!("not tonight: {}", e.message);
        }
    }

    /// No chat works, no command of one runs, nobody is asked anything and
    /// no terminal is open.
    fn nothing_going_on(&self) -> bool {
        !self.at_work() && !inbox::anybody_waited_for() && !self.terminals.any_open()
    }

    // ── Installing ───────────────────────────────────────────────────────

    /// The newest version, if that is the one meant.
    fn newest(&self, version: &str) -> Result<Signed, ApiError> {
        let latest = self.updates.st.lock().latest.clone();
        latest
            .filter(|l| l.release.version == version)
            .ok_or_else(|| {
                bad(format!(
                    "Tessera {version} isn't the newest version any more. Look again."
                ))
            })
    }

    fn install(self: &Arc<Self>, version: &str, computers: bool) -> Result<(), ApiError> {
        self.newest(version)?;
        if version == CURRENT {
            // This server is there already: the others may follow.
            if computers {
                self.keep(|k| {
                    k.computers = Some(version.into());
                    k.failed.clear();
                });
                self.others_follow(None);
                self.updates_changed();
            }
            return Ok(());
        }
        if !newer(version, CURRENT) {
            return Err(bad(format!("Tessera {CURRENT} is newer than {version}.")));
        }
        if let UpdateWay::ByHand { why, .. } = self.update_way() {
            return Err(bad(why));
        }
        self.start_update(version, false, computers)
    }

    fn start_update(
        self: &Arc<Self>,
        version: &str,
        by_itself: bool,
        computers: bool,
    ) -> Result<(), ApiError> {
        let signed = self.newest(version)?;
        if selfupdate::trial::on() {
            return Err(bad(
                "The last update is only just running. Try again in a minute.",
            ));
        }
        // A second press finds it going on.
        if self.updates.busy.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        self.keep(|k| k.failed.clear());
        self.update_step(version, Some((UpdateStage::Downloading, Some(0))));
        let me = self.clone();
        tokio::spawn(async move {
            let version = signed.release.version.clone();
            tracing::info!("updating Tessera from {CURRENT} to {version}");
            let Err(why) = me.update_to(&signed, by_itself, computers).await else {
                return;
            };
            tracing::warn!("not updated to {version}: {}", why.message);
            me.updates.here.record(&Done {
                outcome: UpdateOutcome {
                    version: version.clone(),
                    from: CURRENT.into(),
                    at: now_ms(),
                    ok: false,
                    message: why.message,
                    by_itself,
                },
                computers: false,
                retry: why.retry,
            });
            me.updates.here.tidy();
            // Held back for a restart that doesn't come.
            me.wind_down(0, Some(FOR));
            me.updates.busy.store(false, Ordering::SeqCst);
            me.update_step(&version, None);
        });
        Ok(())
    }

    /// Returns only when it didn't work, or this process is about to end.
    async fn update_to(
        self: &Arc<Self>,
        signed: &Signed,
        by_itself: bool,
        computers: bool,
    ) -> Result<(), selfupdate::Stopped> {
        let version = signed.release.version.as_str();
        let here = self.updates.here.clone();
        let source = Source::current()?;
        let mut shown = std::time::Instant::now();
        let on_way = |percent: u8| {
            if percent == 100 || shown.elapsed() >= Duration::from_millis(300) {
                shown = std::time::Instant::now();
                self.update_step(version, Some((UpdateStage::Downloading, Some(percent))));
            }
        };
        #[cfg(windows)]
        let ready = selfupdate::windows::fetch(&source, signed, &here, on_way).await?;
        #[cfg(not(windows))]
        let ready = selfupdate::prepare(&source, signed, &here, on_way).await?;
        self.update_step(version, Some((UpdateStage::Waiting, None)));
        self.come_to_rest(if by_itself {
            // It began with nothing going on.
            Duration::from_secs(5)
        } else {
            REST
        })
        .await;
        #[cfg(windows)]
        {
            let setup = {
                let (here, version) = (here.clone(), version.to_string());
                tokio::task::spawn_blocking(move || {
                    selfupdate::windows::start(&here, &ready, &version, by_itself, computers)
                })
                .await
                .map_err(|e| selfupdate::Stopped {
                    message: e.to_string(),
                    retry: true,
                })??
            };
            self.update_step(version, Some((UpdateStage::Restarting, None)));
            Err(selfupdate::windows::wait(&here, setup).await)
        }
        #[cfg(not(windows))]
        {
            // Until here a stop, a crash or a power cut leaves everything as
            // it was. The program itself changes when nothing of ours runs
            // any more: at the start that comes now.
            selfupdate::stage(&here, &ready, by_itself, computers)?;
            self.update_step(version, Some((UpdateStage::Restarting, None)));
            // The word reaches the devices before their connection ends.
            tokio::time::sleep(Duration::from_millis(500)).await;
            #[cfg(target_os = "linux")]
            {
                let restarts = tokio::task::spawn_blocking(|| {
                    again::Unit::mine().is_some_and(|unit| unit.restart())
                });
                if restarts.await.unwrap_or(false) {
                    // systemd stops this process now. Should it not:
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    if self.stopping.load(Ordering::SeqCst) {
                        return Ok(());
                    }
                    tracing::warn!("systemd didn't restart Tessera; starting again in place");
                }
            }
            again::leave(&here.program);
            self.updates.leaving.send_replace(true);
            Ok(())
        }
    }

    /// Nothing new starts, and what runs gets `most` to end. The rest goes
    /// on after the restart.
    async fn come_to_rest(&self, most: Duration) {
        let until = tokio::time::Instant::now() + most;
        let mut quiet = 0;
        while tokio::time::Instant::now() < until {
            // Seen twice: between two steps of a chat nothing runs either.
            quiet = if self.wind_down(120, Some(FOR)).running.is_empty() {
                quiet + 1
            } else {
                0
            };
            if quiet == 2 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    // ── The user's other computers ───────────────────────────────────────

    /// Ask the user's other computers (or the one that just came) to take
    /// the version they are to run.
    fn others_follow(self: &Arc<Self>, only: Option<&str>) {
        let latest = {
            let st = self.updates.st.lock();
            let Some(latest) = st.latest.clone() else {
                return;
            };
            if st.kept.computers.as_ref() != Some(&latest.release.version) {
                return;
            }
            latest
        };
        let ready: Vec<String> = self
            .update_status()
            .computers
            .into_iter()
            .filter(|c| c.state == ComputerUpdateState::Ready)
            .map(|c| c.id)
            .filter(|id| only.is_none_or(|o| o == id))
            .collect();
        for id in ready {
            if let Err(why) = self.send_update(&id, &latest) {
                tracing::debug!("computer {id} doesn't update now: {why}");
            }
        }
        self.updates_changed();
    }

    fn send_update(&self, id: &str, latest: &Signed) -> Result<(), String> {
        let version = &latest.release.version;
        let row = self
            .update_status()
            .computers
            .into_iter()
            .find(|c| c.id == id)
            .ok_or("There is no such computer.")?;
        match row.state {
            ComputerUpdateState::Ready => {}
            ComputerUpdateState::Current | ComputerUpdateState::Updating => return Ok(()),
            ComputerUpdateState::Offline => {
                return Err(row
                    .message
                    .unwrap_or_else(|| format!("{} isn't connected.", row.name)));
            }
            _ => return Err(row.message.unwrap_or_default()),
        }
        let sent = self.machine_tx(id).is_some_and(|tx| {
            tx.try_send(Event::NodeUpdate {
                manifest: latest.manifest.clone(),
                signature: latest.signature.clone(),
            })
            .is_ok()
        });
        if !sent {
            return Err(format!("{} can't be reached right now.", row.name));
        }
        let mut st = self.updates.st.lock();
        st.heard.insert(id.into(), now_ms());
        st.computers.insert(
            id.into(),
            Told {
                version: version.clone(),
                stage: Some(UpdateStage::Downloading),
                percent: None,
                message: None,
                retry: false,
                by_hand: None,
            },
        );
        Ok(())
    }

    pub(super) fn node_update_state(&self, id: &str, told: Told) {
        // It tried and went back: not again by itself.
        let failed = told.stage.is_none() && told.by_hand.is_none() && !told.retry;
        if let Some(why) = told.message.clone().filter(|_| failed) {
            self.keep(|k| {
                k.failed.insert(id.into(), (told.version.clone(), why));
            });
        }
        {
            let mut st = self.updates.st.lock();
            st.heard.insert(id.into(), now_ms());
            st.computers.insert(id.into(), told);
        }
        self.updates_changed();
    }

    /// Its user paused it, or lets it go on: then it follows.
    pub(super) fn node_changed(&self, id: &str) {
        if self.updates.st.lock().latest.is_none() {
            return;
        }
        let (me, id) = (self.me.clone(), id.to_string());
        tokio::spawn(async move {
            if let Some(me) = me.upgrade() {
                me.updates_changed();
                me.others_follow(Some(&id));
            }
        });
    }

    /// A computer connected: maybe as the new version, maybe to follow now.
    pub(super) fn node_came(&self, id: &str) {
        let known = {
            let mut st = self.updates.st.lock();
            st.computers.remove(id);
            st.latest.is_some()
        };
        if !known {
            return;
        }
        let (me, id) = (self.me.clone(), id.to_string());
        tokio::spawn(async move {
            // It says first what it has to say about an update itself.
            tokio::time::sleep(Duration::from_secs(3)).await;
            if let Some(me) = me.upgrade() {
                me.updates_changed();
                me.others_follow(Some(&id));
            }
        });
    }
}

/// Who holds new work back meanwhile (`winding.rs`).
const FOR: &str = "tessera-update";

#[cfg(test)]
mod tests;
