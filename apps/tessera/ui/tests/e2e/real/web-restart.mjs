// A web browser at `/web/` while the server goes away and comes back (opt-in: needs a built server and dist): it connects
// again by itself, without a sign-in or a reload, the chat goes on, the words in the box stay, and a message sent while the
// server is away arrives.
//   TESSERA_BIN=target/release/tessera CHROMIUM=/path/to/chrome CDP_PORT=19667 PORT=19665 E2E_OUT=/new/dir \
//     node tests/e2e/real/web-restart.mjs
// TESSERA_NEXT=/another/build: the server comes back as that one, as after an update. (Of another version: the page is loaded anew.)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { TESSERA_BIN, TESSERA_NEXT = TESSERA_BIN, E2E_OUT: OUT } = process.env;
const port = Number(process.env.PORT || 19665), base = `http://127.0.0.1:${port}`;
if (!TESSERA_BIN || !OUT || port === 7878) throw new Error("Set TESSERA_BIN and E2E_OUT, and a port of its own");
const dist = process.env.DIST || fileURLToPath(new URL("../../../dist", import.meta.url));
const home = fs.mkdtempSync(path.join(OUT, "home-")), work = fs.mkdtempSync(path.join(OUT, "work-"));
process.env.MOCK = base;
process.env.REAL_TOKEN = path.join(home, "cli-token");

// The model: a long command first, then its word; anything else gets a short answer.
const model = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const messages = JSON.parse(body || "{}").messages ?? [];
    const has = (m, words) => m.role === "user" && JSON.stringify(m.content).includes(words);
    const from = messages.findLastIndex((m) => has(m, "Long work please")), since = messages.slice(from + 1);
    const say = (content) => [{ choices: [{ delta: { content }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
    const run = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_long", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo x >> ran; sleep 30" }) } }] }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }];
    const parts = since.some((m) => has(m, "typed in the gap")) ? say("Heard you.") : from < 0 ? say("Done.") : since.some((m) => m.role === "tool") ? say("The long work is done.") : run;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of parts) res.write(`data: ${JSON.stringify(part)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(port + 1, "127.0.0.1", r));
fs.writeFileSync(path.join(home, "config.toml"), `default_model = "fixture/m"\n[server]\nweb_access = true\n[agent]\nreview_interval = 0\npermission = "auto"\nresume_on_restart = "all"\n[tuning."*"]\nsmall = "off"\ncheck = false\n[[provider]]\nid = "fixture"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:${port + 1}/v1"\ndiscover = false\n[[provider.models]]\nid = "m"\ncontext_window = 131072\n`);
const log = fs.openSync(path.join(OUT, "server.log"), "a");
const dirs = Object.fromEntries(["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((k) => [k, path.join(home, k.toLowerCase())]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const env = { PATH: process.env.PATH, ...dirs, TESSERA_HOME: home };
let server;
const start = (bin = TESSERA_NEXT) => (server = spawn(bin, ["serve", "--bind", `127.0.0.1:${port}`, "--web", dist], { env, stdio: ["ignore", log, log] }));
const gone = async (signal) => { const end = new Promise((r) => server.once("exit", r)); server.kill(signal); await end; };
start(TESSERA_BIN);
process.on("exit", () => server.kill());

const { SHOTS, check, device, finish, run, sleep, wsClient } = await import("../cdp.mjs");
const version = (bin) => spawnSync(bin, ["--version"], { env, encoding: "utf8" }).stdout.trim();
const up = async () => { for (let i = 0; i < 300 && !(await fetch(`${base}/web/api/health`).then((r) => r.ok, () => false)); i++) await sleep(100); };
run(async () => {
  await up();
  spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
  const db = new DatabaseSync(path.join(home, "tessera.db"));
  db.exec("PRAGMA busy_timeout = 10000"); // (The server writes too.)
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run("setup_completed", "1");
  db.close();
  let c = await wsClient("Fixture");
  const id = (await c.rpc("create_session", { cwd: work, title: "Long work" })).result.id;
  const p = await device();
  await p.viewport(1280, 860);
  const { result } = await c.rpc("create_pairing");
  await p.goto(`${base}/web/`, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(result.code);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  const row = `[...document.querySelectorAll('.srow-main')].find(e => e.getClientRects().length && /Long work/.test(e.textContent))`;
  await p.waitFor(row, 15000);
  await p.eval(`${row}.click()`);
  const box = ".pane.focused .composer textarea";
  await p.waitFor(`document.querySelector('${box}')`, 15000);
  const said = `document.querySelector('.pane.focused .transcript')?.innerText ?? ''`;
  await p.eval(`window.__same = true`);

  for (const [round, signal] of ["SIGKILL", "SIGINT"].entries()) {
    console.log(signal);
    fs.rmSync(path.join(work, "ran"), { force: true });
    await c.rpc("send", { session_id: id, content: [{ type: "text", text: `Long work please ${round}` }], delivery: "auto" });
    for (let i = 0; i < 150 && !fs.existsSync(path.join(work, "ran")); i++) await sleep(100);
    await p.click(box);
    await p.type("half a thought");
    await sleep(700);
    await gone(signal);
    await sleep(4000);
    await p.shot(`${SHOTS}/web-restart-${round}-away.png`);
    if (round) {
      // Sent into the gap.
      await p.eval(`(() => { const t = document.querySelector('${box}'); t.select(); })()`);
      await p.type("typed in the gap");
      await p.key("Enter", "Enter", 0, 13);
      await sleep(1500);
    }
    start();
    await up();
    const words = round ? "Heard you." : "The long work is done.";
    check(await p.waitFor(`(${said}).includes(${JSON.stringify(words)})`, 40000).then(() => true, () => false), "the open chat goes on by itself", await p.eval(said));
    // A newer server brings its own page, once; the same one doesn't.
    const fresh = !round && version(TESSERA_NEXT) !== version(TESSERA_BIN);
    check(await p.eval(`window.__same === true`) === !fresh, fresh ? "with the new version's page" : "without a reload");
    await p.eval(`window.__same = true`);
    check(!(await p.eval(`!!document.querySelector('[aria-label="Pairing code"]')`)), "without a sign-in");
    check(fs.readFileSync(path.join(work, "ran"), "utf8") === "x\n", "its command ran once");
    const inBox = await p.eval(`document.querySelector('${box}').value`);
    check(inBox === (round ? "" : "half a thought"), round ? "the box is empty" : "the words in the box stay", inBox);
    c = await wsClient("Fixture");
    if (round) {
      const got = (await c.rpc("get_session", { session_id: id })).result.entries.filter((e) => JSON.stringify(e).includes("typed in the gap"));
      check(got.length === 1, "the message sent into the gap arrived once", got.length);
    } else {
      await p.eval(`document.querySelector('${box}').select()`);
      await p.key("Backspace", "Backspace", 0, 8);
    }
    await p.shot(`${SHOTS}/web-restart-${round}-back.png`);
  }
  finish();
});
