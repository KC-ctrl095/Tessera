//! What the page is told while it is open: how the connection is and what the server says, in that order.
//!
//! Where WebKit draws the page (Linux, macOS, iOS) the page takes it in batches, as answers to a command of its
//! own ([`page_events`]). Tauri's `emit` is a new script for every event, and WebKitGTK keeps the text of nearly
//! every script it ever ran, which grows to gigabytes while chats are at work. An answer is plain
//! data, gone once it is read. Windows and Android go on with `emit`: Chromium forgets its scripts.

use std::collections::VecDeque;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;

/// WebKit draws the page, so it takes its news itself.
const TAKEN: bool = !cfg!(any(windows, target_os = "android"));
/// The server's events. A page can miss them and be told so; the rest it must hear.
pub(crate) const EVENT: &str = "tessera://event";
/// What is kept for a page that is stuck or asleep. Beyond it the page misses events, and is asked to fetch
/// what it shows again once it is back (as the server does with a slow device).
const KEPT: usize = 8 << 20;
/// One answer: small enough that the page draws and takes input between two of them.
const BATCH: usize = 64 << 10;
/// How long an answer waits for the news before it. A page this busy couldn't read it any sooner.
const PATIENCE: Duration = Duration::from_millis(500);

struct News {
    at: u64,
    event: bool,
    text: String,
}

#[derive(Default)]
struct Queue {
    /// Which page reads. One that was loaded anew takes over from the one before.
    page: u64,
    /// The number of the last news. The page says how far it got, so an answer that was lost is given again.
    last: u64,
    waiting: VecDeque<News>,
    bytes: usize,
    /// Events were missed: the page is owed a `resync`.
    behind: bool,
}

impl Queue {
    fn add(&mut self, event: bool, text: String) {
        self.last += 1;
        self.bytes += text.len();
        self.waiting.push_back(News {
            at: self.last,
            event,
            text,
        });
    }
}

pub(crate) struct PageEvents {
    queue: Mutex<Queue>,
    changed: watch::Sender<()>,
}

