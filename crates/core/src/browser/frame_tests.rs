use super::*;

struct Fixture {
    _dir: tempfile::TempDir,
    _host: Arc<crate::browser::tests::FixtureHost>,
    _browsers: super::super::Browsers,
    tab: Arc<Tab>,
    viewer: super::super::Viewer,
    frames: mpsc::Receiver<Event>,
    link: Link,
    out: super::super::cdp::Outgoing,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (host, browsers) = crate::browser::tests::fixture_browsers(
            dir.path(),
            super::super::BrowserConfig::default(),
        );
        let tab = browsers
            .new_agent_tab("chat", "https://fixture.invalid/", None)
            .unwrap();
        let (viewer, frames) = browsers.viewer();
        let (cdp, out, _) = Cdp::channel();
        let link = Link {
            cdp,
            generation: 1,
            target: "page".into(),
            session: "page".into(),
        };
        tab.attach(
            viewer.id,
            Viewport::clamped(1024, 700, 1.0, false),
            Takes::default(),
        );
        tab.with_state(|st| {
            st.link = Some(link.clone());
            st.applied = Some((st.view, 1.0));
            st.streaming = Some((75, 1024, 700));
            st.runtime_on = true;
            // Already moving: rapid synthetic frames should not trigger the
            // unrelated adaptive restream while these tests count frame ACKs.
            st.motion.moving = true;
        });
        Self {
            _dir: dir,
            _host: host,
            _browsers: browsers,
            tab,
            viewer,
            frames,
            link,
            out,
        }
    }

    fn delivered(&mut self, width: u32, height: u32) -> u64 {
        self.tab.on_frame(&self.link, encoded(width, height));
        match self.frames.try_recv().unwrap() {
            Event::BrowserFrame {
                frame,
                width: w,
                height: h,
                ..
            } => {
                assert_eq!((w, h), (width, height));
                self.tab.ack(self.viewer.id, frame);
                frame
            }
            other => panic!("expected frame, got {other:?}"),
        }
    }

    fn rejected(&mut self, width: u32, height: u32) {
        self.tab.on_frame(&self.link, encoded(width, height));
        assert!(self.frames.try_recv().is_err());
    }

    fn ack_count(&mut self) -> usize {
        let mut count = 0;
        while let Ok(raw) = self.out.try_recv() {
            let command: Value = serde_json::from_slice(&raw).unwrap();
            if command["method"] == "Page.getLayoutMetrics" {
                self.reply(&command);
                continue;
            }
            assert_eq!(command["method"], "Page.screencastFrameAck");
            assert_eq!(command["params"]["sessionId"], 7);
            count += 1;
        }
        count
    }

    async fn command(&mut self, method: &str) -> Value {
        loop {
            let raw = self.out.recv().await.unwrap();
            let command: Value = serde_json::from_slice(&raw).unwrap();
            if command["method"] == "Page.getLayoutMetrics" && method != "Page.getLayoutMetrics" {
                self.reply(&command);
                continue;
            }
            assert_eq!(command["method"], method);
            return command;
        }
    }

    fn reply(&self, command: &Value) {
        self.link.cdp.feed(
            json!({"id":command["id"], "result":{}})
                .to_string()
                .as_bytes(),
        );
    }
}

/// A picture that looks like no other.
fn encoded(width: u32, height: u32) -> Value {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    json!({"sessionId":7,"data":format!("encoded-fixture-{n}"),
           "metadata":{"deviceWidth":width,"deviceHeight":height}})
}

