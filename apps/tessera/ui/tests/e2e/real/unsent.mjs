// A message always arrives, with the real server (opt-in: needs a built server and dist). The browser reaches it
// through a relay that loses an answer, is slow, or is gone for over a minute (AWAY: how many seconds, an hour is
// 3600), and the server is killed while a message is on its way. Each message is in its chat once, in the order it
// was written, and answered.
//   TESSERA_BIN=target/debug/tessera CHROMIUM=/path/to/chrome CDP_PORT=19668 PORT=19665 E2E_OUT=/new/dir \
//     node tests/e2e/real/unsent.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { TESSERA_BIN, E2E_OUT: OUT } = process.env;
const AWAY = Number(process.env.AWAY || 75);
const port = Number(process.env.PORT || 19665), base = `http://127.0.0.1:${port}`;
if (!TESSERA_BIN || !OUT || port === 7878) throw new Error("Set TESSERA_BIN and E2E_OUT, and a port of its own");
const dist = process.env.DIST || fileURLToPath(new URL("../../../dist", import.meta.url));
const home = fs.mkdtempSync(path.join(OUT, "home-"));
process.env.MOCK = base;
process.env.REAL_TOKEN = path.join(home, "cli-token");

/** The model repeats the last thing it was told. */
const model = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const last = (JSON.parse(body || "{}").messages ?? []).filter((m) => m.role === "user").at(-1)?.content ?? "";
    const text = typeof last === "string" ? last : last.map((c) => c.text ?? "").join(" ");
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of [{ content: `Heard: ${text.slice(0, 60)}` }, {}]) res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: delta.content ? null : "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(port + 1, "127.0.0.1", r));