impl Default for PageEvents {
    fn default() -> Self {
        Self {
            queue: Mutex::default(),
            changed: watch::Sender::new(()),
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
        answer
    }

    fn push(&self, name: &str, payload: &impl Serialize) {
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
        drop(q);
        self.changed.send_replace(());
    }

    fn look(&self, page: u64, after: u64) -> Next {
        let mut q = self.queue.lock();
        if q.page != page {
            return Next::Over;
        }
        let before = q.waiting.len();
        while q.waiting.front().is_some_and(|n| n.at <= after) {
            q.bytes -= q.waiting.pop_front().map_or(0, |n| n.text.len());
        }
        if q.waiting.len() < before {
            self.changed.send_replace(());
        }
        if q.waiting.is_empty() && std::mem::take(&mut q.behind) {
            q.add(true, format!(r#"["{EVENT}",{{"type":"resync"}}]"#));
        }
        let (mut last, mut news) = (after, String::new());
        for n in &q.waiting {
            if !news.is_empty() {
                if news.len() + n.text.len() > BATCH {
                    break;
                }
                news.push(',');
            }
            news.push_str(&n.text);
            last = n.at;
        }
        if news.is_empty() {
            return Next::Nothing;
        }
        Next::News(format!(
            r#"{{"page":{page},"after":{last},"news":[{news}]}}"#
        ))
    }

    /// What came after `after`, now or as soon as there is something. `None`: another page reads.
    async fn next(&self, page: u64, after: u64) -> Option<String> {
        let mut changed = self.changed.subscribe();
        loop {
            match self.look(page, after) {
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
        let last = self.queue.lock().last;
        let first = || self.queue.lock().waiting.front().map(|n| n.at);
        let _ = tokio::time::timeout(PATIENCE, async {
            while first().is_some_and(|at| at <= last) && changed.changed().await.is_ok() {}
        })
        .await;
    }
}

/// Tell the page, by the name it listens to.
pub(crate) fn tell(app: &AppHandle, name: &str, payload: impl Serialize + Clone) {
    if TAKEN {
        app.state::<PageEvents>().push(name, &payload);
    } else {
        let _ = app.emit(name, payload);
    }
}

/// `page` 0: a page starts to read. Then what came after `after`: `{ page, after, news: [[name, payload]] }`,
/// waited for as long as it takes. `null`: nothing to read here, it is told with `emit` (and a file's own window
/// isn't told anything).
#[tauri::command]
pub(crate) async fn page_events(
    webview: tauri::Webview,
    events: State<'_, PageEvents>,
    page: u64,
    after: u64,
) -> Result<tauri::ipc::Response, ()> {
    let answer = if !TAKEN || webview.label() != "main" {
        None
    } else if page == 0 {
        crate::self_update::opened(webview.app_handle());
        Some(events.open())
    } else {
        events.next(page, after).await
    };
    Ok(tauri::ipc::Response::new(
        answer.unwrap_or_else(|| "null".into()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// An answer as the page reads it: where it goes on, and the payloads.
    fn read(answer: Option<String>) -> (u64, u64, Vec<Value>) {
        let v: Value = serde_json::from_str(&answer.expect("another page reads")).unwrap();
        let news = v["news"].as_array().unwrap();
        (
            v["page"].as_u64().unwrap(),
            v["after"].as_u64().unwrap(),
            news.iter().map(|n| n[1].clone()).collect(),
        )
    }

    fn delta(n: usize) -> Value {
        json!({ "type": "stream_delta", "n": n })
    }

    #[tokio::test]
    async fn a_page_hears_everything_once_and_in_order() {
        let events = PageEvents::default();
        events.push(EVENT, &delta(0)); // no page yet: nobody to tell
        let (page, mut after, news) = read(Some(events.open()));
        assert!(news.is_empty());
        let mut heard = Vec::new();
        for n in 1..=5_000 {
            events.push(EVENT, &delta(n));
            if n == 2_500 {
                events.push("tessera://status", &json!({ "state": "offline" }));
            }
        }
        while heard.len() < 5_001 {
            let lost = events.next(page, after).await.unwrap();
            assert!(lost.len() < 2 * BATCH);
            // Asked again from the same place (the answer never came): the same news.
            assert_eq!(events.next(page, after).await.as_ref(), Some(&lost));
            let (_, next, news) = read(Some(lost));
            after = next;
            heard.extend(news);
        }
        assert_eq!(heard[2_500], json!({ "state": "offline" }));
        heard.remove(2_500);
        assert_eq!(heard, (1..=5_000).map(delta).collect::<Vec<_>>());
        // Nothing is kept of what was heard.
        assert!(matches!(events.look(page, after), Next::Nothing));
        assert_eq!(events.queue.lock().bytes, 0);
    }

    #[tokio::test]
    async fn a_waiting_page_is_answered_at_once() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (page, after, _) = read(Some(events.open()));
        let waiting = tokio::spawn({
            let events = events.clone();
            async move { events.next(page, after).await }
        });
        tokio::task::yield_now().await;
        events.push(EVENT, &delta(1));
        assert_eq!(read(waiting.await.unwrap()).2, [delta(1)]);
    }

    #[tokio::test]
    async fn a_page_loaded_anew_takes_over() {
        let events = std::sync::Arc::new(PageEvents::default());
        let (old, after, _) = read(Some(events.open()));
        let waiting = tokio::spawn({
            let events = events.clone();
            async move { events.next(old, after).await }
        });
        tokio::task::yield_now().await;
        let (page, after, _) = read(Some(events.open()));
        assert_eq!(waiting.await.unwrap(), None);
        events.push(EVENT, &delta(1));
        // The page that is gone takes nothing away from the one that is there.
        assert_eq!(events.next(old, after).await, None);
        assert_eq!(read(events.next(page, after).await).2, [delta(1)]);
    }

    #[tokio::test]
    async fn a_page_that_sleeps_costs_a_bounded_amount_and_is_asked_to_resync() {
        let events = PageEvents::default();
        let (page, after, _) = read(Some(events.open()));
        let long = json!({ "type": "entry_added", "text": "x".repeat(100_000) });
        events.push("tessera://status", &json!({ "state": "offline" }));
        for _ in 0..1_000 {
            events.push(EVENT, &long);
            assert!(events.queue.lock().bytes < KEPT + 200_000);
        }
        events.push("tessera://status", &json!({ "state": "connected" }));
        // How the connection is it hears in any case, then that it missed something.
        let (_, after, news) = read(events.next(page, after).await);
        assert_eq!(
            news,
            [
                json!({ "state": "offline" }),
                json!({ "state": "connected" })
            ]
        );
        let (_, after, news) = read(events.next(page, after).await);
        assert_eq!(news, [json!({ "type": "resync" })]);
        // From then on it misses nothing more.
        events.push(EVENT, &delta(1));
        assert_eq!(read(events.next(page, after).await).2, [delta(1)]);
    }

    #[tokio::test]
    async fn an_answer_waits_for_the_news_before_it() {
        let events = std::sync::Arc::new(PageEvents::default());
        let began = std::time::Instant::now();
        events.caught_up().await; // no page
        let (page, after, _) = read(Some(events.open()));
        events.caught_up().await; // nothing under way
        events.push(EVENT, &delta(1));
        let (_, after, _) = read(events.next(page, after).await);
        let answer = tokio::spawn({
            let events = events.clone();
            async move { events.caught_up().await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!answer.is_finished());
        // The page asks for more: it is through with the first. What comes later holds nothing up.
        events.push(EVENT, &delta(2));
        assert_eq!(read(events.next(page, after).await).2, [delta(2)]);
        answer.await.unwrap();
        assert!(began.elapsed() < PATIENCE);
        // A page that is stuck isn't waited for.
        let stuck = std::time::Instant::now();
        events.caught_up().await;
        assert!(stuck.elapsed() >= PATIENCE);
    }
}
