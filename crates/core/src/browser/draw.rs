//! A picture of an agent's page (a whiteboard's HTML) drawn by this server's
//! browser, for when no device can take one. The page gets a context of its
//! own (no cookies, nothing shared with a web view) and no network: the
//! document and the bundled libraries are answered from memory, every other
//! request is refused, and what slips past that meets a dead proxy.

use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use tessera_proto::{SnapshotImage, board};

use super::cdp::{Cdp, CdpEvent};
use super::{Arc, Browser};

/// The message column of a phone, in CSS pixels, and the tallest picture.
const WIDTH: u32 = 380;
const MAX_HEIGHT: f64 = 1600.0;
const LIMIT: Duration = Duration::from_secs(12);
const LOAD: Duration = Duration::from_secs(6);
/// Fonts, scripts and a first frame after the page has loaded.
const SETTLE: Duration = Duration::from_millis(700);
const ORIGIN: &str = "http://board.invalid";
/// The app's black look (`Look::from_query`).
const LOOK: &str = "inline=1&bg=0b0b0b&surface=161616&border=2a2a2a&fg=ededed&muted=9a9a9a";

/// The page as drawn here, and what went wrong in it (untrusted text).
pub struct Drawing {
    pub image: SnapshotImage,
    pub errors: Vec<String>,
}

/// The page's context, closed with everything in it however the drawing ends.
struct Context {
    cdp: Arc<Cdp>,
    id: String,
    session: String,
}

impl Drop for Context {
    fn drop(&mut self) {
        self.cdp.unsubscribe(&self.session);
        self.cdp.send(
            None,
            "Target.disposeBrowserContext",
            json!({"browserContextId": self.id}),
        );
    }
}

impl Browser {
    pub(crate) async fn draw_page(&self, html: &str) -> Result<Drawing, String> {
        let _turn = self.0.drawing.lock().await;
        tokio::time::timeout(LIMIT, self.draw_page_inner(html))
            .await
            .map_err(|_| "the server's browser took too long".to_string())?
    }

    async fn draw_page_inner(&self, html: &str) -> Result<Drawing, String> {
        let live = self.live().await?;
        if !live.headless {
            return Err("the server's browser shows its windows on a screen".into());
        }
        // Held only until the page exists: the user's web views wait for it.
        let room = self.admit_page(None).await?;
        self.touch();
        let cdp = live.cdp.clone();
        let made = cdp
            .call(
                None,
                "Target.createBrowserContext",
                json!({"disposeOnDetach": true, "proxyServer": "http://127.0.0.1:1",
                       "proxyBypassList": "<-loopback>"}),
            )
            .await?;
        let mut page = Context {
            cdp: cdp.clone(),
            id: text(&made["browserContextId"])?,
            session: String::new(),
        };
        let target = cdp
            .call(
                None,
                "Target.createTarget",
                json!({"url": "about:blank", "browserContextId": page.id, "background": true,
                       "newWindow": true, "width": WIDTH, "height": 600}),
            )
            .await?;
        page.session = self.claim_attached(&text(&target["targetId"])?).await?;
        drop(room);
        let mut events = cdp.subscribe(&page.session);
        let s = Some(page.session.as_str());
        // Every request is held before the page may run anything.
        for (method, params) in [
            ("Runtime.runIfWaitingForDebugger", json!({})),
            ("Fetch.enable", json!({"patterns": [{"urlPattern": "*"}]})),
            ("Page.enable", json!({})),
            // The policy and the proxy don't cover WebRTC. Unlike the page's own
            // copy of this, it runs in every frame inside the page too.
            (
                "Page.addScriptToEvaluateOnNewDocument",
                json!({"source": board::NO_PEERS}),
            ),
            ("Runtime.enable", json!({})),
            ("Log.enable", json!({})),
            (
                "Emulation.setDeviceMetricsOverride",
                json!({"width": WIDTH, "height": 600, "deviceScaleFactor": 2, "mobile": false}),
            ),
        ] {
            cdp.call(s, method, params).await?;
        }
        let document = board::document_with(html, &board::Look::from_query(LOOK), Some(ORIGIN));
        // Its answer waits for the document, which the loop below serves.
        cdp.send(s, "Page.navigate", json!({"url": format!("{ORIGIN}/")}));
        let mut errors: Vec<String> = Vec::new();
        let mut exceptions = 0;
        let mut until = tokio::time::Instant::now() + LOAD;
        while let Ok(event) = tokio::time::timeout_at(until, events.recv()).await {
            let event = event.ok_or("the server's browser closed")?;
            match event.method.as_str() {
                "Fetch.requestPaused" => answer(&cdp, s, &event, &document),
                "Page.loadEventFired" => until = tokio::time::Instant::now() + SETTLE,
                _ => {
                    // Its own exceptions first: they say why a page is empty, and
                    // one refused load alone is told in several ways.
                    let thrown = event.method == "Runtime.exceptionThrown";
                    if let Some(e) = trouble(&event).filter(|e| !errors.contains(e)) {
                        let at = if thrown { exceptions } else { errors.len() };
                        exceptions += usize::from(thrown);
                        errors.insert(at.min(3), e);
                        errors.truncate(3);
                    }
                }
            }
        }
        let height = cdp
            .call(
                s,
                "Runtime.evaluate",
                json!({"returnByValue": true, "expression":
                    "Math.max(document.body.getBoundingClientRect().bottom + scrollY, document.body.scrollHeight)"}),
            )
            .await?["result"]["value"]
            .as_f64()
            .unwrap_or(600.0)
            .clamp(32.0, MAX_HEIGHT)
            .ceil();
        // Twice as sharp as laid out, while that stays a picture of a sane size.
        let zoom = (MAX_HEIGHT / height).min(2.0);
        let shot = cdp
            .call(
                s,
                "Page.captureScreenshot",
                json!({"format": "jpeg", "quality": 80, "captureBeyondViewport": true,
                       "clip": {"x": 0, "y": 0, "width": WIDTH, "height": height, "scale": zoom / 2.0}}),
            )
            .await?;
        Ok(Drawing {
            image: SnapshotImage {
                mime: "image/jpeg".into(),
                data: text(&shot["data"])?,
                width: (f64::from(WIDTH) * zoom).round() as u32,
                height: (height * zoom).round() as u32,
            },
            errors,
        })
    }
}

