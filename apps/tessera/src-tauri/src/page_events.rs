//! What the page is told while it is open: how the connection is and what the server says, in that order.
//!
//! Where WebKit draws the page (Linux, macOS, iOS) the page takes it in batches, as answers to a command of its
//! own ([`page_events`]). Tauri's `emit` is a new script for every event, and WebKitGTK keeps the text of nearly
//! every script it ever ran, which grows to gigabytes while chats are at work. An answer is plain
//! data, gone once it is read. Windows and Android go on with `emit`: Chromium forgets its scripts.
//!
//! A page nobody sees (minimised, on another workspace) says so when it asks. What its chats write it is then told together,
//! once a second: a dozen of them write hundreds of pieces a second, and each woke the page.

use std::collections::VecDeque;
use std::fmt::Write;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::{Mutex, MutexGuard};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tessera_proto::Event;
use tokio::sync::watch;

/// WebKit draws the page, so it takes its news itself.
const TAKEN: bool = !cfg!(any(windows, target_os = "android"));
/// The server's events. A page can miss them and be told so; the rest it must hear.
pub(crate) const EVENT: &str = "tessera://event";
/// Events that waited, each with the moment it came: `[[when, event], …]`. The page reckons from that how long a step took.
const LATER: &str = "tessera://events";
/// So long.
const LATE: Duration = Duration::from_millis(100);
/// What is kept for a page that is stuck or asleep. Beyond it the page misses events, and is asked to fetch
/// what it shows again once it is back (as the server does with a slow device).
const KEPT: usize = 8 << 20;
/// One answer: small enough that the page draws and takes input between two of them.
pub(crate) const BATCH: usize = 64 << 10;
/// How long an answer waits for the news before it. A page this busy couldn't read it any sooner.
const PATIENCE: Duration = Duration::from_millis(500);
/// How long a page nobody sees rests before it takes the next news.
const REST: Duration = Duration::from_secs(1);
/// With so much waiting it doesn't. One answer brings it as much: nobody waits for its pictures in between.
const REST_KEPT: usize = KEPT / 4;

struct News {
    at: u64,
    came: Instant,
    event: bool,
    text: String,
}

#[derive(Default)]
struct Queue {
    /// Which page reads. One that was loaded anew takes over from the one before.
    page: u64,
    /// The number of the last news. The page says how far it got, so an answer that was lost is given again.
    last: u64,
    /// The last of them that somebody waits for: with that under way the page doesn't rest.
    urgent: u64,
    waiting: VecDeque<News>,
    bytes: usize,
    /// Events were missed: the page is owed a `resync`.
    behind: bool,
    /// When somebody saw the page again.
    seen: Option<Instant>,
}

impl Queue {
    fn add(&mut self, event: bool, text: String) {
        self.last += 1;
        self.bytes += text.len();
        self.waiting.push_back(News {
            at: self.last,
            came: Instant::now(),
            event,
            text,
        });
    }
}

pub(crate) struct PageEvents {
    queue: Mutex<Queue>,
    changed: watch::Sender<()>,
    /// A page at rest goes on now.
    up: watch::Sender<()>,
}

impl Default for PageEvents {
    fn default() -> Self {
        Self {
            queue: Mutex::default(),
            changed: watch::Sender::new(()),
            up: watch::Sender::new(()),
        }
    }
}

enum Next {
    /// Another page reads now.
    Over,
    Nothing,
    News(String),
}

