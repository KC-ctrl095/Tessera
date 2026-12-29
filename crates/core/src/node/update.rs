//! A machine takes a new version of its own program: the same way as the
//! server (`crate::selfupdate`), asked by it (`node_update`).
//!
//! The server only passes the published release on. This computer proves it
//! with its own key, takes only a newer version, and downloads it itself, so
//! nobody else decides what gets installed here. What its user stopped or
//! paused is left alone.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tessera_proto::{Request, UpdateStage, UpdateWay};
use tessera_release::Source;

use super::runner::{Link, Node};
use crate::selfupdate::{self, Here, Role, Stopped, again, trial};
use crate::util::now_ms;

const CURRENT: &str = env!("CARGO_PKG_VERSION");
/// How long what runs here may go on before the restart.
const REST: Duration = Duration::from_secs(60);
/// A program replaced by another Tessera that shares it is on trial there
/// first: this one follows once that is over.
const SETTLED: u64 = 6 * 60_000;
const LOOK_EVERY: u64 = 60_000;

pub(super) struct Update {
    here: Here,
    /// One is being taken.
    busy: AtomicBool,
    /// Nothing new starts here until the restart.
    resting: AtomicBool,
    leaving: tokio_util::sync::CancellationToken,
    looked: AtomicU64,
}

impl Update {
    pub(super) fn new(data_dir: &Path) -> Self {
        Self {
            here: Here::new(data_dir, Role::Node),
            busy: AtomicBool::new(false),
            resting: AtomicBool::new(false),
            leaving: Default::default(),
            looked: AtomicU64::new(now_ms()),
        }
    }

    pub(super) async fn leaving(&self) {
        self.leaving.cancelled().await
    }

    pub(super) fn comes_to_rest(&self) -> bool {
        self.resting.load(Ordering::SeqCst)
    }
}

/// `node_update_state` for `version`.
fn about(version: &str, stage: Option<UpdateStage>, percent: Option<u8>) -> Request {
    Request::NodeUpdateState {
        version: version.into(),
        stage,
        percent,
        message: None,
        retry: false,
        by_hand: None,
    }
}

fn instead(version: &str, why: Stopped) -> Request {
    Request::NodeUpdateState {
        version: version.into(),
        stage: None,
        percent: None,
        message: Some(why.message),
        retry: why.retry,
        by_hand: None,
    }
}

/// Not in the state it is in now.
fn not_now(why: impl Into<String>) -> Stopped {
    Stopped {
        message: why.into(),
        retry: true,
    }
}

impl Node {
    /// Said after each hello: that it can't update itself, or that the last
    /// new version didn't come up here.
    pub(super) fn tell_of_updates(self: &Arc<Self>, link: &Arc<dyn Link>) {
        let (me, link) = (self.clone(), link.clone());
        tokio::spawn(async move {
            let said = tokio::task::spawn_blocking(move || {
                if let UpdateWay::ByHand { kind, .. } = selfupdate::my_way().clone() {
                    return Some(Request::NodeUpdateState {
                        version: CURRENT.into(),
                        stage: None,
                        percent: None,
                        message: None,
                        retry: false,
                        by_hand: Some(kind),
                    });
                }
                let d = me.update.here.last()?;
                let why = Stopped {
                    message: d.outcome.message,
                    retry: false,
                };
                (!d.outcome.ok && !d.retry).then(|| instead(&d.outcome.version, why))
            });
            if let Ok(Some(word)) = said.await {
                let _ = link.call(word).await;
            }
        });
    }

    /// The server passes a published version on.
    pub(super) async fn take_update(
        self: Arc<Self>,
        link: Arc<dyn Link>,
        manifest: String,
        signature: String,
    ) {
        if self.update.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let version = tessera_release::prove(&manifest, &signature)
            .map(|s| s.release.version)
            .unwrap_or_default();
        if let Err(why) = self.try_update(&link, &manifest, &signature).await {
            tracing::warn!("not updated to {version}: {}", why.message);
            self.update.here.tidy();
            self.update.resting.store(false, Ordering::SeqCst);
            self.update.busy.store(false, Ordering::SeqCst);
            let _ = link.call(instead(&version, why)).await;
        }
    }

