//! One private Chrome page encodes the pictures for all watched tabs on this run.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use super::{Cdp, CdpEvent};

pub(super) const MIME: &str = "video/vp8";
const URL: &str = "https://video.tessera.invalid/";
const BINDING: &str = "__tesseraVideoChunk";
const SETUP: Duration = Duration::from_secs(3);
const ENCODE: Duration = Duration::from_millis(750);

const SCRIPT: &str = r#"(() => {
  if (location.href !== 'https://video.tessera.invalid/' || !isSecureContext ||
      typeof VideoEncoder !== 'function' || typeof ImageDecoder !== 'function') return false;
  const streams = new Map();
  const send = globalThis.__tesseraVideoChunk;
  globalThis.closeStream = id => {
    const state = streams.get(id);
    streams.delete(id);
    if (state && state.enc.state !== 'closed') state.enc.close();
  };
  globalThis.encodePicture = async (stream, seq, data, key, bitrate, fps) => {
    const failed = () => send(JSON.stringify({stream, seq, failed: true}));
    const start = performance.now();
    let reader, image, frame;
    try {
      const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data), c => c.charCodeAt(0));
      reader = new ImageDecoder({data: bytes, type: 'image/jpeg'});
      ({image} = await reader.decode());
      const width = image.codedWidth, height = image.codedHeight;
      let s = streams.get(stream);
      if (!s) {
        s = {ts: 0};
        s.enc = new VideoEncoder({output: chunk => {
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          let data = '';
          if (bytes.toBase64) data = bytes.toBase64();
          else {
            let bin = '';
            for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
            data = btoa(bin);
          }
          send(JSON.stringify({stream, seq: s.seq, key: chunk.type === 'key', data,
            decode_ms: s.encoding - s.start, encode_ms: performance.now() - s.encoding}));
        }, error: () => send(JSON.stringify({stream, seq: s.seq, failed: true}))});
        streams.set(stream, s);
      }
      s.start = start;
      s.encoding = performance.now();
      s.seq = seq;
      const resized = s.width !== width || s.height !== height;
      if (resized || s.bitrate !== bitrate || s.fps !== fps) {
        s.enc.configure({codec: 'vp8', width, height, bitrate, framerate: fps,
          bitrateMode: 'constant', latencyMode: 'realtime', hardwareAcceleration: 'prefer-software'});
        Object.assign(s, {width, height, bitrate, fps});
      }
      // Idle time is not time spent sending video. Don't give the next
      // delta hundreds of milliseconds' worth of the bit budget.
      const duration = Math.round(1e6 / fps);
      s.ts += duration;
      frame = new VideoFrame(image, {timestamp: s.ts, duration});
      s.enc.encode(frame, {keyFrame: key || resized});
    } catch { failed(); }
    finally { frame?.close(); image?.close(); reader?.close(); }
  };
  return true;
})()"#;

#[derive(Deserialize)]
struct Reply {
    stream: u64,
    seq: u64,
    #[serde(default)]
    failed: bool,
    #[serde(default)]
    key: bool,
    #[serde(default)]
    data: String,
    #[serde(default)]
    decode_ms: f64,
    #[serde(default)]
    encode_ms: f64,
}

pub(super) struct Chunk {
    pub key: bool,
    pub data: String,
}

#[derive(Default)]
struct State {
    helper: Option<Arc<Helper>>,
    streams: u64,
    next: u64,
}

pub(super) struct Video {
    state: Mutex<State>,
    opening: tokio::sync::Mutex<()>,
    failed: watch::Sender<bool>,
    #[cfg(test)]
    pub(super) fail_encode: std::sync::atomic::AtomicBool,
}

impl Default for Video {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            opening: tokio::sync::Mutex::default(),
            failed: watch::channel(false).0,
            #[cfg(test)]
            fail_encode: false.into(),
        }
    }
}

impl Video {
    pub fn failed(&self) -> bool {
        *self.failed.borrow()
    }

    pub fn changes(&self) -> watch::Receiver<bool> {
        self.failed.subscribe()
    }

