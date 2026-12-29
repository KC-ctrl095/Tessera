use super::*;
use crate::browser::tab::{Takes, Viewport};
use crate::browser::{BrowserConfig, tests::fixture_browsers};
use base64::Engine;
use std::time::Instant;
use tessera_proto::{BrowserInputEvent, BrowserMouseButton, BrowserMouseKind, Event};

#[test]
fn bitrate_starts_gently_and_backs_off_for_a_full_window() {
    assert_eq!(bitrate(0, 350_000, 0.0, false), 1_400_000);
    assert_eq!(bitrate(1_500_000, 440_000, 150_000.0, true), 750_000);
    assert_eq!(bitrate(300_000, 440_000, 5_000.0, true), 250_000);
    assert_eq!(bitrate(1_700_000, 440_000, 0.0, false), 1_700_000);
}

#[test]
fn pictures_start_first_and_both_switches_require_two_samples() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut path = PicturePath::default();
    assert!(path.jpeg);
    assert!(!path.can_probe(start, 120_000, 660_000));
    assert!(!path.ack(start, 210.0, 120_000, false, 0.0)); // one late picture
    assert!(!path.ack(at(45), 28.0, 120_000, false, 8.0)); // fast link
    assert!(!path.ack(at(200), 250.0, 8_000, false, 0.0)); // small picture
    assert!(!path.ack(at(310), 140.0, 120_000, false, 82.0));
    assert!(!path.ack(at(312), 150.0, 120_000, false, 80.0)); // bunched acks
    assert!(path.ack(at(370), 160.0, 120_000, false, 80.0));
    assert!(!path.jpeg);
    path.ack(at(550), 104.0, 8_000, false, 0.0);
    assert!(!path.can_probe(at(4370), 120_000, 660_000));
    path.ack(at(600), 58.0, 8_000, false, 0.0);
    assert!(!path.can_probe(at(4370), 40_000, 660_000));
    assert!(!path.can_probe(at(4370), 120_000, 2_100_000));
    assert!(!path.can_probe(at(4369), 120_000, 660_000));
    assert!(path.can_probe(at(4370), 120_000, 660_000));
    path.probing(at(4370));
    assert!(!path.ack(at(4484), 114.0, 120_000, true, 0.0)); // quick but not wide
    assert!(!path.can_probe(at(8369), 120_000, 660_000));
    path.probing(at(8370));
    assert!(!path.ack(at(8442), 72.0, 120_000, true, 0.0));
    assert!(!path.can_probe(at(8469), 120_000, 660_000));
    assert!(path.can_probe(at(8470), 120_000, 660_000));
    path.probing(at(8470));
    assert!(path.ack(at(8546), 76.0, 120_000, true, 0.0));
    assert!(path.jpeg);
    assert!(!path.ack(at(8900), 200.0, 120_000, false, 80.0));
    assert!(!path.ack(at(9100), 200.0, 120_000, false, 80.0));
    assert!(!path.ack(at(12546), 200.0, 120_000, false, 80.0));
    assert!(path.ack(at(12590), 200.0, 120_000, false, 80.0));
    assert!(!path.jpeg);
}

