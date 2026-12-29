// What a person wrote is never lost, with the real server and a browser that is killed (opt-in: needs a built server
// and dist). A line in a note and a note begun without a network survive both; a private chat's tile stays a private
// one through a restart of the server; and a device that was signed out keeps nothing of it.
//   TESSERA_BIN=target/debug/tessera CHROMIUM=/path/to/chrome PORT=19620 E2E_OUT=/new/dir node tests/e2e/real/keep.mjs
// (It takes ten ports from PORT on.)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { TESSERA_BIN, E2E_OUT: OUT } = process.env;
const port = Number(process.env.PORT || 19620), base = `http://127.0.0.1:${port}`;
if (!TESSERA_BIN || !OUT || port === 7878) throw new Error("Set TESSERA_BIN and E2E_OUT, and ports of its own");
const dist = process.env.DIST || fileURLToPath(new URL("../../../dist", import.meta.url));
const home = fs.mkdtempSync(path.join(OUT, "home-"));
process.env.MOCK = base;
process.env.REAL_TOKEN = path.join(home, "cli-token");

/** The model says one thing. */
const model = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of [{ content: "Heard." }, {}]) res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: delta.content ? null : "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(port + 1, "127.0.0.1", r));

/** What lies between the browser and the server; `away`: nothing. */
const relay = { away: false, open: new Set(), cut() { for (const s of this.open) s.destroy(); } };
net.createServer((near) => {
  near.on("error", () => {});
  if (relay.away) return near.destroy();
  const far = net.connect(port, "127.0.0.1");
  for (const [s, other] of [[near, far], [far, near]]) {
    relay.open.add(s);
    s.on("error", () => {});
    s.on("close", () => { relay.open.delete(s); other.destroy(); });
    s.pipe(other);
  }
}).listen(port + 2, "127.0.0.1");