    async fn try_update(
        self: &Arc<Self>,
        link: &Arc<dyn Link>,
        manifest: &str,
        signature: &str,
    ) -> Result<(), Stopped> {
        if let Some(why) = self.at_rest_by_the_user() {
            return Err(not_now(why));
        }
        if trial::on() {
            return Err(not_now("The last update there is only just running."));
        }
        let source = Source::current()?;
        let signed = source.prove(manifest, signature)?;
        let version = signed.release.version.clone();
        if !tessera_release::newer(&version, CURRENT) {
            return Err(not_now(format!("It runs Tessera {CURRENT} already.")));
        }
        if let UpdateWay::ByHand { why, .. } = selfupdate::my_way() {
            return Err(not_now(why.clone()));
        }
        tracing::info!("updating Tessera from {CURRENT} to {version}");
        // Its progress goes out in order, the newest when there are several.
        let (progress, mut news) = tokio::sync::watch::channel(0u8);
        let teller = {
            let (link, version) = (link.clone(), version.clone());
            tokio::spawn(async move {
                loop {
                    let now = *news.borrow_and_update();
                    let word = about(&version, Some(UpdateStage::Downloading), Some(now));
                    let _ = link.call(word).await;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    if news.changed().await.is_err() {
                        break;
                    }
                }
            })
        };
        let on_way = |p| {
            progress.send_replace(p);
        };
        let here = &self.update.here;
        #[cfg(windows)]
        let ready = selfupdate::windows::fetch(&source, &signed, here, on_way).await;
        #[cfg(not(windows))]
        let ready = selfupdate::prepare(&source, &signed, here, on_way).await;
        drop(progress);
        teller.abort();
        let ready = ready?;
        let _ = link
            .call(about(&version, Some(UpdateStage::Waiting), None))
            .await;
        self.come_to_rest().await;
        // Stopped or paused meanwhile: not now.
        if let Some(why) = self.at_rest_by_the_user() {
            return Err(not_now(why));
        }
        #[cfg(windows)]
        let setup = selfupdate::windows::start(here, &ready, &version, false, false)?;
        #[cfg(not(windows))]
        selfupdate::stage(here, &ready, false, false)?;
        let _ = link
            .call(about(&version, Some(UpdateStage::Restarting), None))
            .await;
        #[cfg(windows)]
        return Err(selfupdate::windows::wait(here, setup).await);
        #[cfg(not(windows))]
        {
            self.start_again().await;
            Ok(())
        }
    }

    async fn come_to_rest(&self) {
        self.update.resting.store(true, Ordering::SeqCst);
        let until = tokio::time::Instant::now() + REST;
        while self.running() > 0 && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    async fn start_again(&self) {
        let program = self.update.here.program.clone();
        #[cfg(target_os = "linux")]
        {
            let restarts = tokio::task::spawn_blocking(|| {
                again::Unit::mine().is_some_and(|unit| unit.restart())
            });
            if restarts.await.unwrap_or(false) {
                // systemd stops this process now. Should it not:
                tokio::time::sleep(Duration::from_secs(15)).await;
            }
        }
        again::leave(&program);
        self.update.leaving.cancel();
    }

    /// The program this one shares with a server was made newer by it (or
    /// by hand): follow, once that has proven itself and nothing runs here.
    pub(super) fn update_tick(self: &Arc<Self>) {
        let now = now_ms();
        if now.saturating_sub(self.update.looked.load(Ordering::Relaxed)) < LOOK_EVERY {
            return;
        }
        self.update.looked.store(now, Ordering::Relaxed);
        if trial::on() || self.running() > 0 || self.update.busy.load(Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            let node = me.clone();
            let newer = tokio::task::spawn_blocking(move || {
                let here = &node.update.here;
                // One that didn't come up here isn't tried again.
                here.pending().is_none() && here.settled(SETTLED) && here.replaced()
            });
            if !newer.await.unwrap_or(false)
                || me.at_rest_by_the_user().is_some()
                || me.update.busy.swap(true, Ordering::SeqCst)
            {
                return;
            }
            me.come_to_rest().await;
            match selfupdate::follow(&me.update.here) {
                Ok(()) => me.start_again().await,
                Err(why) => {
                    tracing::debug!("not following the new program: {}", why.message);
                    me.update.resting.store(false, Ordering::SeqCst);
                    me.update.busy.store(false, Ordering::SeqCst);
                }
            }
        });
    }
}