fn text(v: &Value) -> Result<String, String> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "the server's browser gave no picture".into())
}

/// The page and the bundled libraries from memory; nothing else exists.
fn answer(cdp: &Cdp, session: Option<&str>, event: &CdpEvent, document: &str) {
    let id = &event.params["requestId"];
    let url = event.params["request"]["url"].as_str().unwrap_or_default();
    let served = match url.strip_prefix(ORIGIN) {
        Some("/") => Some((
            document.as_bytes(),
            "text/html; charset=utf-8",
            // Its opaque origin, as in the apps' frames.
            board::csp(Some(ORIGIN)),
        )),
        Some(path) => path
            .strip_prefix("/board-lib/")
            .and_then(board::lib)
            .map(|(body, mime)| (body, mime, "default-src 'none'".into())),
        None => None,
    };
    let Some((body, mime, policy)) = served else {
        cdp.send(
            session,
            "Fetch.failRequest",
            json!({"requestId": id, "errorReason": "BlockedByClient"}),
        );
        return;
    };
    cdp.send(
        session,
        "Fetch.fulfillRequest",
        json!({
            "requestId": id,
            "responseCode": 200,
            "responseHeaders": [
                {"name": "Content-Type", "value": mime},
                {"name": "Content-Security-Policy", "value": policy},
                {"name": "Access-Control-Allow-Origin", "value": "*"},
                {"name": "Cache-Control", "value": "no-store"}
            ],
            "body": base64::engine::general_purpose::STANDARD.encode(body),
        }),
    );
}

/// A script error or a refused load, in a line.
fn trouble(event: &CdpEvent) -> Option<String> {
    let p = &event.params;
    let line = match event.method.as_str() {
        "Runtime.exceptionThrown" => {
            let d = &p["exceptionDetails"];
            d["exception"]["description"]
                .as_str()
                .or(d["text"].as_str())?
        }
        "Log.entryAdded" if p["entry"]["level"] == "error" => p["entry"]["text"].as_str()?,
        _ => return None,
    };
    let line = crate::util::one_line(&crate::scan::strip_hidden(line).0, 200);
    (!line.is_empty()).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(url: &str) -> Value {
        let (cdp, mut out, _events) = Cdp::channel();
        let event = CdpEvent {
            method: "Fetch.requestPaused".into(),
            params: json!({"requestId": "r1", "request": {"url": url}}),
        };
        answer(&cdp, Some("s"), &event, "<p>page</p>");
        let sent = out.try_recv().unwrap();
        serde_json::from_slice(sent.strip_suffix(b"\0").unwrap_or(&sent)).unwrap()
    }

    #[test]
    fn only_the_page_and_the_bundled_libraries_are_answered() {
        let page = asked("http://board.invalid/");
        assert_eq!(page["method"], "Fetch.fulfillRequest");
        let headers = page["params"]["responseHeaders"].to_string();
        assert!(headers.contains("sandbox allow-scripts"), "{headers}");
        assert_eq!(
            asked("http://board.invalid/board-lib/chart.js")["method"],
            "Fetch.fulfillRequest"
        );
        for url in [
            "http://board.invalid/board-lib/../secret",
            "http://board.invalid/other",
            "http://board.invalid.example.com/",
            "http://127.0.0.1:7878/api/health",
            "https://example.com/a.png",
            "file:///etc/passwd",
        ] {
            assert_eq!(asked(url)["method"], "Fetch.failRequest", "{url}");
        }
    }

    #[test]
    fn errors_are_one_short_line() {
        let e = |method: &str, params: Value| {
            trouble(&CdpEvent {
                method: method.into(),
                params,
            })
        };
        assert_eq!(
            e(
                "Runtime.exceptionThrown",
                json!({"exceptionDetails": {"text": "Uncaught",
                "exception": {"description": "ReferenceError: x is not defined\n    at http://board.invalid/:1:2"}}})
            ),
            Some("ReferenceError: x is not defined".into())
        );
        assert_eq!(
            e(
                "Log.entryAdded",
                json!({"entry": {"level": "warning", "text": "slow"}})
            ),
            None
        );
    }
}
