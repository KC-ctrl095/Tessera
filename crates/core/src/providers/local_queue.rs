//! One prompt cache per server. Reserve the next request, not the whole
//! turn: a long tool or a helper waiting for this same server must make progress.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio::time::Instant;

// A cold step took 44 s vs 5 s warm. One refill in eight steps costs
// about 10 s/step. Don't start another after 90 s, or wait long for a tool.
const STEPS: u8 = 8;
const SLICE: Duration = Duration::from_secs(90);
const GAP: Duration = Duration::from_secs(2);
// A review replaces even the just-finished chat's whole prefix. Leave
// room for a follow-up; unlike titles it doesn't have a short deadline.
const REVIEW_IDLE: Duration = Duration::from_secs(3);

pub(crate) type ShowWait<'a> = dyn Fn(Option<&'static str>) + Sync + 'a;

#[derive(Clone, Copy)]
pub(crate) enum Work<'a> {
    Once,
    Step(&'a str, &'a ShowWait<'a>),
    /// A step that reads what the user has just said to an agent at work.
    Answer(&'a str, &'a ShowWait<'a>),
    Title,
    Review,
    Checkpoint(&'a str, &'a ShowWait<'a>),
}

impl Work<'_> {
    pub(super) fn background(self) -> bool {
        matches!(self, Self::Title | Self::Review | Self::Checkpoint(..))
    }
}

#[derive(Default)]
pub(crate) struct Slot {
    state: Mutex<State>,
    changed: Notify,
}

#[derive(Default)]
struct State {
    next: u64,
    // Foreground requests only, in arrival order (ticket, model, whether the
    // user waits for it: those go first).
    queue: VecDeque<(u64, String, bool)>,
    busy: bool,
    slice: Option<Slice>,
    last_step: Option<Instant>,
}

struct Slice {
    chat: String,
    model: String,
    until: Instant,
    steps: u8,
}

impl State {
    fn preferred(&self, now: Instant) -> Option<&Slice> {
        self.slice.as_ref().filter(|s| {
            s.steps < STEPS && now < s.until && self.last_step.is_some_and(|t| now < t + GAP)
                // A different model on the same mux keeps its FIFO position,
                // and an answer to the user is worth a cold step.
                && self.queue.iter().all(|(_, model, asked)| *model == s.model && !asked)
        })
    }

    fn admit(&mut self, ticket: u64, model: &str, work: Work<'_>) -> Result<(), Option<Instant>> {
        if self.busy {
            return Err(None);
        }
        let now = Instant::now();
        let preferred = self.preferred(now);
        let continuing = matches!(work, Work::Step(id, _) | Work::Answer(id, _) | Work::Checkpoint(id, _)
            if preferred.is_some_and(|s| s.chat == id && s.model == model));
        if !continuing {
            if work.background() {
                // A title, review or another chat's checkpoint must not slip
                // in at a handover, even when a whole slice has been used up.
                if !self.queue.is_empty() {
                    return Err(None);
                }
                let idle = if matches!(work, Work::Review) {
                    REVIEW_IDLE
                } else {
                    GAP
                };
                if let Some(t) = self.last_step.map(|t| t + idle).filter(|t| now < *t) {
                    return Err(Some(t));
                }
            } else if let Some(s) = preferred {
                return Err(self.last_step.map(|t| s.until.min(t + GAP)));
            } else if self.queue.front().is_none_or(|(id, ..)| *id != ticket) {
                return Err(None);
            }
            self.slice = match work {
                Work::Step(id, _) | Work::Answer(id, _) => Some(Slice {
                    chat: id.into(),
                    model: model.into(),
                    until: now + SLICE,
                    steps: 0,
                }),
                _ => None,
            };
        }
        if let Some(s) = &mut self.slice {
            s.steps += 1;
        }
        self.queue.retain(|(id, ..)| *id != ticket);
        self.busy = true;
        Ok(())
    }
}

// Also owns the ticket while waiting. Dropping the future (Stop, timeout,
// or a failed admission check) cannot strand the next caller.
pub(crate) struct Permit {
    slot: Arc<Slot>,
    ticket: u64,
    admitted: bool,
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut state = self.slot.state.lock();
        if self.admitted {
            state.busy = false;
            if state.slice.is_some() {
                state.last_step = Some(Instant::now());
            }
        } else {
            state.queue.retain(|(id, ..)| *id != self.ticket);
        }
        drop(state);
        self.slot.changed.notify_waiters();
    }
}

struct Waiting<'a>(&'a ShowWait<'a>);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        (self.0)(None);
    }
}

