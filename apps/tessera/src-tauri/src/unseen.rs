//! What a phone's page is told while nobody looks at it.
//!
//! Every event is a script of its own for the web view there (`page_events.rs`): a dozen wake-ups in two
//! processes, for a page nobody sees. So what chats at work send all the time waits here while the app is away.
//! The page gets it in one piece, each event with the moment it came: before anything that can't wait, before it
//! asks something, once it is much, and when the app is back. Nothing is left out, and nothing comes in another order.

use std::collections::HashMap;
use std::fmt::Write;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tessera_proto::{ChatNow, Event, SessionInfo, SessionStatus};

/// The page reads `[[when, event], …]` (`ui/src/lib/transport.ts`).
const TOGETHER: &str = "tessera://events";
/// Then the page takes it: coming back to the app, it never has more than this to catch up on.
const MUCH: usize = crate::page_events::BATCH;
const LONG: Duration = Duration::from_secs(30);

/// Where a chat stands, as every list has it: at work, needs somebody, done, stopped. Not what it does just now.
type Stand = (SessionStatus, ChatNow);

fn stand(session: &SessionInfo) -> Stand {
    let ChatNow {
        needs,
        done,
        stopped,
        ended,
        ..
    } = session.now.clone();
    let now = ChatNow {
        needs,
        done,
        stopped,
        ended,
        ..ChatNow::default()
    };
    (session.status, now)
}

#[derive(Default)]
struct Kept {
    away: bool,
    /// How many questions of the page are under way.
    asked: usize,
    since: Option<Instant>,
    text: String,
    /// Where the chats stood by what came last, since the app was left.
    stands: HashMap<String, Stand>,
}

impl Kept {
    /// What a chat at work sends all the time. The page only shows it. Where a chat stands goes at once when it
    /// changes: the first picture after coming back is no chat at work that ended meanwhile. Anything else too:
    /// pages, terminals and voice answer to it, and a kind this app doesn't know yet may be one of those.
    fn can_wait(&mut self, e: &Event) -> bool {
        if let Event::SessionUpdated { session } = e {
            let now = stand(session);
            return self.stands.insert(session.id.clone(), now.clone()) == Some(now);
        }
        matches!(
            e,
            Event::StreamStarted { .. }
                | Event::StreamDelta { .. }
                | Event::StreamEnded { .. }
                | Event::ToolStarted { .. }
                | Event::ToolOutput { .. }
                | Event::EntryAdded { .. }
                | Event::EntryNoted { .. }
                // (A command on another computer. Never `activity: false`: questions hang on that one.)
                | Event::MachinesChanged { activity: true }
        )
    }

    fn give(&mut self, give: impl FnOnce(String)) {
        self.since = None;
        if !self.text.is_empty() {
            let mut text = std::mem::take(&mut self.text);
            text.push(']');
            give(text);
        }
    }
}

/// The lock is held while a piece goes out, so nothing that comes later can overtake it.
#[derive(Default)]
pub(crate) struct Unseen(Mutex<Kept>);

impl Unseen {
    /// Whether the event waits. `now` only counts how long the first one has waited.
    fn keep(&self, e: &Event, now: Instant, give: impl FnOnce(String)) -> bool {
        let mut kept = self.0.lock();
        // (Asked in any case: it remembers what the page is told.)
        if !kept.away || !kept.can_wait(e) || kept.asked > 0 {
            return false;
        }
        let Ok(event) = serde_json::to_string(e) else {
            return false;
        };
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let begin = if kept.text.is_empty() { '[' } else { ',' };
        let _ = write!(kept.text, "{begin}[{at},{event}]");
        let since = *kept.since.get_or_insert(now);
        if kept.text.len() > MUCH || now.saturating_duration_since(since) >= LONG {
            kept.give(give);
        }
        true
    }

    fn catch_up(&self, give: impl FnOnce(String)) {
        self.0.lock().give(give);
    }

    fn asked(&self, give: impl FnOnce(String)) {
        let mut kept = self.0.lock();
        kept.asked += 1;
        kept.give(give);
    }

    fn answered(&self) {
        self.0.lock().asked -= 1;
    }
}

fn give(app: &AppHandle) -> impl FnOnce(String) + '_ {
    move |text| {
        let _ = app.emit_str(TOGETHER, text);
    }
}