impl PageEvents {
    /// A page starts to read. What was meant for the one before it is of no use to it: it asks for everything.
    fn open(&self) -> String {
        let mut q = self.queue.lock();
        *q = Queue {
            page: q.page + 1,
            last: q.last,
            ..Queue::default()
        };
        let answer = format!(r#"{{"page":{},"after":{},"news":[]}}"#, q.page, q.last);
        drop(q);
        self.changed.send_replace(());
        self.wake();
        answer
    }

    fn wake(&self) {
        self.up.send_replace(());
    }

    /// `can_wait`: for a page at rest.
    fn push(&self, name: &str, payload: &impl Serialize, can_wait: bool) {
        let mut q = self.queue.lock();
        let event = name == EVENT;
        if q.page == 0 || (event && q.behind) {
            return;
        }
        if event && q.bytes > KEPT {
            q.waiting.retain(|n| !n.event);
            q.bytes = q.waiting.iter().map(|n| n.text.len()).sum();
            q.behind = true;
        } else if let Ok(text) = serde_json::to_string(&(name, payload)) {
            q.add(event, text);
        }
        if !can_wait {
            q.urgent = q.last;
        }
        let much = q.bytes > REST_KEPT;
        drop(q);
        self.changed.send_replace(());
        if !can_wait || much {
            self.wake();
        }
    }

    /// The page is through with everything up to `after`. `None`: another page reads now.
    fn heard(&self, page: u64, after: u64) -> Option<MutexGuard<'_, Queue>> {
        let mut q = self.queue.lock();
        if q.page != page {
            return None;
        }
        let before = q.waiting.len();
        while q.waiting.front().is_some_and(|n| n.at <= after) {
            q.bytes -= q.waiting.pop_front().map_or(0, |n| n.text.len());
        }
        if q.waiting.len() < before {
            self.changed.send_replace(());
        }
        Some(q)
    }