impl Slot {
    // Tool checks also use a queue on multi-slot servers. That alone must
    // not serialise titles or reviews there.
    pub(super) fn protecting_turn(&self) -> bool {
        let state = self.state.lock();
        state.busy && state.slice.is_some()
            || !state.queue.is_empty()
            || state.last_step.is_some_and(|t| t.elapsed() < REVIEW_IDLE)
    }

    pub(super) fn release(&self, chat: &str) {
        let mut state = self.state.lock();
        if state.slice.as_ref().is_some_and(|s| s.chat == chat) {
            state.slice = None;
            self.changed.notify_waiters();
        }
    }

    pub(crate) async fn acquire(self: Arc<Self>, model: &str, work: Work<'_>) -> Permit {
        let ticket = {
            let mut state = self.state.lock();
            state.next += 1;
            let ticket = state.next;
            if !work.background() {
                let asked = matches!(work, Work::Answer(..));
                let at = if asked {
                    state.queue.iter().take_while(|q| q.2).count()
                } else {
                    state.queue.len()
                };
                state.queue.insert(at, (ticket, model.into(), asked));
                // This may restore FIFO while the first waiter sleeps for a tool.
                if state.slice.as_ref().is_some_and(|s| s.model != model) {
                    self.changed.notify_waiters();
                }
            }
            ticket
        };
        let mut permit = Permit {
            slot: self.clone(),
            ticket,
            admitted: false,
        };
        let mut waiting = None;
        loop {
            let changed = self.changed.notified();
            let (until, chat) = {
                let mut state = self.state.lock();
                match state.admit(ticket, model, work) {
                    Ok(()) => {
                        permit.admitted = true;
                        return permit;
                    }
                    Err(until) => {
                        let another = match work {
                            Work::Step(id, _) | Work::Answer(id, _) | Work::Checkpoint(id, _) => {
                                state.slice.as_ref().is_some_and(|s| {
                                    s.chat != id
                                        && (state.busy || state.preferred(Instant::now()).is_some())
                                }) || state.queue.front().is_some_and(|(n, ..)| *n != ticket)
                            }
                            _ => false,
                        };
                        (until, another)
                    }
                }
            };
            // Never publish a status while holding a queue lock.
            if let Work::Step(_, show) | Work::Answer(_, show) | Work::Checkpoint(_, show) = work {
                show(Some(if chat {
                    "Waiting for the local model: another chat is using it"
                } else {
                    "Waiting for the local model"
                }));
                waiting.get_or_insert_with(|| Waiting(show));
            }
            if let Some(t) = until {
                let _ = tokio::time::timeout_at(t, changed).await;
            } else {
                changed.await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(chat: &str) -> Work<'_> {
        Work::Step(chat, &|_| {})
    }

    #[tokio::test(start_paused = true)]
    async fn a_different_model_restores_fifo_even_during_a_slice() {
        let slot = Arc::new(Slot::default());
        assert!(!slot.protecting_turn());
        let first = slot.clone().acquire("one", step("a")).await;
        assert!(slot.protecting_turn());
        let second = slot.clone().acquire("one", step("b"));
        let other = slot.clone().acquire("two", step("c"));
        tokio::pin!(second, other);
        assert!(futures::poll!(&mut second).is_pending());
        drop(first);
        assert!(futures::poll!(&mut second).is_pending());
        assert!(futures::poll!(&mut other).is_pending());
        let again = slot.acquire("one", step("a"));
        tokio::pin!(again);
        assert!(futures::poll!(&mut again).is_pending());
        assert!(futures::poll!(&mut second).is_ready());
        assert!(futures::poll!(&mut other).is_ready());
        assert!(futures::poll!(&mut again).is_ready());
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_turns_own_checkpoint_can_use_its_slice() {
        let slot = Arc::new(Slot::default());
        let checkpoint = |id| slot.clone().acquire("m", Work::Checkpoint(id, &|_| {}));
        drop(slot.clone().acquire("m", step("a")).await);
        let other = checkpoint("b");
        let review = slot.clone().acquire("m", Work::Review);
        tokio::pin!(other, review);
        assert!(futures::poll!(&mut other).is_pending());
        assert!(futures::poll!(&mut review).is_pending());
        assert!(futures::FutureExt::now_or_never(checkpoint("a")).is_some());
        tokio::time::sleep(Duration::from_secs(1)).await;
        drop(slot.clone().acquire("m", step("a")).await);
        slot.release("a");
        let ended = Instant::now();
        drop(other.await);
        assert_eq!(ended.elapsed(), GAP);
        drop(review.await);
        assert_eq!(ended.elapsed(), REVIEW_IDLE);
    }
}