/// Whether the event waits until somebody looks. If not, tell the page now (`page_events::tell`).
pub(crate) fn keep(app: &AppHandle, e: &Event) -> bool {
    app.state::<Unseen>().keep(e, Instant::now(), give(app))
}

/// Something is told now, and counts on what came before it.
pub(crate) fn catch_up(app: &AppHandle) {
    app.state::<Unseen>().catch_up(give(app));
}

/// The page asks the server something. Until this is dropped nothing waits: the answer may count on any news that
/// came before it, and would overtake what is handed over together with it.
pub(crate) struct Asking(AppHandle);

pub(crate) fn asking(app: &AppHandle) -> Asking {
    app.state::<Unseen>().asked(give(app));
    Asking(app.clone())
}

impl Drop for Asking {
    fn drop(&mut self) {
        self.0.state::<Unseen>().answered();
    }
}

/// Android: the app left the screen, or is back on it.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn away(app: &AppHandle, away: bool) {
    let Some(unseen) = app.try_state::<Unseen>() else {
        return;
    };
    {
        let mut kept = unseen.0.lock();
        kept.away = away;
        kept.stands = HashMap::new();
    }
    if !away {
        // Not from the window's own thread: scripts from there go ahead of those under way.
        let app = app.clone();
        tauri::async_runtime::spawn(async move { catch_up(&app) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn event(v: Value) -> Event {
        serde_json::from_value(v).unwrap()
    }
    fn delta(n: usize) -> Event {
        let delta = json!({ "part": "text", "index": 0, "text": n.to_string() });
        event(json!({ "type": "stream_delta", "session_id": "s", "delta": delta }))
    }
    fn away() -> Unseen {
        let unseen = Unseen::default();
        unseen.0.lock().away = true;
        unseen
    }
    /// The words of a piece, as the page reads it.
    fn words(piece: &str) -> Vec<String> {
        let news: Vec<(u64, Value)> = serde_json::from_str(piece).unwrap();
        assert!(news.windows(2).all(|w| w[0].0 <= w[1].0));
        assert!(news[0].0 > 1_700_000_000_000);
        let word = |(_, e): &(u64, Value)| e["delta"]["text"].as_str().unwrap_or("-").to_owned();
        news.iter().map(word).collect()
    }

    /// What a chat at work says in half a minute reaches a page nobody sees as one script, not as hundreds.
    #[test]
    fn a_page_nobody_sees_is_told_once_what_came_in_half_a_minute() {
        let unseen = away();
        let (began, mut pieces) = (Instant::now(), Vec::new());
        for n in 0..400 {
            let now = began + Duration::from_millis(72 * n as u64);
            assert!(unseen.keep(&delta(n), now, |p| pieces.push(p)));
        }
        assert!(pieces.is_empty());
        let late = began + LONG;
        assert!(unseen.keep(&delta(400), late, |p| pieces.push(p)));
        assert_eq!(pieces.len(), 1);
        let all: Vec<_> = (0..=400).map(|n| n.to_string()).collect();
        assert_eq!(words(&pieces[0]), all);
        // The next one begins anew.
        assert!(unseen.keep(&delta(0), late, |p| pieces.push(p)));
        unseen.catch_up(|p| pieces.push(p));
        assert_eq!(words(&pieces[1]), ["0"]);
        unseen.catch_up(|p| pieces.push(p));
        assert_eq!(pieces.len(), 2);
    }

    #[test]
    fn what_cannot_wait_goes_at_once_and_behind_what_came_before() {
        let unseen = away();
        let mut pieces = Vec::new();
        let now = Instant::now();
        for n in 0..3 {
            assert!(unseen.keep(&delta(n), now, |p| pieces.push(p)));
        }
        let exit = event(json!({ "type": "terminal_exit", "id": "t", "reason": "" }));
        // A computer came, went, or needs an answer. (What a command did there waits, twice with each.)
        let computers = Event::MachinesChanged { activity: false };
        assert!(unseen.keep(&Event::MachinesChanged { activity: true }, now, |_| {}));
        for e in [exit, Event::ProvidersChanged, Event::Resync, computers] {
            assert!(!unseen.keep(&e, now, |p| pieces.push(p)));
        }
        // `page_events::tell` begins with this.
        unseen.catch_up(|p| pieces.push(p));
        assert_eq!(pieces.len(), 1);
        assert_eq!(words(&pieces[0]), ["0", "1", "2", "-"]);
    }

    fn chat(status: &str, now: Value) -> Event {
        event(json!({ "type": "session_updated", "session": {
            "id": "s", "title": "", "kind": "chat", "cwd": "/", "model": { "provider": "p", "model": "m" },
            "thinking": "auto", "permission": "default", "status": status, "now": now, "members": [], "preview": "",
            "created_at": 0, "updated_at": 0, "last_seq": 0, "pinned": false, "archived": false,
            "usage": { "input": 0, "output": 0, "cache_read": 0, "cache_write": 0 },
            "context": { "tokens": 0, "window": 0, "compactions": 0 }
        }}))
    }

    /// Coming back, the first picture says of each chat whether it is at work, needs somebody, is done or stopped.
    /// That it goes on to the next step wakes nobody.
    #[test]
    fn where_a_chat_stands_is_told_at_once_and_not_each_of_its_steps() {
        let unseen = away();
        let now = Instant::now();
        let waits = |e: &Event| {
            let kept = unseen.keep(e, now, |_| panic!("it isn't much"));
            if !kept {
                // `page_events::tell` begins with this.
                unseen.catch_up(|_| {});
            }
            kept
        };
        assert!(!waits(&chat("running", json!({ "doing": "Reading" }))));
        let model = json!({ "provider": "p", "model": "m" });
        for n in 0..40 {
            assert!(waits(&event(
                json!({ "type": "stream_started", "session_id": "s", "model": model })
            )));
            assert!(waits(&delta(n)));
            assert!(waits(&event(
                json!({ "type": "stream_ended", "session_id": "s" })
            )));
            assert!(waits(&event(json!({
                "type": "tool_started", "session_id": "s", "call_id": "c", "name": "bash"
            }))));
            let doing = json!({ "doing": format!("Step {n}"), "step_since": n, "far": [1, 2] });
            assert!(waits(&chat("running", doing)));
        }
        let needs = json!({ "doing": "Step 9", "needs": [{ "kind": "approval", "what": "Delete it?", "since": 1 }] });
        assert!(!waits(&chat("running", needs.clone())));
        assert!(waits(&chat("running", needs)));
        let rests = chat("idle", json!({ "ended": "The build finished" }));
        assert!(!waits(&rests));
        assert!(waits(&rests));
        // Also what came while the page asked something counts as told.
        unseen.asked(|_| {});
        assert!(!waits(&chat("running", json!({}))));
        unseen.answered();
        assert!(!waits(&rests));
    }

    #[test]
    fn nothing_waits_while_the_page_asks_something() {
        let unseen = away();
        let mut pieces = Vec::new();
        let now = Instant::now();
        assert!(unseen.keep(&delta(0), now, |p| pieces.push(p)));
        unseen.asked(|p| pieces.push(p));
        assert_eq!(words(&pieces[0]), ["0"]);
        unseen.asked(|p| pieces.push(p));
        unseen.answered();
        assert!(!unseen.keep(&delta(1), now, |p| pieces.push(p)));
        unseen.answered();
        assert!(unseen.keep(&delta(2), now, |p| pieces.push(p)));
        assert_eq!(pieces.len(), 1);
    }

    #[test]
    fn coming_back_never_means_much_to_catch_up_on() {
        let unseen = away();
        let long = event(json!({
            "type": "tool_output", "session_id": "s", "call_id": "c", "chunk": "x".repeat(10_000)
        }));
        let mut pieces = Vec::new();
        for _ in 0..100 {
            assert!(unseen.keep(&long, Instant::now(), |p| pieces.push(p)));
            assert!(unseen.0.lock().text.len() <= MUCH);
        }
        assert_eq!(pieces.len(), 14);
        // The page draws and takes input between two pieces of this size.
        assert!(pieces.iter().all(|p| p.len() < (64 << 10) + 11_000));
    }

    #[test]
    fn on_the_screen_nothing_waits() {
        let unseen = Unseen::default();
        for n in 0..10 {
            let now = Instant::now();
            assert!(!unseen.keep(&delta(n), now, |_| panic!("nothing was kept")));
        }
    }
}