    fn fail(&self, reason: &str) {
        let mut st = self.state.lock();
        if !self.failed.send_replace(true) {
            tracing::warn!(%reason, "web view video stopped; sending pictures instead");
        }
        st.helper = None;
    }

    pub fn lease(self: &Arc<Self>) -> Stream {
        let mut st = self.state.lock();
        st.streams += 1;
        st.next += 1;
        Stream {
            video: self.clone(),
            id: st.next,
        }
    }

    async fn helper(self: &Arc<Self>, cdp: &Arc<Cdp>) -> Result<Arc<Helper>, String> {
        let _opening = self.opening.lock().await;
        if self.failed() {
            return Err("video is unavailable on this browser run".into());
        }
        if let Some(helper) = self.state.lock().helper.clone() {
            return Ok(helper);
        }
        let (helper, rx) = Helper::open(cdp).await?;
        let helper = Arc::new(helper);
        self.state.lock().helper = Some(helper.clone());
        tokio::spawn(Helper::events(
            Arc::downgrade(&helper),
            Arc::downgrade(self),
            rx,
        ));
        Ok(helper)
    }

    pub(super) fn target_gone(&self, target: &str) {
        let ours = self
            .state
            .lock()
            .helper
            .as_ref()
            .is_some_and(|h| h.target == target);
        if ours {
            self.fail("the encoder page closed");
        }
    }
}

pub(super) struct Stream {
    video: Arc<Video>,
    id: u64,
}