    /// `most`: so many bytes in one answer, or one piece of news.
    fn look(&self, page: u64, after: u64, most: usize) -> Next {
        let Some(mut q) = self.heard(page, after) else {
            return Next::Over;
        };
        if q.waiting.is_empty() && std::mem::take(&mut q.behind) {
            q.add(true, format!(r#"["{EVENT}",{{"type":"resync"}}]"#));
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let (mut last, mut news) = (after, String::new());
        for n in &q.waiting {
            if !news.is_empty() {
                if news.len() + n.text.len() > most {
                    break;
                }
                news.push(',');
            }
            let waited = n.came.elapsed();
            if n.event && waited > LATE {
                let event = &n.text[EVENT.len() + r#"["","#.len()..n.text.len() - 1];
                let when = now.saturating_sub(waited).as_millis();
                let _ = write!(news, r#"["{LATER}",[[{when},{event}]]]"#);
            } else {
                news.push_str(&n.text);
            }
            last = n.at;
        }
        if news.is_empty() {
            return Next::Nothing;
        }
        Next::News(format!(
            r#"{{"page":{page},"after":{last},"news":[{news}]}}"#
        ))
    }

    /// A page nobody sees waits a second for more to come. Not when somebody waits for the page, nor when more is there
    /// than one answer holds.
    async fn rest(&self, page: u64, after: u64) {
        let mut up = self.up.subscribe();
        let all = self.heard(page, after).is_some_and(|q| {
            q.urgent <= after
                && q.bytes <= REST_KEPT
                && !q.behind
                && q.seen.is_none_or(|at| at.elapsed() > REST)
        });
        if all {
            let _ = tokio::time::timeout(REST, up.changed()).await;
        }
    }

    /// Somebody sees the page again. (That word can come before the page's last question, which didn't know it yet.)
    fn seen(&self) {
        self.queue.lock().seen = Some(Instant::now());
        self.wake();
    }

    /// What came after `after`, now or as soon as there is something. `None`: another page reads.
    async fn next(&self, page: u64, after: u64, unseen: bool) -> Option<String> {
        if unseen {
            self.rest(page, after).await;
        }
        let most = if unseen { REST_KEPT } else { BATCH };
        let mut changed = self.changed.subscribe();
        loop {
            match self.look(page, after, most) {
                Next::Over => return None,
                Next::News(news) => return Some(news),
                Next::Nothing => changed.changed().await.ok()?,
            }
        }
    }

    /// Until the page is through with what it was told before now. The answer to a request already counts it
    /// in: read first, words that are still under way would be written twice.
    pub(crate) async fn caught_up(&self) {
        let mut changed = self.changed.subscribe();
        let last = {
            let mut q = self.queue.lock();
            q.urgent = q.last;
            q.last
        };
        let first = || self.queue.lock().waiting.front().map(|n| n.at);
        if first().is_some() {
            self.wake();
        }
        let _ = tokio::time::timeout(PATIENCE, async {
            while first().is_some_and(|at| at <= last) && changed.changed().await.is_ok() {}
        })
        .await;
    }
}

/// Tell the page, by the name it listens to.
pub(crate) fn tell(app: &AppHandle, name: &str, payload: impl Serialize + Clone) {
    if TAKEN {
        app.state::<PageEvents>().push(name, &payload, false);
    } else {
        crate::unseen::catch_up(app);
        let _ = app.emit(name, payload);
    }
}

/// Tell the page what the server says.
pub(crate) fn tell_event(app: &AppHandle, event: Event) {
    if TAKEN {
        app.state::<PageEvents>()
            .push(EVENT, &event, only_a_picture(&event));
    } else if !crate::unseen::keep(app, &event) {
        tell(app, EVENT, event);
    }
}

/// All the page does with it is show it. With everything else somebody may wait for the page, or hear it.
fn only_a_picture(event: &Event) -> bool {
    matches!(
        event,
        Event::SessionUpdated { .. }
            | Event::EntryAdded { .. }
            | Event::EntryNoted { .. }
            | Event::EntriesChanged { .. }
            | Event::StreamStarted { .. }
            | Event::StreamDelta { .. }
            | Event::StreamEnded { .. }
            | Event::ToolStarted { .. }
            | Event::ToolOutput { .. }
            | Event::QueueChanged { .. }
            | Event::JobUpdated { .. }
            | Event::BrowserFrame { .. }
            | Event::MachinesChanged { activity: true }
    )
}

/// `page` 0: a page starts to read. Then what came after `after`: `{ page, after, news: [[name, payload]] }`,
/// waited for as long as it takes. `null`: nothing to read here, it is told with `emit` (and a file's own window
/// isn't told anything). `unseen`: nobody sees the page.
#[tauri::command]
pub(crate) async fn page_events(
    webview: tauri::Webview,
    events: State<'_, PageEvents>,
    page: u64,
    after: u64,
    unseen: bool,
) -> Result<tauri::ipc::Response, ()> {
    let answer = if !TAKEN || webview.label() != "main" {
        None
    } else if page == 0 {
        crate::self_update::opened(webview.app_handle());
        Some(events.open())
    } else {
        events.next(page, after, unseen).await
    };
    Ok(tauri::ipc::Response::new(
        answer.unwrap_or_else(|| "null".into()),
    ))
}

/// Somebody sees the page again.
#[tauri::command]
pub(crate) fn page_seen(events: State<'_, PageEvents>) {
    events.seen();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn list(v: &Value) -> &[Value] {
        v.as_array().unwrap()
    }

    /// An answer as the page reads it: where it goes on, and the payloads.
    fn read(answer: Option<String>) -> (u64, u64, Vec<Value>) {
        let v: Value = serde_json::from_str(&answer.expect("another page reads")).unwrap();
        let news = list(&v["news"]);
        (
            v["page"].as_u64().unwrap(),
            v["after"].as_u64().unwrap(),
            news.iter()
                .flat_map(|n| match n[0].as_str() {
                    Some(LATER) => list(&n[1]).iter().map(|late| late[1].clone()).collect(),
                    _ => vec![n[1].clone()],
                })
                .collect(),
        )
    }

    fn delta(n: usize) -> Value {
        json!({ "type": "stream_delta", "n": n })
    }

    #[tokio::test]
    async fn a_page_hears_everything_once_and_in_order() {
        let events = PageEvents::default();
        events.push(EVENT, &delta(0), false); // no page yet: nobody to tell
        let (page, mut after, news) = read(Some(events.open()));
        assert!(news.is_empty());
        let mut heard = Vec::new();
        for n in 1..=5_000 {
            events.push(EVENT, &delta(n), false);
            if n == 2_500 {
                events.push("tessera://status", &json!({ "state": "offline" }), false);
            }
        }
        while heard.len() < 5_001 {
            let lost = events.next(page, after, false).await.unwrap();
            assert!(lost.len() < 2 * BATCH);
            // Asked again from the same place (the answer never came): the same news.
            assert_eq!(events.next(page, after, false).await.as_ref(), Some(&lost));
            let (_, next, news) = read(Some(lost));
            after = next;
            heard.extend(news);
        }
        assert_eq!(heard[2_500], json!({ "state": "offline" }));
        heard.remove(2_500);
        assert_eq!(heard, (1..=5_000).map(delta).collect::<Vec<_>>());
        // Nothing is kept of what was heard.
        assert!(matches!(events.look(page, after, BATCH), Next::Nothing));
        assert_eq!(events.queue.lock().bytes, 0);
    }

    #[tokio::test]
    async fn a_waiting_page_is_answered_at_once() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, after, _) = read(Some(events.open()));
        let waiting = tokio::spawn({
            let events = events.clone();
            async move { events.next(page, after, false).await }
        });
        tokio::task::yield_now().await;
        events.push(EVENT, &delta(1), false);
        assert_eq!(read(waiting.await.unwrap()).2, [delta(1)]);
    }

    #[tokio::test]
    async fn a_page_loaded_anew_takes_over() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (old, after, _) = read(Some(events.open()));
        let waiting = tokio::spawn({
            let events = events.clone();
            async move { events.next(old, after, false).await }
        });
        tokio::task::yield_now().await;
        let (page, after, _) = read(Some(events.open()));
        assert_eq!(waiting.await.unwrap(), None);
        events.push(EVENT, &delta(1), false);
        // The page that is gone takes nothing away from the one that is there.
        assert_eq!(events.next(old, after, false).await, None);
        assert_eq!(read(events.next(page, after, false).await).2, [delta(1)]);
    }

    #[tokio::test]
    async fn a_page_that_sleeps_costs_a_bounded_amount_and_is_asked_to_resync() {
        let events = PageEvents::default();
        let (page, after, _) = read(Some(events.open()));
        let long = json!({ "type": "entry_added", "text": "x".repeat(100_000) });
        events.push("tessera://status", &json!({ "state": "offline" }), false);
        for _ in 0..1_000 {
            events.push(EVENT, &long, false);
            assert!(events.queue.lock().bytes < KEPT + 200_000);
        }
        events.push("tessera://status", &json!({ "state": "connected" }), false);
        // How the connection is it hears in any case, then that it missed something.
        let (_, after, news) = read(events.next(page, after, false).await);
        assert_eq!(
            news,
            [
                json!({ "state": "offline" }),
                json!({ "state": "connected" })
            ]
        );
        let (_, after, news) = read(events.next(page, after, false).await);
        assert_eq!(news, [json!({ "type": "resync" })]);
        // From then on it misses nothing more.
        events.push(EVENT, &delta(1), false);
        assert_eq!(read(events.next(page, after, false).await).2, [delta(1)]);
    }

    #[tokio::test]
    async fn an_answer_waits_for_the_news_before_it() {
        let events = std::sync::Arc::new(PageEvents::default());
        let began = Instant::now();
        events.caught_up().await; // no page
        let (page, after, _) = read(Some(events.open()));
        events.caught_up().await; // nothing under way
        events.push(EVENT, &delta(1), false);
        let (_, after, _) = read(events.next(page, after, false).await);
        let answer = tokio::spawn({
            let events = events.clone();
            async move { events.caught_up().await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!answer.is_finished());
        // The page asks for more: it is through with the first. What comes later holds nothing up.
        events.push(EVENT, &delta(2), false);
        assert_eq!(read(events.next(page, after, false).await).2, [delta(2)]);
        answer.await.unwrap();
        assert!(began.elapsed() < PATIENCE);
        // A page that is stuck isn't waited for.
        let stuck = Instant::now();
        events.caught_up().await;
        assert!(stuck.elapsed() >= PATIENCE);
    }

    /// Everything there is to hear for a page nobody sees, for that long: how many answers it took, how many news.
    async fn unseen(events: &PageEvents, page: u64, mut after: u64, secs: f32) -> (usize, usize) {
        let (mut answers, mut heard) = (0, 0);
        let _ = tokio::time::timeout(Duration::from_secs_f32(secs), async {
            loop {
                let (_, next, news) = read(events.next(page, after, true).await);
                (answers, heard, after) = (answers + 1, heard + news.len(), next);
            }
        })
        .await;
        (answers, heard)
    }

    #[tokio::test]
    async fn a_page_nobody_sees_hears_its_chats_once_a_second() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, after, _) = read(Some(events.open()));
        let chats = tokio::spawn({
            let events = events.clone();
            async move {
                for n in 0..400 {
                    events.push(EVENT, &delta(n), true);
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        });
        let (answers, heard) = unseen(&events, page, after, 3.5).await;
        chats.await.unwrap();
        assert_eq!(heard, 400);
        assert!(answers <= 5, "{answers} answers"); // One for each piece before: 400.
    }

    #[tokio::test]
    async fn a_page_nobody_sees_rests_although_more_came_while_it_worked() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, mut after, _) = read(Some(events.open()));
        let chats = tokio::spawn({
            let events = events.clone();
            async move {
                for n in 0..400 {
                    events.push(EVENT, &delta(n), true);
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        });
        let (mut answers, mut heard) = (0, 0);
        let _ = tokio::time::timeout(Duration::from_secs_f32(4.5), async {
            loop {
                let (_, next, news) = read(events.next(page, after, true).await);
                (answers, heard, after) = (answers + 1, heard + news.len(), next);
                // The page writes it into its chats.
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        chats.await.unwrap();
        assert_eq!(heard, 400);
        assert!(answers <= 6, "{answers} answers");
    }

    #[tokio::test]
    async fn a_page_nobody_sees_keeps_up_with_long_outputs() {
        // Every second brings six times what one answer holds for a page somebody sees.
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, mut after, _) = read(Some(events.open()));
        let began = Instant::now();
        let chats = tokio::spawn({
            let events = events.clone();
            async move {
                let piece = json!({ "type": "tool_output", "text": "x".repeat(2_000) });
                for _ in 0..400 {
                    events.push(EVENT, &piece, true);
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                began.elapsed()
            }
        });
        let (mut answers, mut heard) = (0, 0);
        while heard < 400 {
            let (_, next, news) = read(events.next(page, after, true).await);
            (after, answers, heard) = (next, answers + 1, heard + news.len());
        }
        let (took, wrote) = (began.elapsed(), chats.await.unwrap());
        assert!(took < wrote + REST * 2, "{took:?} for {wrote:?}");
        assert!(answers <= 6, "{answers} answers");
    }

    #[tokio::test]
    async fn a_request_that_came_while_the_page_worked_waits_for_no_rest() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, after, _) = read(Some(events.open()));
        events.push(EVENT, &delta(1), true);
        events.push("tessera://servers", &Value::Null, false); // so that the first question doesn't rest
        let (_, after, _) = read(events.next(page, after, true).await);
        // The page works on it. One more piece, and the answer to a request that has to wait for it.
        events.push(EVENT, &delta(2), true);
        let began = Instant::now();
        let answer = tokio::spawn({
            let events = events.clone();
            async move { events.caught_up().await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (_, after, news) = read(events.next(page, after, true).await);
        assert_eq!(news, [delta(2)]);
        // It asks on: it is through with it.
        let _ =
            tokio::time::timeout(Duration::from_millis(20), events.next(page, after, true)).await;
        answer.await.unwrap();
        assert!(began.elapsed() < PATIENCE, "{:?}", began.elapsed());
    }

    #[tokio::test]
    async fn what_a_page_hears_late_says_when_it_came() {
        let events = PageEvents::default();
        let (page, after, _) = read(Some(events.open()));
        events.push(EVENT, &delta(1), true);
        tokio::time::sleep(LATE * 4).await;
        events.push(EVENT, &delta(2), true);
        let answer = events.next(page, after, false).await.unwrap();
        let v: Value = serde_json::from_str(&answer).unwrap();
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let ago = now.as_millis() as u64 - v["news"][0][1][0][0].as_u64().unwrap();
        assert!((400..4_000).contains(&ago), "{ago}");
        assert_eq!(v["news"][0][0], LATER);
        assert_eq!(v["news"][0][1][0][1], delta(1));
        assert_eq!(v["news"][1], json!([EVENT, delta(2)]));
    }

    /// What waits on a phone (`unseen`) is given out before anything newer is told. A second way to tell the page of
    /// events would bring a message back as it was before a password was taken out of it.
    #[test]
    fn nobody_else_tells_the_page_of_events() {
        let mut left = vec![std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src")];
        let mut emits = 0;
        while let Some(at) = left.pop() {
            if at.is_dir() {
                left.extend(std::fs::read_dir(at).unwrap().map(|f| f.unwrap().path()));
            } else if at.extension().is_some_and(|e| e == "rs")
                && !at.ends_with("src/page_events.rs")
                && !at.ends_with("src/unseen.rs")
            {
                let text = std::fs::read_to_string(&at).unwrap();
                assert!(!text.contains("tessera://event"), "{at:?}");
                for call in text.split(".emit").skip(1) {
                    let to = call.split(',').next().unwrap();
                    assert!(!to.contains("page_events::"), "{at:?}: {to}");
                    emits += 1;
                }
            }
        }
        assert!(emits > 3, "{emits}");
    }

    #[tokio::test]
    async fn a_page_at_rest_goes_on_when_somebody_waits_for_it() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, mut after, _) = read(Some(events.open()));
        let quick = |began: Instant| began.elapsed() < REST / 2;
        for n in 0..5 {
            let (reader, from) = (events.clone(), after);
            let rests = tokio::spawn(async move { reader.next(page, from, true).await });
            tokio::time::sleep(Duration::from_millis(50)).await;
            events.push(EVENT, &delta(n), true);
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(!rests.is_finished());
            let began = Instant::now();
            let mut answer = None;
            match n {
                0 => events.push("tessera://status", &json!({ "state": "offline" }), false),
                1 => events.seen(), // Somebody looks.
                // The page asked for something: its answer waits for what came before it.
                2 => {
                    let events = events.clone();
                    answer = Some(tokio::spawn(async move { events.caught_up().await }));
                }
                3 => {
                    for _ in 0..3 {
                        events.push(EVENT, &json!({ "text": "x".repeat(REST_KEPT / 2) }), true);
                    }
                }
                _ => {
                    events.open();
                    assert_eq!(rests.await.unwrap(), None);
                    assert!(quick(began));
                    return;
                }
            }
            let (_, next, news) = read(rests.await.unwrap());
            assert!(quick(began), "{n}");
            assert_eq!(news[0], delta(n));
            after = next;
            while let Next::News(more) = events.look(page, after, BATCH) {
                after = read(Some(more)).1;
            }
            if let Some(answer) = answer {
                answer.await.unwrap();
                assert!(quick(began));
            }
            if n == 1 {
                // The question that was under way when somebody looked, too.
                let _ = tokio::time::timeout(REST / 4, events.next(page, after, true)).await;
                events.push(EVENT, &delta(n), true);
                let (_, next, news) = read(events.next(page, after, true).await);
                assert!(news == [delta(1)] && quick(began));
                after = next;
                tokio::time::sleep(REST).await;
            }
        }
    }

    #[test]
    fn what_somebody_waits_for_or_hears_doesnt_wait() {
        let event = |v| only_a_picture(&serde_json::from_value(v).unwrap());
        assert!(event(json!({ "type": "stream_ended", "session_id": "s" })));
        assert!(event(
            json!({ "type": "tool_output", "session_id": "s", "call_id": "c", "chunk": "x" })
        ));
        // An agent wants to see a board, a terminal's program waits until its lines were drawn.
        assert!(!event(
            json!({ "type": "board_snapshot_request", "request_id": "r", "board_id": "b" })
        ));
        // A voice's next words, and what was understood of the person's.
        assert!(!event(
            json!({ "type": "speech_piece", "operation": "o", "seq": 0, "sample_rate": 24_000, "format": "pcm16", "audio": "" })
        ));
        assert!(!event(
            json!({ "type": "listen_words", "operation": "o", "text": "yes", "stable": 0 })
        ));
        // A question, and the notice about one. (The one with a sound the shell gives by itself, before the page: notify.rs.)
        assert!(!event(
            json!({ "type": "approval_requested", "session_id": "s", "request": { "id": "a", "call_id": "c", "tool": "bash", "summary": "", "reason": "", "arguments": {} } })
        ));
        assert!(!event(
            json!({ "type": "notification", "notification": { "id": 1, "title": "", "body": "", "created_at": 1, "due_at": 1, "sent": true, "seen": false } })
        ));
        // An agent's command on another computer began or ended: only who has that on the screen fetches anything. Whether a
        // computer is there is another matter, questions hang on it.
        assert!(event(
            json!({ "type": "machines_changed", "activity": true })
        ));
        assert!(!event(json!({ "type": "machines_changed" })));
        assert!(!event(json!({ "type": "resync" })));
        assert!(!event(json!({ "type": "providers_changed" })));
    }
}