#[tokio::test]
async fn a_page_that_paints_the_same_again_sends_nothing_and_comes_to_rest() {
    let mut f = Fixture::new();
    let at = |mut picture: Value, seconds: f64, y: f64| {
        picture["metadata"]["timestamp"] = json!(seconds);
        picture["metadata"]["scrollOffsetY"] = json!(y);
        picture
    };
    let next = |f: &mut Fixture| match f.frames.try_recv() {
        Ok(Event::BrowserFrame { frame, .. }) => {
            f.tab.ack(f.viewer.id, frame);
            true
        }
        _ => false,
    };
    let picture = encoded(1024, 700);
    f.tab.on_frame(&f.link, at(picture.clone(), 100.0, 0.0));
    assert!(next(&mut f));
    assert_eq!(f.ack_count(), 1);
    let size = f.command("Page.getLayoutMetrics").await;
    let rests = f.tab.st.lock().motion.settle_at;
    for n in 1..=60 {
        let again = at(picture.clone(), 100.0 + f64::from(n) / 60.0, 0.0);
        f.tab.on_frame(&f.link, again);
        assert!(!next(&mut f), "picture {n} was sent again");
    }
    assert_eq!(f.ack_count(), 60, "the browser paints on without waiting");
    assert!(rests.is_some() && f.tab.st.lock().motion.settle_at == rests);

    // What a picture says beside its pixels goes out although they are the
    // same: how long the page is now,
    let long =
        json!({"id": size["id"], "result": {"cssContentSize": {"width": 1024, "height": 4900}}});
    f.link.cdp.feed(long.to_string().as_bytes());
    tokio::task::yield_now().await;
    f.tab.on_frame(&f.link, at(picture.clone(), 102.0, 0.0));
    assert!(next(&mut f));
    f.tab.on_frame(&f.link, at(picture.clone(), 102.1, 0.0));
    assert!(!next(&mut f));
    // where it is scrolled to,
    f.tab.on_frame(&f.link, at(picture.clone(), 102.2, 8.0));
    assert!(next(&mut f));
    // and that the page had this viewer's input when it was drawn.
    f.tab.with_state(|st| {
        let stamp = InputStamp {
            seq: 5,
            unix_seconds: 102.3,
            document: (f.link.generation, st.network_navigation),
        };
        let v = st.viewers.get_mut(&f.viewer.id).unwrap();
        v.input_stamps.push_back(stamp);
    });
    f.tab.on_frame(&f.link, at(picture.clone(), 102.4, 8.0));
    assert!(next(&mut f));
    f.tab.on_frame(&f.link, at(picture.clone(), 102.5, 8.0));
    assert!(!next(&mut f));

    // A change is shown at once, and who comes later gets what there is.
    f.tab.on_frame(&f.link, at(encoded(1024, 700), 102.6, 8.0));
    assert!(next(&mut f));
    f.tab.attach(
        f.viewer.id,
        Viewport::clamped(1024, 700, 1.0, false),
        Takes::default(),
    );
    f.tab.greet(f.viewer.id);
    assert!(next(&mut f));
}

#[tokio::test]
async fn old_size_frames_after_the_metrics_ack_are_dropped_and_acknowledged() {
    let mut f = Fixture::new();
    let first = f.delivered(1024, 700);
    assert_eq!(f.ack_count(), 1);
    f.tab.with_state(|st| st.zoom = 2.0);
    let tab = f.tab.clone();
    let link = f.link.clone();
    let applying = tokio::spawn(async move {
        tab.apply_view(&link).await.unwrap();
        tab.start_stream(&link).await;
    });
    let metrics = f.command("Emulation.setDeviceMetricsOverride").await;
    assert_eq!(metrics["params"]["width"], 512);
    assert_eq!(metrics["params"]["height"], 350);
    // Until ACK, the existing verified geometry can continue delivering.
    assert!(f.delivered(1024, 700) > first);
    assert_eq!(f.ack_count(), 1);
    assert!(!f.tab.st.lock().stream_stale);
    f.reply(&metrics);
    let stop = f.command("Page.stopScreencast").await;
    f.reply(&stop);
    let start = f.command("Page.startScreencast").await;
    f.reply(&start);
    applying.await.unwrap();
    assert!(!f.tab.st.lock().stream_stale);
    assert!(!f.tab.st.lock().motion.taking);
    assert!(f.tab.st.lock().still.is_none());
    f.rejected(1024, 700);
    assert!(f.delivered(512, 350) > first);
    assert_eq!(f.ack_count(), 2, "both old and delivered frames are ACKed");
}

#[tokio::test]
async fn known_geometry_accepts_one_dip_per_side_after_zoom_rounding() {
    let mut f = Fixture::new();
    f.tab.with_state(|st| {
        st.view = Viewport::clamped(501, 701, 1.0, false);
        st.zoom = 1.1;
        st.applied = Some((st.view, st.zoom));
    });
    for size in [(454, 636), (456, 638), (455, 637)] {
        f.delivered(size.0, size.1);
    }
    for size in [(1024, 700), (453, 637), (457, 637), (455, 635), (455, 639)] {
        f.rejected(size.0, size.1);
    }
    assert_eq!(
        f.ack_count(),
        8,
        "all accepted and rejected frames are ACKed"
    );
}