fs.writeFileSync(path.join(home, "config.toml"), `default_model = "fixture/m"\n[server]\nweb_access = true\n[agent]\nreview_interval = 0\npermission = "auto"\n[tuning."*"]\nsmall = "off"\ncheck = false\n[[provider]]\nid = "fixture"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:${port + 1}/v1"\ndiscover = false\n[[provider.models]]\nid = "m"\ncontext_window = 131072\n`);
const log = fs.openSync(path.join(OUT, "server.log"), "w");
const dirs = Object.fromEntries(["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((k) => [k, path.join(home, k.toLowerCase())]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const env = { PATH: process.env.PATH, ...dirs, TESSERA_HOME: home };
let server;
const serve = async () => {
  server = spawn(TESSERA_BIN, ["serve", "--no-scheduler", "--bind", `127.0.0.1:${port}`, "--web", dist], { env, stdio: ["ignore", log, log] });
  for (let i = 0; i < 150 && !(await fetch(`${base}/web/api/health`).then((r) => r.ok, () => false)); i++) await sleep(100);
};


/** One browser, its profile on the disk (E2E_OUT/chrome). Killed, it had no time to put anything away. */
let n = 0;
const pidFile = process.env.E2E_BROWSER_PID_FILE = path.join(home, "browser.pid");
const killBrowser = async () => {
  const { pid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 50 && fs.existsSync(`/proc/${pid}/exe`); i++) await sleep(100);
};
process.on("exit", () => { server?.kill(); try { process.kill(JSON.parse(fs.readFileSync(pidFile, "utf8")).pid, "SIGKILL"); } catch { /* gone */ } });
const openBrowser = async () => {
  process.env.CDP_PORT = String(port + 4 + n);
  const lib = await import(`../cdp.mjs?${n++}`);
  // Its pages live in the profile, not in a context that goes with them.
  const c = await lib.browser(), send = c.send.bind(c);
  c.send = (method, ...rest) => (method === "Target.createBrowserContext" ? Promise.resolve({}) : send(method, ...rest));
  const p = await lib.device();
  await p.viewport(412, 915, true, 2);
  return { lib, p };
};

await serve();
spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
const db = new DatabaseSync(path.join(home, "tessera.db"));
db.exec("PRAGMA busy_timeout = 10000"); // (The server writes too.)
db.exec("PRAGMA busy_timeout = 10000");
db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run("setup_completed", "1");
db.close();

let { lib, p } = await openBrowser();
const { SHOTS, check, finish, run, wsClient } = lib;
const pane = ".pane.focused", app = `http://127.0.0.1:${port + 2}/web/`;
run(async () => {
  const ask = async (method, params) => { const c = await wsClient("Fixture"); const r = await c.rpc(method, params ?? {}); c.close(); if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`); return r.result; };
  const away = async () => { relay.away = true; relay.cut(); await p.waitFor(`document.querySelector('.offline')`, 40000); };
  const line = async (words) => {
    await p.eval(`document.querySelector('${pane} .note-ed .cm-content').focus()`);
    await p.key("End", "End", 2, 35);
    await p.key("Enter", "Enter", 0, 13);
    await p.type(words);
  };
  const status = () => p.eval(`document.querySelector('${pane} .note-status')?.textContent ?? ''`);
  // (The menu of all that can be new: the button held.)
  const newOne = async (what) => {
    const { cx: x, cy: y } = await p.box(`${pane} .head-new`);
    await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await sleep(900);
    await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await lib.menuPick(p, what);
    await lib.sleep(900);
  };
  // Chromium writes a page's small notes (which tiles are open) down once a minute at most: killed before, they are older.
  const settled = () => sleep(65000);
  const again = async () => { await killBrowser(); ({ lib, p } = await openBrowser()); await p.goto(app, 800); };
  const noteCalled = async (title, holds) => { for (let i = 0; i < 200; i++) { const all = (await ask("list_notes")).filter((x) => x.title === title); if (all.length) { const x = await ask("get_note", { id: all[0].id }); if (!holds || x.content.includes(holds)) return { ...x, many: all.length }; } await sleep(100); } return null; };

  const { code } = await ask("create_pairing");
  await p.goto(app, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(code);
  await p.waitFor(`document.querySelector('${pane} .composer textarea')`, 30000);
  await sleep(1500);

  // ── a note, and the browser killed ────────────────────────────────────────────────────────────────
  await newOne("Note");
  await p.waitFor(`document.querySelector('${pane} .note-title')`, 15000);
  await p.click(`${pane} .note-title`);
  await p.type("Garden diary");
  await p.key("Enter", "Enter", 0, 13);
  await p.type("March");
  check((await noteCalled("Garden diary", "March"))?.many === 1, "a note is written and saved");
  await sleep(6000);
  await away();
  await line("Frost last night");
  await sleep(700);
  check(await status() === "Only on this device", "without a network it says where the words are", await status());
  await killBrowser();
  relay.away = false;
  ({ lib, p } = await openBrowser());
  await p.goto(app, 800);
  const diary = await noteCalled("Garden diary", "Frost last night");
  check(diary?.content === "March\nFrost last night" && diary.many === 1, "the browser was killed: the line is with the server all the same, once", diary);
  await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')?.innerText.includes('Frost last night')`, 15000).catch(() => {});
  check(await p.eval(`document.querySelector('${pane} .note-ed .cm-content')?.innerText.includes('Frost last night')`), "and in the note on the screen");
  await p.shot(`${SHOTS}/keep-note.png`);

  // ── a note begun without a network, killed right after ────────────────────────────────────────────
  await sleep(1500);
  await away();
  await newOne("Note");
  await p.waitFor(`document.querySelector('${pane} .note-title')`, 15000);
  await p.click(`${pane} .note-title`);
  await p.type("Shed");
  await p.key("Enter", "Enter", 0, 13);
  await p.type("New roof");
  await sleep(700);
  check(await status() === "Only on this device", "a new note without a network is one that is only here", await status());
  await killBrowser();
  relay.away = false;
  ({ lib, p } = await openBrowser());
  await p.goto(app, 800);
  const shed = await noteCalled("Shed", "New roof");
  check(shed?.many === 1 && shed.content === "New roof", "killed too: the server makes it, once, with its words", shed);

  // ── a crash within the second: the browser hadn't written its own small notes to the disk yet ────
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await sleep(6000);
  await away();
  // (Which note is on the screen was a small note of the browser's too.)
  const open = await p.eval(`document.querySelector('${pane} .note-title').value ?? document.querySelector('${pane} .note-title').textContent`);
  const { content: was } = await noteCalled(open);
  await line("and a gutter");
  await p.eval(`document.querySelector('${pane} .head-close').click()`);
  await p.eval(`localStorage.removeItem("tessera.unsentNotes")`);
  await sleep(500);
  await killBrowser();
  relay.away = false;
  ({ lib, p } = await openBrowser());
  await p.goto(app, 800);
  const { content: is } = (await noteCalled(open, "and a gutter")) ?? {};
  check(is === `${was}\nand a gutter`, "a line in a note whose tile was closed goes out by itself after a crash, whatever else was lost", { open, was, is });

  // ── a private chat, and the server started again ──────────────────────────────────────────────────
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await sleep(1500);
  await newOne("Private chat");
  await p.waitFor(`document.querySelector('${pane} .private-hero')`, 15000);
  const chats = async () => (await ask("list_sessions", { archived: false })).filter((s) => !s.private).length;
  const before = await chats();
  const say = async (t) => { await p.click(`${pane} .composer textarea`); await p.type(t); await sleep(100); await p.click(`${pane} .composer [aria-label="Send"]`); };
  const isPrivate = () => p.eval(`!!document.querySelector('${pane} .chat.is-private')`);
  await say("Nobody else reads this");
  await p.waitFor(`document.querySelector('${pane} .transcript')?.innerText.includes('Heard.')`, 20000);
  await settled();
  await again();
  await p.waitFor(`document.querySelector('${pane} .transcript')?.innerText.includes('Nobody else reads this')`, 20000).catch(() => {});
  check(await isPrivate() && await p.eval(`document.querySelector('${pane} .transcript')?.innerText.includes('Nobody else reads this')`), "the browser was killed: the private chat is there as long as the server has it", (await p.eval(`document.querySelector('${pane}')?.innerText ?? ''`)).slice(0, 300));
  server.kill("SIGTERM");
  await new Promise((r) => server.once("exit", r));
  await serve();
  await p.waitFor(`document.querySelector('${pane}')?.innerText.includes('Ended when the server restarted')`, 40000).catch(() => {});
  let now = await p.eval(`document.querySelector('${pane}')?.innerText ?? ''`);
  check(await isPrivate() && now.includes("Ended when the server restarted"), "after a restart of the server its tile is a private one, empty, and says why", now.slice(0, 300));
  await p.shot(`${SHOTS}/keep-private.png`);
  await settled();
  await again();
  await p.waitFor(`document.querySelector('${pane} .composer textarea')`, 20000);
  await sleep(1500);
  now = await p.eval(`document.querySelector('${pane}')?.innerText ?? ''`);
  check(await isPrivate(), "so it is when the browser is opened again", now.slice(0, 300));
  await say("Still between us");
  await sleep(2500);
  check(await chats() === before && !JSON.stringify(await ask("search", { query: "Still between us", limit: null })).includes("Still between"), "what is written on there is in no ordinary chat");

  // ── signed out on another device, with words that never arrived ───────────────────────────────────
  await newOne("Note");
  await p.waitFor(`document.querySelector('${pane} .note-title')`, 15000);
  await p.click(`${pane} .note-title`);
  await p.type("Fence");
  await noteCalled("Fence");
  await away();
  await line("Posts and wire");
  await sleep(700);
  const me = (await ask("list_devices")).find((d) => d.browser);
  await ask("revoke_device", { id: me.id });
  await sleep(3000);
  check(!(await p.eval(`!!document.querySelector('.signed-out')`)), "without a network nobody is signed out");
  relay.away = false;
  const from = Date.now();
  await p.waitFor(`document.querySelector('.signed-out .only-here')`, 20000).catch(() => {});
  const out = await p.eval("document.body.innerText");
  check(/This device was signed out/.test(out) && /Posts and wire/.test(out) && !/Garden diary|Shed/.test(out), `signed out: it says so (${Date.now() - from} ms) and shows the words that never arrived, nothing else`, out);
  await p.shot(`${SHOTS}/keep-signed-out.png`);
  await p.clickText(".signed-out .btn", "Pair again");
  await sleep(1500);
  const left = await p.eval(`(async () => { const all = [JSON.stringify(localStorage)]; for (const { name } of await indexedDB.databases()) await new Promise((done) => { const o = indexedDB.open(name); o.onerror = done; o.onsuccess = () => { const names = [...o.result.objectStoreNames]; if (!names.length) return o.result.close(), done(); const tx = o.result.transaction(names); for (const s of names) { const r = tx.objectStore(s).getAll(); r.onsuccess = () => all.push(name + JSON.stringify(r.result)); } tx.oncomplete = () => { o.result.close(); done(); }; }; }); return all.join("\\n"); })()`);
  check(!/Posts and wire|Garden|Shed|nt_|"tessera\.web"/.test(left), "and then nothing of that server is on the device", left);
  finish();
});
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