impl Stream {
    pub async fn encode(
        &self,
        cdp: &Arc<Cdp>,
        seq: u64,
        data: &str,
        key: bool,
        settings: Settings,
    ) -> Option<Chunk> {
        let result = async {
            #[cfg(test)]
            if self
                .video
                .fail_encode
                .load(std::sync::atomic::Ordering::Relaxed)
            {
                return Err("test stopped the encoder".into());
            }
            let helper = self.video.helper(cdp).await?;
            helper.encode(self.id, seq, data, key, settings).await
        }
        .await;
        match result {
            Ok(chunk) if !self.video.failed() => Some(chunk),
            Ok(_) => None,
            Err(reason) => {
                if !cdp.is_closed() {
                    self.video.fail(&reason);
                }
                None
            }
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let mut st = self.video.state.lock();
        st.streams -= 1;
        if st.streams == 0 {
            // A picture-only tab should not keep an encoder page alive.
            st.helper = None;
        } else if let Some(h) = &st.helper {
            h.cdp.send(
                Some(&h.session),
                "Runtime.evaluate",
                json!({"expression": format!("closeStream({})", self.id)}),
            );
        }
    }
}

struct Context {
    id: String,
    cdp: Arc<Cdp>,
}

impl Drop for Context {
    fn drop(&mut self) {
        self.cdp.send(
            None,
            "Target.disposeBrowserContext",
            json!({"browserContextId": self.id}),
        );
    }
}

struct Helper {
    _context: Context,
    cdp: Arc<Cdp>,
    target: String,
    session: String,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
}

impl Drop for Helper {
    fn drop(&mut self) {
        self.cdp.unsubscribe(&self.session);
    }
}

impl Helper {
    async fn open(cdp: &Arc<Cdp>) -> Result<(Self, mpsc::UnboundedReceiver<CdpEvent>), String> {
        // The context owns the hidden page from its first blank document. No
        // normal page shares its window tree, cookies, cache or service workers.
        let mut creating = cdp.enqueue_owned(
            None,
            "Target.createBrowserContext",
            json!({"disposeOnDetach": true}),
        );
        let context = match tokio::time::timeout(SETUP, creating.wait()).await {
            Ok(r) => Self::context(cdp.clone(), r.map_err(|(_, e)| e)?)?,
            Err(_) => {
                let cdp = cdp.clone();
                tokio::spawn(async move {
                    if let Ok(r) = creating.wait().await {
                        drop(Self::context(cdp, r));
                    }
                });
                return Err("the browser didn't open a private encoder context".into());
            }
        };
        tokio::time::timeout(SETUP, async move {
            let r = cdp.call(None, "Target.createTarget", json!({
                "url": "about:blank", "hidden": true, "background": true, "browserContextId": context.id
            })).await?;
            let target = r["targetId"].as_str().ok_or("the browser didn't name the encoder page")?.to_string();
            // Hidden targets aren't attached by the browser's normal page filter.
            let r = cdp.call(None, "Target.attachToTarget", json!({"targetId": target, "flatten": true})).await?;
            let session = r["sessionId"].as_str().filter(|s| !s.is_empty()).ok_or("the browser didn't attach the encoder page")?.to_string();
            let mut rx = cdp.subscribe(&session);
            let h = Self { _context: context, cdp: cdp.clone(), target, session, pending: Mutex::default() };
            let s = Some(h.session.as_str());
            cdp.call(s, "Runtime.runIfWaitingForDebugger", json!({})).await?;
            cdp.call(s, "Fetch.enable", json!({"patterns": [{"urlPattern": "*"}]})).await?;
            cdp.call(s, "Inspector.enable", json!({})).await?;
            cdp.call(s, "Runtime.enable", json!({})).await?;
            cdp.call(s, "Runtime.addBinding", json!({"name": BINDING})).await?;
            cdp.call(s, "Page.enable", json!({})).await?;
            let nav_session = h.session.clone();
            let nav = cdp.call(Some(&nav_session), "Page.navigate", json!({"url": URL}));
            tokio::pin!(nav);
            let mut served = false;
            // Wait for the intercepted document to commit before installing the encoder.
            let mut loaded = false;
            loop {
                let ev = tokio::select! {
                    r = &mut nav, if !loaded => {
                        if let Some(e) = r?["errorText"].as_str() { return Err(e.to_string()); }
                        loaded = true;
                        continue;
                    }
                    ev = rx.recv() => ev.ok_or("the encoder page closed during setup")?,
                };
                if ev.method == "Fetch.requestPaused" {
                    let p = &ev.params;
                    if !served && p["frameId"] == h.target && p["resourceType"] == "Document"
                        && p["request"]["url"] == URL && p["request"]["method"] == "GET"
                    {
                        served = true;
                        cdp.call(s, "Fetch.fulfillRequest", json!({
                            "requestId": p["requestId"], "responseCode": 200, "body": "PCFkb2N0eXBlIGh0bWw+",
                            "responseHeaders": [
                                {"name": "Content-Type", "value": "text/html; charset=utf-8"},
                                {"name": "Cache-Control", "value": "no-store"},
                                {"name": "Cross-Origin-Opener-Policy", "value": "same-origin"},
                                {"name": "Content-Security-Policy", "value": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts"}
                            ]
                        })).await?;
                    } else {
                        h.refuse(p);
                    }
                } else if served && ev.method == "Page.loadEventFired" {
                    break;
                }
            }
            let r = cdp.call(s, "Runtime.evaluate", json!({"expression": SCRIPT, "returnByValue": true})).await?;
            if r["result"]["value"] != true {
                return Err("the encoder page has no WebCodecs".into());
            }
            Ok((h, rx))
        }).await.map_err(|_| "the encoder page didn't start in time".to_string())?
    }

    fn context(cdp: Arc<Cdp>, r: Value) -> Result<Context, String> {
        let id = r["browserContextId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("the browser didn't name the encoder context")?;
        Ok(Context { id: id.into(), cdp })
    }

    fn refuse(&self, p: &Value) {
        self.cdp.send(
            Some(&self.session),
            "Fetch.failRequest",
            json!({"requestId": p["requestId"], "errorReason": "BlockedByClient"}),
        );
    }

    async fn events(
        ours: Weak<Self>,
        video: Weak<Video>,
        mut rx: mpsc::UnboundedReceiver<CdpEvent>,
    ) {
        while let Some(ev) = rx.recv().await {
            let Some(h) = ours.upgrade() else { return };
            match ev.method.as_str() {
                "Fetch.requestPaused" => h.refuse(&ev.params),
                "Runtime.bindingCalled" if ev.params["name"] == BINDING => {
                    if let Some(raw) = ev.params["payload"].as_str()
                        && let Ok(r) = serde_json::from_str::<Reply>(raw)
                        && let Some(tx) = h.pending.lock().remove(&r.stream)
                    {
                        let _ = tx.send(r);
                    }
                }
                "Inspector.targetCrashed" | "Inspector.detached" => {
                    if let Some(video) = video.upgrade() {
                        video.fail("the encoder page stopped");
                    }
                    return;
                }
                _ => {}
            }
        }
    }

    async fn encode(
        &self,
        stream: u64,
        seq: u64,
        data: &str,
        key: bool,
        settings: Settings,
    ) -> Result<Chunk, String> {
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(stream, tx);
        // JSON quotes the JPEG bytes. The helper never interprets page content as code.
        let args = json!([stream, seq, data, key, settings.bitrate, settings.fps]);
        let r = self
            .cdp
            .call_timeout(
                Some(&self.session),
                "Runtime.evaluate",
                json!({
                    "expression": format!("void encodePicture(...{args})")
                }),
                ENCODE,
            )
            .await?;
        if r.get("exceptionDetails").is_some() {
            return Err("the encoder page refused a picture".into());
        }
        let r = tokio::time::timeout(ENCODE, rx)
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or("the encoder didn't finish a picture in time")?;
        if r.failed || r.seq != seq || r.data.is_empty() {
            return Err("Chrome couldn't encode a picture".into());
        }
        tracing::trace!(target: "tessera_core::browser::tab", frame = seq,
            jpeg_decode_ms = r.decode_ms, vp8_encode_ms = r.encode_ms, "video helper timing");
        Ok(Chunk {
            key: r.key,
            data: r.data,
        })
    }
}

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Settings {
    pub bitrate: u32,
    pub fps: u32,
}

pub(super) fn bitrate(current: u32, pixels: u32, rate: f64, congested: bool) -> u32 {
    // A phone-sized stream tops out near 1.5 Mbit. Leave more bits for
    // a big picture, but don't treat a free credit as proof of link speed.
    let ceiling = (pixels * 4).clamp(1_200_000, 4_500_000) / 100_000 * 100_000;
    if current == 0 {
        return ceiling;
    }
    if congested {
        // The rate counts decoded payload bytes. Leave room for base64,
        // a key frame, and other messages sharing this connection.
        let link = if rate > 0.0 {
            (rate * 5.0) as u32
        } else {
            current
        };
        (current * 3 / 4).min(link).max(250_000).min(ceiling)
    } else {
        (current + 100_000).min(ceiling)
    }
}

// Compare an isolated JPEG to small video acknowledgements. The common
// trip (including scheduling and draw) isn't charged to each JPEG byte.
// This is a conservative test, not an estimate of the bare wire RTT.
const PROBE_GAP: Duration = Duration::from_secs(4);
const PROBE_CONFIRM: Duration = Duration::from_millis(100);
const SMALL_VIDEO: usize = 24_000;

pub(super) struct PicturePath {
    pub jpeg: bool,
    changed: Option<Instant>,
    probed: Option<Instant>,
    small: Option<(f64, usize)>,
    wins: u8,
    slow: Option<Instant>,
}

impl Default for PicturePath {
    fn default() -> Self {
        Self {
            jpeg: true,
            changed: None,
            probed: None,
            small: None,
            wins: 0,
            slow: None,
        }
    }
}

impl PicturePath {
    pub fn can_probe(&self, now: Instant, bytes: usize, pixels: u32) -> bool {
        !self.jpeg
            // On large tiles the cost of drawing a whole JPEG can outweigh
            // skipping the encoder even if the link carries it comfortably.
            && pixels <= 1_200_000
            && self.small.is_some_and(|(ms, size)| ms < 95.0 && bytes >= size + 42_000)
            && self.probed.is_none_or(|t| {
                now >= t + if self.wins == 1 { PROBE_CONFIRM } else { PROBE_GAP }
            })
    }

    pub fn probing(&mut self, now: Instant) {
        self.probed = Some(now);
    }

    pub fn ack(&mut self, now: Instant, ms: f64, bytes: usize, probe: bool, send_ms: f64) -> bool {
        if !self.jpeg && probe {
            if self.small.is_some_and(|(base, size)| {
                // Count base64 overhead in the allowance: about 42 Mbit/s
                // of incremental wire speed, plus a little decode jitter.
                ms <= base + 12.0 + bytes.saturating_sub(size) as f64 / 4_000.0
            }) {
                self.wins += 1;
                if self.wins >= 2 {
                    *self = Self {
                        changed: Some(now),
                        ..Self::default()
                    };
                    return true;
                }
                return false;
            }
            self.wins = 0;
        } else if self.jpeg {
            // Two substantial pictures must be late. Charge only measured
            // busy-link time when the round trip is otherwise reasonable.
            // A startup pause or one slow draw should not start an encoder.
            let slow = bytes >= 42_000 && (ms >= 175.0 || (ms >= 95.0 && send_ms >= 55.0));
            if slow && self.changed.is_none_or(|at| now >= at + PROBE_GAP) {
                let since = *self.slow.get_or_insert(now);
                if now - since >= Duration::from_millis(35) {
                    self.use_video(now);
                    return true;
                }
            } else {
                self.slow = None;
            }
        } else if bytes <= SMALL_VIDEO && self.small.is_none_or(|(best, _)| ms < best) {
            self.small = Some((ms, bytes));
        }
        false
    }

    pub fn lost(&mut self, now: Instant) {
        if self.jpeg {
            self.slow = None;
        } else {
            self.use_video(now);
        }
    }

    fn use_video(&mut self, now: Instant) {
        *self = Self {
            jpeg: false,
            probed: Some(now),
            ..Self::default()
        };
    }
}

/// Keep a stable capture across rest. Change a step only with measured
/// evidence from several encodes, and try higher resolution slowly.
#[derive(Default)]
pub(super) struct MovingSize {
    share: Option<f64>,
    changed: Option<Instant>,
    helper_ms: f64,
    cadence_ms: f64,
    previous: Option<Instant>,
    samples: u32,
    grow_after: Option<Instant>,
}

impl MovingSize {
    pub fn params(&self, full: f64, css_pixels: f64) -> (f64, u8) {
        let share = self
            .share
            .unwrap_or_else(|| (370_000.0 / css_pixels).sqrt() / full);
        let dpr = (share.min(1.0) * full).max(full.min(1.0));
        (dpr, if self.share == Some(0.0) { 60 } else { 68 })
    }

    pub fn fps(&self) -> u32 {
        match self.cadence_ms {
            ms if ms >= 58.0 => 15,
            ms if ms >= 44.0 => 20,
            ms if ms >= 35.0 => 25,
            _ => 30,
        }
    }

    pub fn observe(
        &mut self,
        now: Instant,
        encoding: Duration,
        full: f64,
        css_pixels: f64,
    ) -> bool {
        let ms = encoding.as_secs_f64() * 1000.0;
        let prev = self.previous.replace(now);
        if let Some(prev) = prev.filter(|t| now - *t < Duration::from_millis(200)) {
            self.helper_ms = 0.8 * self.helper_ms + 0.2 * ms;
            self.cadence_ms = 0.8 * self.cadence_ms + 200.0 * (now - prev).as_secs_f64();
            self.samples += 1;
        } else {
            self.helper_ms = ms;
            self.samples = 0;
            return false;
        }
        if self.samples < 8
            || self
                .changed
                .is_some_and(|t| now - t < Duration::from_millis(800))
        {
            return false;
        }
        let (dpr, quality) = self.params(full, css_pixels);
        let floor = full.min(1.0);
        if (self.helper_ms > 22.0 || self.cadence_ms > 41.0) && (dpr > floor + 0.04 || quality > 60)
        {
            self.share = Some(if dpr <= floor + 0.04 {
                0.0
            } else {
                (dpr * 0.82).max(floor) / full
            });
            self.grow_after = Some(now + Duration::from_secs(8));
        } else if self.helper_ms < 15.0
            && self.cadence_ms < 33.0
            && dpr < full - 0.04
            && self.grow_after.is_none_or(|t| now >= t)
            && self.samples >= 48
        {
            self.share = Some((dpr * 1.12 / full).min(1.0));
            self.grow_after = Some(now + Duration::from_secs(8));
        } else {
            return false;
        }
        self.changed = Some(now);
        self.samples = 0;
        true
    }
}