#[tokio::test]
async fn unknown_applied_geometry_accepts_frames_instead_of_fencing_delivery() {
    let mut f = Fixture::new();
    f.tab.with_state(|st| {
        st.zoom = 2.0;
        st.applied = None;
    });
    let mut last = 0;
    for size in [(1024, 700), (512, 350), (501, 701)] {
        let frame = f.delivered(size.0, size.1);
        assert!(frame > last);
        last = frame;
    }
    assert_eq!(f.ack_count(), 3);
}

#[tokio::test]
async fn load_can_supply_bounds_before_the_only_frame_and_idle_still() {
    let mut f = Fixture::new();
    f.tab.prime_page_size(&f.link);
    let metrics = f.command("Page.getLayoutMetrics").await;
    f.link.cdp.feed(
        json!({"id": metrics["id"], "result": {"cssContentSize": {"width": 1024, "height": 4900}}})
            .to_string()
            .as_bytes(),
    );
    tokio::task::yield_now().await;
    let now = Instant::now();
    f.tab.on_frame(&f.link, encoded(1024, 700));
    let Event::BrowserFrame { frame, page_h, .. } = f.frames.try_recv().unwrap() else {
        panic!("missing first picture")
    };
    assert_eq!(page_h, Some(4900));
    f.tab.ack(f.viewer.id, frame);
    let mut st = f.tab.st.lock();
    assert!(st.motion.settle_at.unwrap() >= now + SETTLE_OPEN);
    st.viewers.get_mut(&f.viewer.id).unwrap().takes.webp = true;
    assert!(f.tab.rest(&mut st).is_some(), "quiet page still sharpens");
    f.tab.note_input(&mut st);
    assert!(!st.motion.taking);
    st.motion.moving = true;
    end_hold(&mut st, false);
    assert!(st.motion.settle_at.unwrap() >= now + STILL_INPUT_QUIET);
}

#[tokio::test]
async fn dense_pictures_step_down_on_busy_acks_even_at_thirty_fps() {
    let mut f = Fixture::new();
    f.delivered(1024, 700);
    let mut st = f.tab.st.lock();
    let now = Instant::now();
    st.view.dpr = 2.0;
    let v = st.viewers.get_mut(&f.viewer.id).unwrap();
    v.takes.webp = true;
    assert!(v.picture_budget().is_none());
    v.rates.extend([(now, 3_600_000.0); 4]);
    assert!((v.picture_budget().unwrap() - 60_000.0).abs() < 1.0);
    Arc::get_mut(st.latest.as_mut().unwrap()).unwrap().data = "A".repeat(160_000);
    st.motion.period = now - Duration::from_secs(1);
    st.motion.sent = 30;
    assert!(f.tab.pace(&mut st, now));
    assert_eq!(st.motion.level, 4);
    assert!(!st.viewers[&f.viewer.id].wants_video());
}

#[tokio::test]
async fn frames_do_not_wait_for_page_size_and_use_the_cached_answer() {
    let mut f = Fixture::new();
    f.delivered(1024, 700);
    assert_eq!(f.ack_count(), 1);
    let metrics = f.command("Page.getLayoutMetrics").await;
    f.link.cdp.feed(
        json!({"id": metrics["id"], "result": {"cssContentSize": {"width": 1024, "height": 4900}}})
            .to_string()
            .as_bytes(),
    );
    tokio::task::yield_now().await;
    f.tab.on_frame(&f.link, encoded(1024, 700));
    assert!(matches!(
        f.frames.try_recv().unwrap(),
        Event::BrowserFrame {
            page_w: Some(1024),
            page_h: Some(4900),
            ..
        }
    ));
}

