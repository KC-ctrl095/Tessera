//! Explicit external-page measurements on disposable server and node profiles.
//! Page inputs and raw results stay outside the public repository.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Page {
    label: String,
    url: String,
    content: String,
}

fn cpu(group: u32, seen: &mut BTreeMap<String, f64>) -> f64 {
    for entry in std::fs::read_dir("/proc").unwrap().flatten() {
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some((_, rest)) = stat.rsplit_once(')') else {
            continue;
        };
        let fields: Vec<_> = rest.split_whitespace().collect();
        if fields.get(2).and_then(|s| s.parse::<u32>().ok()) == Some(group) {
            seen.insert(
                entry.file_name().to_string_lossy().into(),
                (fields[11].parse::<f64>().unwrap_or(0.0)
                    + fields[12].parse::<f64>().unwrap_or(0.0))
                    / 100.0,
            );
        }
    }
    seen.values().sum()
}

#[test]
#[ignore = "public pages require explicit BROWSER_PAGES input; no logins or checks are submitted"]
fn public_pages() {
    let pages: Vec<Page> = serde_json::from_str(&std::env::var("BROWSER_PAGES").unwrap()).unwrap();
    let on_machine = std::env::var("BENCH_HOST").is_ok_and(|s| s == "machine");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    let node_runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let node_dir = tmp.path().join("node");
    std::fs::write(tmp.path().join("config.toml"), "default_model = \"fixture/model\"\n[browser]\nspeed = 12\n[[provider]]\nid = \"fixture\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:9/v1\"\n[[provider.models]]\nid = \"model\"\n").unwrap();
    runtime.block_on(async {
        let engine = tessera_core::Engine::open(Paths::at(tmp.path()), Default::default()).await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = tessera_server::router(engine.clone(), None).unwrap();
        let server = tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
        let url = format!("http://{addr}");
        let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
        let (_, grant) = tessera_client::pair(std::slice::from_ref(&url), &BTreeMap::new(), &code, "Browser measurement").await.unwrap();
        let login = ServerConfig { endpoints: vec![url], headers: BTreeMap::new(), token: grant.token, server_key: grant.server_key };
        let client = Client::connect(login.clone());
        client.wait_connected(Duration::from_secs(10)).await.unwrap();
        let node = on_machine.then(|| start_node(&node_runtime, &node_dir, login));
        if node.is_some() {
            let end = Instant::now() + Duration::from_secs(15);
            loop {
                let machines: Vec<MachineInfo> = client.call_as(Request::ListMachines).await.unwrap();
                if machines.iter().any(|m| m.online && m.scope.webviews) { break; }
                assert!(Instant::now() < end, "the disposable node came online");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        let session: SessionInfo = client.call_as(Request::CreateSession { cwd: Some(tmp.path().display().to_string()), model: None, title: None, bot_id: None, private: false, lean: false }).await.unwrap();
        let board: Whiteboard = client.call_as(Request::CreateBoard { session_id: session.id.clone(), title: "Browser measurement".into(), placed: false, content: BoardContent::Url { url: site().await } }).await.unwrap();
        assert_eq!(board.host.is_some(), on_machine);
        let mut events = client.subscribe();
        client.call(Request::BrowserAttach { board_id: board.id.clone(), width: 1280, height: 800, dpr: 1.0, mobile: false, pipelined: false, metered: false, formats: vec![] }).await.unwrap();
        let tab = engine.browsers().agent_tab(&session.id, Some(&board.id), std::slice::from_ref(&board.id)).unwrap();
        let profile = tessera_core::node::browser::dir(&Paths::at(&node_dir)).join("profile");
        let mut pid = if on_machine { machine_browser_pid(&profile).unwrap() } else { engine.browser().pid().await.unwrap() };
        let args = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap();
        eprintln!("BROWSER_FLAGS {}", String::from_utf8_lossy(&args).replace('\0', " "));
        let mut seen = BTreeMap::new();
        for page in pages {
            while events.try_recv().is_ok() {}
            let start = Instant::now();
            let c0 = cpu(pid, &mut seen);
            let mut content_ms = None;
            let (mut frames, mut snapshots, mut errors) = (0u64, 0u64, 0u64);
            let (mut check, mut matched, mut last_challenge) = (false, false, false);
            let mut title = String::new();
            if let Err(error) = client.call(Request::BrowserNav { board_id: board.id.clone(), action: BrowserNavAction::Go { url: page.url } }).await {
                eprintln!("BROWSER_PAGE {}", serde_json::json!({"host":if on_machine {"machine"} else {"server"}, "label":page.label, "contentMs":null, "error":error.to_string()}));
                // A failure is a measured failure, never a content success.
                // Reattach only so the next independent page can still be measured.
                let _ = client.call(Request::BrowserAttach { board_id: board.id.clone(), width:1280, height:800, dpr:1.0, mobile:false, pipelined:false, metered: false, formats:vec![] }).await;
                continue;
            }
            let mut sample = tokio::time::interval(Duration::from_millis(300));
            let end = tokio::time::Instant::now() + Duration::from_secs(12);
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(end) => break,
                    event = events.recv() => match event {
                        Ok(ClientEvent::Event(Event::BrowserState { tab })) if tab.board_id == board.id => check = tab.check,
                        Ok(ClientEvent::Event(Event::BrowserFrame { board_id, frame, .. })) if board_id == board.id => {
                            frames += 1;
                            client.call(Request::BrowserAck { board_id, frame }).await.unwrap();
                        }
                        _ => {}
                    },
                    _ = sample.tick() => {
                        let current = if on_machine { machine_browser_pid(&profile) } else { engine.browser().pid().await };
                        if let Some(current) = current { pid = current; }
                        cpu(pid, &mut seen);
                        match tab.snapshot(None, 20_000).await {
                            Ok(snapshot) => {
                                snapshots += 1;
                                if std::env::var_os("BROWSER_MEASURE_DIAGNOSTICS").is_some() && snapshots == 30 {
                                    eprintln!("BROWSER_OUTLINE {}", serde_json::json!({"label":page.label,"text":&snapshot.text}));
                                }
                                title = snapshot.title;
                                let text = format!("{} {}", title, snapshot.text).to_lowercase();
                                let challenge = check || ["just a moment", "checking your browser", "verify you are human", "verifying you are human", "enable javascript and cookies", "access denied", "please enable js and disable any ad blocker", "unusual traffic"].iter().any(|s| text.contains(s));
                                last_challenge = challenge;
                                matched = snapshot.text.to_lowercase().contains(&page.content.to_lowercase());
                                if matched && !challenge && content_ms.is_none() { content_ms = Some(start.elapsed().as_millis()); }
                            }
                            Err(_) => errors += 1,
                        }
                    }
                }
            }
            let elapsed = start.elapsed().as_secs_f64();
            let seconds = cpu(pid, &mut seen) - c0;
            eprintln!("BROWSER_PAGE {}", serde_json::json!({ "host":if on_machine {"machine"} else {"server"}, "label":page.label, "contentMs":content_ms,"check":check || last_challenge,"matched":matched,"title":title,"fps":frames as f64 / elapsed,"cpuPercent":seconds / elapsed * 100.0,"cpuSeconds":seconds,"seconds":elapsed,"snapshots":snapshots,"snapshotErrors":errors }));
        }
        if let Some(node) = node { node.cancel(); tokio::time::sleep(Duration::from_secs(1)).await; }
        client.close();
        engine.shutdown().await;
        server.abort();
    });
}