/** What lies between the browser and the server. `deaf`: what the server says is lost. `away`: there is nothing. `slow`: how long everything takes, in ms. */
const relay = { deaf: false, away: false, slow: 0, open: new Set(), cut() { for (const s of this.open) s.destroy(); } };
net.createServer((near) => {
  near.on("error", () => {});
  if (relay.away) return near.destroy();
  const far = net.connect(port, "127.0.0.1");
  for (const [s, other] of [[near, far], [far, near]]) {
    relay.open.add(s);
    s.setNoDelay();
    s.on("error", () => {});
    s.on("close", () => { relay.open.delete(s); other.destroy(); });
  }
  /** In the order it came, each part as late as the network is slow. */
  const carry = (from, to, lost = () => false) => {
    let line = Promise.resolve();
    from.on("data", (d) => { const due = Date.now() + relay.slow; line = line.then(() => new Promise((r) => (due > Date.now() ? setTimeout(r, due - Date.now()) : r()))).then(() => lost() || to.write(d)); });
  };
  carry(near, far);
  carry(far, near, () => relay.deaf);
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
process.on("exit", () => server?.kill());

const { SHOTS, check, device, finish, run, sleep, wsClient } = await import("../cdp.mjs");
run(async () => {
  await serve();
  // The terminal client makes itself a login on its own computer: used to pair the rest.
  spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
  const db = new DatabaseSync(path.join(home, "tessera.db"));
  db.exec("PRAGMA busy_timeout = 10000"); // (The server writes too.)
  db.exec("PRAGMA busy_timeout = 10000");
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run("setup_completed", "1");
  db.close();
  let c = await wsClient("Fixture");
  /** The chats as the server has them, oldest first: what was said there. */
  const chats = async () => {
    const all = (await c.rpc("list_sessions", { archived: false })).result;
    return Promise.all(all.sort((a, b) => a.created_at - b.created_at).map(async ({ id }) => {
      const { entries } = (await c.rpc("get_session", { session_id: id })).result;
      return entries.filter((e) => e.kind === "user").map((e) => e.content.map((p) => p.text ?? "").join(" "));
    }));
  };
  const said = async (n, chat = 0) => { for (let i = 0; i < 300; i++) { const all = (await chats())[chat] ?? []; if (all.length >= n) return all; await sleep(100); } return (await chats())[chat]; };

  const p = await device();
  await p.viewport(412, 915, true, 2);
  const { result } = await c.rpc("create_pairing");
  await p.goto(`http://127.0.0.1:${port + 2}/web/`, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(result.code);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await p.waitFor(`document.querySelector('.pane.focused .composer textarea')`, 20000);
  await sleep(1500);
  const write = async (t) => { await p.click(".pane.focused .composer textarea"); await p.type(t); await sleep(100); await p.click('.pane.focused .composer [aria-label="Send"]'); };
  const mine = () => p.eval(`[...document.querySelectorAll('.pane.focused .item-user')].map((e) => ({ text: e.querySelector('.bubble')?.innerText.trim(), sent: !e.classList.contains('unsent') }))`);
  const arrived = async (n, ms = 40000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const m = await mine(); if (m.length === n && m.every((x) => x.sent)) return Date.now() - t0; await sleep(100); } return null; };

  await write("Plan the garden");
  check((await arrived(1)) !== null && (await said(1)).join() === "Plan the garden", "a new chat's first message arrives", await mine());
  await p.waitFor(`/Heard: Plan the garden/.test(document.querySelector('.transcript').innerText)`, 10000).catch(() => {});

  // The server has it, and its answer never comes.
  relay.deaf = true;
  await write("Tomatoes at the wall");
  let there = await said(2);
  await sleep(1500);
  relay.cut();
  relay.deaf = false;
  await arrived(2);
  await sleep(1500);
  there = (await chats())[0];
  check(there.join("|") === "Plan the garden|Tomatoes at the wall" && (await mine()).length === 2, "an answer that got lost: the message is there once", { there, mine: await mine() });

  // Over a minute without a network, three messages meanwhile.
  relay.away = true;
  relay.cut();
  await p.waitFor(`document.querySelector('.offline')`, 40000).catch(() => {});
  const words = ["Beans need poles", "Peas can go early", "And the herbs near the door"];
  for (const w of words) await write(w);
  await sleep(AWAY * 1000);
  const waiting = await mine();
  check(waiting.slice(2).map((m) => m.text).join("|") === words.join("|") && waiting.slice(2).every((m) => !m.sent) && (await chats())[0].length === 2, `after ${AWAY} s without a network they stand in the chat, in my own words`, waiting);
  check(await p.eval(`document.querySelector('.offline')?.textContent === 'Offline' && document.querySelector('.transcript').innerText.match(/Waiting for the network/g)?.length === 1`), "it says so once in the bar, and once under the last message");
  await p.shot(`${SHOTS}/real-waiting.png`);
  relay.away = false;
  const took = await arrived(5);
  there = (await chats())[0];
  check(took !== null && there.slice(2).join("|") === words.join("|"), "with the network they go by themselves, in order, once each", { took, there });
  await sleep(2500);
  await p.shot(`${SHOTS}/real-arrived.png`);
  check(await p.eval(`!document.querySelector('.offline')`), "and the word in the bar is gone");

  // An answer takes four seconds.
  relay.slow = 2000;
  const slow = ["Carrots in the shade", "Onions between them"];
  for (const w of slow) await write(w);
  await sleep(1500);
  check(await p.eval(`!document.querySelector('.offline') && document.querySelector('.transcript').innerText.match(/Sending/g)?.length === 1`), "a slow network isn't called offline: the last message says that it is being sent");
  const steady = await arrived(7, 60000);
  relay.slow = 0;
  there = (await chats())[0];
  check(steady !== null && there.slice(5).join("|") === slow.join("|"), "and both arrive, in order, once each", { steady, there });

  // The server dies with a message on its way, and starts again.
  await write("One for the crash");
  server.kill("SIGKILL");
  await write("One after it");
  await sleep(4000);
  c.close();
  await serve();
  c = await wsClient("Fixture again");
  const back = await arrived(9);
  there = (await chats())[0];
  check(back !== null && there.slice(7).join("|") === "One for the crash|One after it", "a server killed and started again has both, once each", { back, there });

  // A new chat begun without a network.
  relay.away = true;
  relay.cut();
  await p.waitFor(`document.querySelector('.offline')`, 40000).catch(() => {});
  await p.click(".pane.focused .head-new");
  await sleep(700);
  await write("What does the shed need?");
  await write("Start with the roof");
  await sleep(3000);
  await p.shot(`${SHOTS}/real-new-chat.png`);
  relay.away = false;
  await arrived(2);
  await said(2, 1);
  const all = await chats();
  check(all.length === 2 && all[1].join("|") === "What does the shed need?|Start with the roof" && all[0].length === 9, "a new chat begun without a network is made once, with both messages", all);

  check(!p.errors.length, "no page errors", p.errors.slice(0, 4));
  c.close();
  finish();
});