#[tokio::test]
async fn scroll_echo_is_local_to_a_viewer_and_fenced_by_capture_and_document() {
    let mut f = Fixture::new();
    let (other, mut other_frames) = f._browsers.viewer();
    f.tab.attach(
        other.id,
        Viewport::clamped(1024, 700, 1.0, false),
        Takes::default(),
    );
    let event = BrowserInputEvent::Mouse {
        kind: BrowserMouseKind::Wheel,
        x: 10.0,
        y: 20.0,
        button: BrowserMouseButton::None,
        clicks: 0,
        dx: 0.0,
        dy: 44.0,
        modifiers: 0,
    };
    f.tab
        .input(event, Some(f.viewer.id), Some(31))
        .await
        .unwrap();
    let sent = f
        .tab
        .with_state(|st| st.viewers[&f.viewer.id].input_stamps[0].unix_seconds);
    for (i, (timestamp, expected)) in [
        (sent + 0.02, None),
        (sent + 0.08, Some(31)),
        (sent + 0.1, None),
    ]
    .into_iter()
    .enumerate()
    {
        if i == 2 {
            f.tab.with_state(|st| st.network_navigation += 1);
        }
        let mut params = encoded(1024, 700);
        params["metadata"]["timestamp"] = json!(timestamp);
        f.tab.on_frame(&f.link, params);
        let Event::BrowserFrame {
            frame, input_seq, ..
        } = f.frames.try_recv().unwrap()
        else {
            panic!("expected frame")
        };
        assert_eq!(input_seq, expected);
        assert!(matches!(
            other_frames.try_recv().unwrap(),
            Event::BrowserFrame {
                input_seq: None,
                ..
            }
        ));
        f.tab.ack(f.viewer.id, frame);
        f.tab.ack(other.id, frame);
    }
}

#[tokio::test]
async fn settled_scroll_is_owned_by_viewer_tab_and_navigation() {
    let mut f = Fixture::new();
    let (other, _frames) = f._browsers.viewer();
    f.tab
        .attach(other.id, Viewport::default(), Takes::default());
    let owner = f.viewer.id;
    let start = || BrowserInputEvent::Touch {
        kind: BrowserTouchKind::Start,
        points: vec![tessera_proto::BrowserTouchPoint {
            x: 10.0,
            y: 300.0,
            id: 1,
        }],
        modifiers: 0,
    };
    let settle = || BrowserInputEvent::TouchSettle { gesture: 42 };
    let step = || BrowserInputEvent::ScrollStep {
        gesture: 42,
        horizontal: false,
        position: 150.0,
    };
    f.tab.input(start(), Some(owner), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchStart"
    );
    for event in [start(), settle(), step()] {
        f.tab.input(event, Some(other.id), None).await.unwrap();
        assert!(
            f.out.try_recv().is_err(),
            "other viewer must not touch or cancel an active contact"
        );
    }
    let tab = f.tab.clone();
    let settling =
        tokio::spawn(async move { tab.input(settle(), Some(owner), None).await.unwrap() });
    let world = f.command("Page.createIsolatedWorld").await;
    assert!(
        f.out.try_recv().is_err(),
        "cancel must wait for the ownership recheck"
    );
    let reply_world = |f: &Fixture, cmd: &Value| {
        f.link.cdp.feed(
            json!({"id":cmd["id"],"result":{"executionContextId":7}})
                .to_string()
                .as_bytes(),
        )
    };
    reply_world(&f, &world);
    settling.await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchCancel"
    );
    assert_eq!(
        f.command("Runtime.evaluate").await["params"]["contextId"],
        7
    );

    // The other viewer cannot set or use the token, even with the same number.
    for event in [settle(), step()] {
        f.tab.input(event, Some(other.id), None).await.unwrap();
        assert!(f.out.try_recv().is_err());
    }
    let another_tab = Fixture::new();
    another_tab
        .tab
        .attach(owner, Viewport::default(), Takes::default());
    another_tab
        .tab
        .input(step(), Some(owner), None)
        .await
        .unwrap();
    assert!(another_tab.out.is_empty());

    let tab = f.tab.clone();
    let stepping =
        tokio::spawn(async move { tab.input(step(), Some(owner), Some(7)).await.unwrap() });
    let world = f.command("Page.createIsolatedWorld").await;
    reply_world(&f, &world);
    stepping.await.unwrap();
    assert!(
        f.command("Runtime.evaluate").await["params"]["expression"]
            .as_str()
            .unwrap()
            .contains("top: 150")
    );

    // A reply from Chrome on the old document cannot complete a late step.
    let tab = f.tab.clone();
    let stepping = tokio::spawn(async move { tab.input(step(), Some(owner), None).await.unwrap() });
    let world = f.command("Page.createIsolatedWorld").await;
    f.tab.with_state(|st| st.network_navigation += 1);
    reply_world(&f, &world);
    stepping.await.unwrap();
    assert!(f.out.try_recv().is_err());
    f.tab.input(settle(), Some(owner), None).await.unwrap();
    assert!(f.out.try_recv().is_err());

    // The next document remains usable. Detaching its owner releases Chrome.
    f.tab.input(start(), Some(other.id), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchStart"
    );
    f.tab.detach(other.id);
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchCancel"
    );
}