#[test]
fn moving_size_responds_to_work_without_changing_at_rest() {
    let start = Instant::now();
    let mut size = MovingSize::default();
    let full = 1.5;
    let pixels = 328_000.0;
    let initial = size.params(full, pixels);
    assert!(initial.0 > 1.0 && initial.0 < full);
    let mut downs = 0;
    for i in 0..36 {
        downs += usize::from(size.observe(
            start + Duration::from_millis(i * 60),
            Duration::from_millis(23),
            full,
            pixels,
        ));
    }
    assert_eq!(downs, 2);
    assert_eq!(size.params(full, pixels), (1.0, 60));
    assert_eq!(size.fps(), 15);
    assert!(!size.observe(
        start + Duration::from_secs(10),
        Duration::from_millis(8),
        full,
        pixels
    ));
    assert_eq!(size.params(full, pixels), (1.0, 60));
    for i in 1..80 {
        size.observe(
            start + Duration::from_secs(10) + Duration::from_millis(i * 21),
            Duration::from_millis(8),
            full,
            pixels,
        );
    }
    assert!(size.params(full, pixels).0 > 1.0);
    assert_eq!(size.fps(), 30);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires Chrome"]
async fn chrome_video_stream_and_picture_fallback() {
    const ARTICLE: &str = r#"(() => {
        document.head.innerHTML = `<meta name=viewport content="width=device-width,initial-scale=1">
            <style>body{background:#fff;color:#192136;font:16px/1.45 sans-serif;margin:16px}
            p{border-bottom:1px solid #d6dfe8;padding-bottom:8px} b{color:#134c97}</style>`;
        for (let i=0;i<600;i++) document.body.insertAdjacentHTML('beforeend',
            `<p><b>Section ${i}</b> The quick brown fox jumps over the lazy dog.
            Small text shows the details of a moving article.</p>`);
        globalThis.running = true;
        let y=0; const step=()=>{ if (running) { scrollTo(0,y+=11); requestAnimationFrame(step); } };
        requestAnimationFrame(step);
    })()"#;
    let tmp = tempfile::tempdir().unwrap();
    let (_host, browsers) = fixture_browsers(
        tmp.path(),
        BrowserConfig {
            enabled: true,
            speed: Some(30.0),
            path: std::env::var("CHROMIUM").ok(),
            ..Default::default()
        },
    );
    let cleanup = browsers.clone();
    let outcome = tokio::spawn(async move {
        let b = browsers.server();
        let tab = b.new_agent_tab("test", "about:blank").unwrap();
        let link = tab.ensure_live().await.unwrap();
        let eval = |expr: String| link.cdp.call(Some(&link.session), "Runtime.evaluate", json!({
            "expression": expr, "returnByValue": true, "awaitPromise": true
        }));
        let (video, mut vp8) = browsers.viewer();
        let (picture, mut jpeg) = browsers.viewer();
        let view = Viewport::clamped(412, 915, 2.6, true);
        let vt = Takes { webp: true, vp8: true, ..Takes::default() };
        tab.attach(video.id, view, vt);
        tab.attach(picture.id, view, Takes { pipelined: true, ..Takes::default() });
        tab.sync_view().await;
        // With no slow link evidence the first picture is JPEG, even for
        // a viewer that can decode video. Then exercise the learned path
        // without having to slow down every ack in this Chrome test.
        let Event::BrowserFrame { frame, mime, .. } = tokio::time::timeout(
            Duration::from_secs(3), vp8.recv()).await.unwrap().unwrap() else {
                panic!("expected a first picture");
            };
        assert_eq!(mime, "image/jpeg");
        tab.ack(video.id, frame);
        tab.test_learn_video(video.id);
        let r = eval(ARTICLE.into()).await.unwrap();
        assert!(r.get("exceptionDetails").is_none(), "{r}");
        let start = Instant::now();
        let mut first = None;
        let mut js = HashMap::new();
        let mut chunks = Vec::new();
        let mut keys = 0;
        let mut deltas = 0;
        let mut vb = 0;
        let mut jb = 0;
        let sample = async {
            loop {
                tokio::select! {
                    Some(Event::BrowserFrame {frame, mime, data, key, scroll_y, ..}) = vp8.recv() => {
                        tab.ack(video.id, frame);
                        if mime != MIME { continue; }
                        first.get_or_insert(start.elapsed());
                        assert!(!chunks.is_empty() || key, "first video chunk must be a key");
                        if key { keys += 1; } else { deltas += 1; }
                        vb += data.len() * 3 / 4;
                        chunks.push((frame, key, data, scroll_y));
                    }
                    Some(Event::BrowserFrame {frame, mime, data, ..}) = jpeg.recv() => {
                        tab.ack(picture.id, frame);
                        assert_eq!(mime, "image/jpeg");
                        jb += data.len() * 3 / 4;
                        js.insert(frame, data);
                    }
                    _ = tokio::time::sleep_until((start + Duration::from_secs(4)).into()) => break,
                }
            }
        };
        sample.await;
        eprintln!("phone viewport, mixed, {:.2}s: keys {keys}, deltas {deltas}, VP8 {vb} bytes, JPEG {} frames {jb} bytes, first video {first:?}", start.elapsed().as_secs_f64(), js.len());
        assert!(deltas >= 6 && vb / chunks.len() < jb / js.len(), "video must send smaller moving frames");
        let idx = (4..chunks.len()).find(|&i| js.contains_key(&chunks[i].0) && chunks[i].3.unwrap_or_default() > 200.0).unwrap();
        let pair = &js[&chunks[idx].0];
        let wire = json!(chunks.iter().take(idx + 1).map(|(_, key, data, _)| (*key, data)).collect::<Vec<_>>());
        assert_eq!(browsers.agent_tabs("test", &[]).len(), 1);
        let manager = b.video_for(link.generation).unwrap();
        let (target, decoder_session) = {
            let st = manager.state.lock();
            let h = st.helper.as_ref().unwrap();
            (h.target.clone(), h.session.clone())
        };
        assert_ne!(target, link.target);
        assert!(b.tab_by_target(&target).is_none());
        // Use a secure CDP evaluation context for the decoder in this test.
        let expression = format!(r#"(async () => {{
            const chunks = {wire};
            const png = frame => {{ const c = document.createElement('canvas');
                c.width = frame.displayWidth || frame.width; c.height = frame.displayHeight || frame.height;
                c.getContext('2d').drawImage(frame,0,0); return c.toDataURL().split(',')[1]; }};
            let video, n=0;
            const d=new VideoDecoder({{output:frame=>{{ if (++n===chunks.length) video=png(frame); frame.close(); }},error:err=>{{throw err;}}}});
            d.configure({{codec:'vp8',optimizeForLatency:true}});
            for(const [i,[key,data]] of chunks.entries()) d.decode(new EncodedVideoChunk({{type:key?'key':'delta',timestamp:i,data:Uint8Array.fromBase64(data)}}));
            await d.flush(); d.close();
            const still=await createImageBitmap(new Blob([Uint8Array.fromBase64('{pair}')],{{type:'image/jpeg'}}));
            const jpeg=png(still); still.close(); return {{n,video,jpeg}};
        }})()"#);
        let r = link.cdp.call(Some(&decoder_session), "Runtime.evaluate", json!({
            "expression": expression, "awaitPromise": true, "returnByValue": true
        })).await.unwrap();
        let value = &r["result"]["value"];
        assert_eq!(value["n"], idx + 1, "real WebCodecs decode: {:?}", r["exceptionDetails"]);
        if let Some(dir) = std::env::var_os("WV_VIDEO_PICTURES") {
            for mime in ["jpeg", "video"] {
                let data = value[mime].as_str().unwrap();
                let bytes = base64::engine::general_purpose::STANDARD.decode(data).unwrap();
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(std::path::Path::new(&dir).join(format!("phone-matched-{mime}.png")), bytes).unwrap();
            }
        }
        drop(picture);
        tab.attach(video.id, Viewport::clamped(480, 720, 2.0, true), vt);
        tab.sync_view().await;
        let receive = |frame: Event| match frame {
            Event::BrowserFrame { frame, mime, width, key, .. } => { tab.ack(video.id, frame); Some((mime, width, key)) }
            _ => None,
        };
        let resized = tokio::time::timeout(Duration::from_secs(6), async {
            loop {
                if let Some((mime, 480, key)) = receive(vp8.recv().await.unwrap()) { break (mime, key); }
            }
        }).await.unwrap();
        assert_eq!(resized, (MIME.into(), true));
        let y = eval("(globalThis.running = false, scrollY)".into()).await.unwrap()
            ["result"]["value"].as_f64().unwrap();
        let still = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Event::BrowserFrame { frame, mime, data, scroll_y, .. } = vp8.recv().await.unwrap() {
                    tab.ack(video.id, frame);
                    if mime == "image/webp" {
                        assert!(scroll_y.is_some_and(|sy| (sy - y).abs() <= 1.0));
                        break data;
                    }
                    assert_eq!(mime, MIME);
                }
            }
        }).await.expect("video viewer should get a sharp picture at rest");
        let r = eval(format!(r#"(async () => {{
            const pic = await createImageBitmap(new Blob([Uint8Array.fromBase64('{still}')], {{type:'image/webp'}}));
            const size = [pic.width, pic.height]; pic.close(); return size;
        }})()"#)).await.unwrap();
        assert_eq!(r["result"]["value"], json!([960, 1440]));
        let input = BrowserInputEvent::Mouse {
            kind: BrowserMouseKind::Wheel, x: 230.0, y: 300.0, button: BrowserMouseButton::None,
            clicks: 0, dx: 0.0, dy: 160.0, modifiers: 0,
        };
        let sent_at = Instant::now();
        tab.input(input, None, None).await.unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Event::BrowserFrame { frame, mime, key, scroll_y, .. } = vp8.recv().await.unwrap() {
                    tab.ack(video.id, frame);
                    assert_eq!(mime, MIME);
                    if scroll_y.is_some_and(|scroll| scroll > y + 1.0) {
                        assert!(!key, "motion resumes on the same decoder chain");
                        eprintln!("first delta after wheel input at rest: {:?}", sent_at.elapsed());
                        break;
                    }
                }
            }
        }).await.unwrap();
        manager.fail_encode.store(true, std::sync::atomic::Ordering::Relaxed);
        eval(ARTICLE.into()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(6), async {
            loop {
                if receive(vp8.recv().await.unwrap()).is_some_and(|(mime, _, _)| mime == "image/jpeg") { break; }
            }
        }).await.unwrap();
        assert!(manager.failed());
    }).await;
    cleanup.shutdown().await;
    outcome.unwrap();
}