#[tokio::test]
async fn a_long_press_still_moves_and_ends_for_its_owner() {
    let mut f = Fixture::new();
    let owner = Some(f.viewer.id);
    for (kind, y, expected) in [
        (BrowserTouchKind::Start, Some(300.0), "touchStart"),
        (BrowserTouchKind::Move, Some(200.0), "touchMove"),
        (BrowserTouchKind::End, None, "touchEnd"),
    ] {
        let touch = BrowserInputEvent::Touch {
            kind,
            points: y
                .into_iter()
                .map(|y| tessera_proto::BrowserTouchPoint { x: 10.0, y, id: 1 })
                .collect(),
            modifiers: 0,
        };
        f.tab.input(touch, owner, None).await.unwrap();
        assert_eq!(
            f.command("Input.dispatchTouchEvent").await["params"]["type"],
            expected
        );
        if let Some(contact) = f.tab.st.lock().scroll_contact.as_mut() {
            // Simulate three seconds of silence before both moving and lifting.
            contact.last_native = Instant::now() - Duration::from_secs(3);
        }
    }
    assert!(f.out.try_recv().is_err(), "no extra cancel");
    assert!(f.tab.st.lock().scroll_contact.is_none());
}

#[tokio::test]
async fn an_idle_native_contact_yields_to_another_viewer() {
    let mut f = Fixture::new();
    let (other, _frames) = f._browsers.viewer();
    f.tab
        .attach(other.id, Viewport::default(), Takes::default());
    let owner = f.viewer.id;
    let touch = |kind, y| BrowserInputEvent::Touch {
        kind,
        points: vec![tessera_proto::BrowserTouchPoint { x: 10.0, y, id: 1 }],
        modifiers: 0,
    };
    let start = || touch(BrowserTouchKind::Start, 300.0);
    let movement = || touch(BrowserTouchKind::Move, 180.0);

    f.tab.input(start(), Some(owner), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchStart"
    );
    let earlier = Instant::now() - TOUCH_IDLE / 2;
    f.tab
        .with_state(|st| st.scroll_contact.as_mut().unwrap().last_native = earlier);
    f.tab.input(movement(), Some(owner), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchMove"
    );
    assert!(
        f.tab
            .with_state(|st| st.scroll_contact.unwrap().last_native > earlier)
    );
    f.tab.input(start(), Some(other.id), None).await.unwrap();
    assert!(
        f.out.try_recv().is_err(),
        "an active finger keeps its owner"
    );

    f.tab.with_state(|st| {
        st.scroll_contact.as_mut().unwrap().last_native = Instant::now() - TOUCH_IDLE
    });
    f.tab.input(start(), Some(other.id), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchCancel"
    );
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchStart"
    );
    f.tab.input(movement(), Some(owner), None).await.unwrap();
    assert!(
        f.out.try_recv().is_err(),
        "a late move cannot take ownership back"
    );
    f.tab.input(movement(), Some(other.id), None).await.unwrap();
    assert_eq!(
        f.command("Input.dispatchTouchEvent").await["params"]["type"],
        "touchMove"
    );
}

#[tokio::test]
async fn still_with_either_missing_position_read_has_pixels_but_no_offset() {
    for before_known in [true, false] {
        let mut f = Fixture::new();
        let mut frame = encoded(1024, 700);
        frame["metadata"]["scrollOffsetX"] = json!(0.0);
        frame["metadata"]["scrollOffsetY"] = json!(60.0);
        f.tab.on_frame(&f.link, frame);
        let Event::BrowserFrame {
            frame: still_for,
            scroll_y,
            ..
        } = f.frames.try_recv().unwrap()
        else {
            panic!("expected source frame")
        };
        assert_eq!(scroll_y, Some(60.0));
        f.tab.ack(f.viewer.id, still_for);
        assert_eq!(f.ack_count(), 1);
        f.tab.with_state(|st| {
            st.motion.still_for = still_for;
            st.motion.taking = true;
            st.viewers.get_mut(&f.viewer.id).unwrap().takes.webp = true;
        });
        let tab = f.tab.clone();
        let link = f.link.clone();
        let taking = tokio::spawn(async move { tab.take_still(link).await });
        let position = |f: &Fixture, cmd: &Value, known| {
            let id = &cmd["id"];
            let msg = if known {
                json!({"id":id,"result":{"cssVisualViewport":{"pageX":0,"pageY":90}}})
            } else {
                json!({"id":id,"error":{"code":-32000,"message":"missing layout metrics"}})
            };
            f.link.cdp.feed(msg.to_string().as_bytes());
        };
        let before = f.command("Page.getLayoutMetrics").await;
        position(&f, &before, before_known);
        let shot = f.command("Page.captureScreenshot").await;
        f.link.cdp.feed(
            json!({"id":shot["id"],"result":{"data":"fixture-full-resolution-pixels"}})
                .to_string()
                .as_bytes(),
        );
        let after = f.command("Page.getLayoutMetrics").await;
        position(&f, &after, !before_known);
        taking.await.unwrap();
        let Event::BrowserFrame {
            data,
            scroll_x,
            scroll_y,
            ..
        } = f.frames.try_recv().unwrap()
        else {
            panic!("expected the still")
        };
        assert_eq!(data, "fixture-full-resolution-pixels");
        assert_eq!((scroll_x, scroll_y), (None, None));
    }
}

/// Another site's page can have the number of the world a step is meant for:
/// they begin again with each page. What reaches it is of no use to it.
#[tokio::test]
async fn a_password_on_its_way_to_the_page_is_no_use_to_another() {
    let mut f = Fixture::new();
    let secret = "pw-é-😀-1";
    let answer = |f: &Fixture, cmd: &Value, result: Value| {
        f.link.cdp.feed(
            json!({"id":cmd["id"],"result":result})
                .to_string()
                .as_bytes(),
        )
    };
    let fill = |tab: Arc<Tab>| {
        tokio::spawn(async move {
            tab.fill_field(
                &json!({"ref": "e1"}),
                secret,
                true,
                "https://fixture.invalid/in",
            )
            .await
        })
    };
    let units: Vec<u16> = secret.encode_utf16().collect();
    let key: Vec<u16> = (0..units.len()).map(|i| 40_000 + i as u16).collect();
    let filling = fill(f.tab.clone());
    let mut sent = Vec::new();
    for result in [json!(key), json!(true)] {
        let world = f.command("Page.createIsolatedWorld").await;
        answer(&f, &world, json!({"executionContextId":3}));
        let command = f.command("Runtime.evaluate").await;
        let step = command["params"]["expression"].as_str().unwrap();
        assert!(!step.contains("pw-") && !step.contains("😀"));
        // Each asks for the site before anything of the page's.
        assert!(step.contains(r#"location.origin !== "https://fixture.invalid""#));
        sent.push(step.to_string());
        answer(&f, &command, json!({"result":{"value":result}}));
    }
    filling.await.unwrap().unwrap();
    let locked: Vec<u16> = units.iter().zip(&key).map(|(u, k)| u ^ k).collect();
    assert!(sent[1].contains(&json!(locked).to_string()));

    // No key, or one that is too short: nothing is sent at all.
    for result in [
        json!({"result":{"value":[1, 2]}}),
        json!({"result":{}, "exceptionDetails":{"text":"the page went to another site"}}),
    ] {
        let filling = fill(f.tab.clone());
        let world = f.command("Page.createIsolatedWorld").await;
        answer(&f, &world, json!({"executionContextId":3}));
        let step = f.command("Runtime.evaluate").await;
        answer(&f, &step, result);
        assert!(filling.await.unwrap().is_err());
        assert!(f.out.try_recv().is_err());
    }
}
