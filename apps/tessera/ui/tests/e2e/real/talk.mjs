// Saying something to a working agent on the real server, by the clock (opt-in: needs a built server and dist).
// A throwaway server, a fake model that takes its time, a paired headless browser. Whatever the agent is at,
// the message is read within seconds, the answer stands right under it at once and stays there, and nothing
// that ran is stopped. The model takes several requests at once, as hosted ones do: a server with one slot reads
// the message when the request it is at, a helper's say, is over. `talk.mjs` one folder up looks at the same on the stand-in server, Claude Code too.
//   TESSERA_BIN=target/debug/tessera CHROMIUM=/path/to/chrome CDP_PORT=19657 PORT=19655 E2E_OUT=/new/dir \
//     node tests/e2e/real/talk.mjs            ONLY=command,thought: only these
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { TESSERA_BIN, E2E_OUT: OUT } = process.env;
const port = Number(process.env.PORT || 19655), base = `http://127.0.0.1:${port}`;
if (!TESSERA_BIN || !OUT || port === 7878) throw new Error("Set TESSERA_BIN and E2E_OUT, and a port of its own");
const dist = process.env.DIST || fileURLToPath(new URL("../../../dist", import.meta.url));
const home = fs.mkdtempSync(path.join(OUT, "home-"));
process.env.MOCK = base;
process.env.REAL_TOKEN = path.join(home, "cli-token");

const SAID = "The deadline is five o’clock.";
const ANSWER = "Got it: five o’clock. Now the tests.";
const END = "All of it builds and every test passes. The build takes the modules in the order of their needs, and each one is checked before the next begins. Nothing is left to do, and the report is in build/report.txt.";
const pages = "The build takes the modules in the order of their needs, and each one is checked before the next begins. ".repeat(60);
/** Words for the reader are never the same twice: a reply that repeats itself is cut off. */
const modules = "The modules, one by one. " + Array.from({ length: 24 }, (_, i) => `Module ${i + 1} is built, then checked before the next begins.`).join(" ");
const sh = (command) => ({ name: "bash", args: { command } });
/** What it is at when the message comes: longer than any of this waits. `left` is written by what must not be stopped. */
const AT = {
  command: { say: "Building everything first.", calls: [sh("sleep 14; echo built > left; echo built")] },
  thought: { think: pages },
  words: { say: modules, calls: [sh("echo listed")] },
  job: { say: "The build runs in the background.", calls: [{ name: "bash", args: { command: "sleep 14; echo built > left", background: true } }], then: (id) => ({ calls: [{ name: "job", args: { action: "wait", id, timeout: 60 } }] }) },
  helpers: { say: "A helper reads the change log meanwhile.", calls: [{ name: "agent", args: { wait: true, tasks: [{ name: "reader", prompt: "Read the whole change log" }] } }] },
  approval: { say: "The build needs a newer compiler.", calls: [sh("touch installed")], ask: true },
  over: { say: modules, calls: [sh("touch installed")], ask: true },
  question: { say: "One question first.", calls: [{ name: "whiteboard", args: { action: "ask", prompt: "Build for Windows too?", input: "confirm" } }] },
};
const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
/** When the model was first given the message. */
let heard = 0;
function next({ messages = [], tools }) {
  if (!tools?.length) return { say: "Build all of it" }; // a title
  if (messages.some((m) => m.role === "user" && text(m).includes("Read the whole change log"))) return { think: pages, say: "Nothing new in it." };
  const from = messages.findLastIndex((m) => m.role === "user" && /Build all of it \(/.test(text(m)));
  const at = AT[/Build all of it \((\w+)\)/.exec(text(messages[from]))[1]], rest = messages.slice(from + 1);
  const said = rest.findIndex((m) => m.role === "user" && text(m).includes(SAID));
  if (said < 0) {
    const last = rest.findLast((m) => m.role === "tool");
    return !last ? at : at.then ? at.then(/job-\w+/.exec(text(last))[0]) : { say: "Nobody said anything." };
  }
  heard ||= Date.now();
  const done = rest.slice(said).filter((m) => m.role === "assistant").length;
  return [{ think: "They need it by five.", say: ANSWER, calls: [sh("sleep 4; echo passed")] }, { say: "Reading what the tests wrote.", atOnce: true, calls: [sh("sleep 2; echo all of them passed")] }, { say: END }][done] ?? { say: END };
}
const model = http.createServer((req, res) => {
  let body = "", open = true;
  req.on("data", (d) => (body += d));
  res.on("close", () => (open = false));
  req.on("end", async () => {
    const { think = "", say = "", calls = [], atOnce } = next(JSON.parse(body || "{}"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const part = (delta, finish_reason = null) => open && res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    // Words that wait for their call are taken for the answer (Transcript.tsx `ready`): a note comes with it.
    const size = atOnce ? 400 : 12;
    const speak = async (words, key) => { for (let i = 0; open && i < words.length; i += size) { part({ [key]: words.slice(i, i + size) }); await sleep(45); } };
    await sleep(300);
    await speak(think, "reasoning_content");
    await speak(say, "content");
    calls.forEach((c, index) => part({ tool_calls: [{ index, id: `call_${Date.now()}_${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] }));
    part({}, calls.length ? "tool_calls" : "stop");
    if (open) res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(port + 1, "127.0.0.1", r));
fs.writeFileSync(path.join(home, "config.toml"), `default_model = "fixture/m"\n[server]\nweb_access = true\n[security]\nsandbox = "off"\n[agent]\nreview_interval = 0\npermission = "auto"\n[tuning."*"]\nsmall = "off"\ncheck = false\n[[provider]]\nid = "fixture"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:${port + 1}/v1"\ndiscover = false\nparallel = 4\n[[provider.models]]\nid = "m"\ncontext_window = 131072\n`);
const log = fs.openSync(path.join(OUT, "server.log"), "w");
const dirs = Object.fromEntries(["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((k) => [k, path.join(home, k.toLowerCase())]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const env = { PATH: process.env.PATH, ...dirs, TESSERA_HOME: home };
const server = spawn(TESSERA_BIN, ["serve", "--no-scheduler", "--bind", `127.0.0.1:${port}`, "--web", dist], { env, stdio: ["ignore", log, log] });
process.on("exit", () => server.kill());

const { SHOTS, check, device, finish, run, sleep, wsClient } = await import("../cdp.mjs");
/** What stands under the message, top to bottom. */
const look = (p) => p.eval(`(() => {
  // (The end marker is no row: it holds the page's own room.)
  const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > :not(.transcript-end)')].filter(r => r.offsetHeight);
  const at = rows.findLastIndex(r => r.querySelector('.msg-user')?.innerText.includes(${JSON.stringify(SAID)}));
  const has = (r, s) => r.matches(s) || r.querySelector(s);
  const kind = (r) => has(r, '.work-history, .work-note') ? 'work' : has(r, '.turn-fold') ? 'line' : has(r, '.msg-assistant') ? 'words' : has(r, '.turn-foot') ? 'foot' : 'other';
  const under = at < 0 ? [] : rows.slice(at + 1).map(r => ({ kind: kind(r), text: r.innerText.trim(), gap: Math.round(r.getBoundingClientRect().top - rows[at].getBoundingClientRect().bottom) }));
  return { state: at < 0 ? '' : rows[at].querySelector('.msg-state')?.innerText.trim() ?? '', under };
})()`);
const answer = (s) => (s.under[0]?.kind === "words" && s.under[0].text.startsWith("Got it") ? s.under[0] : undefined);
async function until(fn, ms) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
}

run(async () => {
  for (let i = 0; i < 150 && !(await fetch(`${base}/web/api/health`).then((r) => r.ok, () => false)); i++) await sleep(100);
  // The terminal client makes itself a login on its own computer: used to pair the rest.
  spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
  const db = new DatabaseSync(path.join(home, "tessera.db"));
  db.exec("PRAGMA busy_timeout = 10000"); // (The server writes too.)
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run("setup_completed", "1");
  db.close();
  const c = await wsClient("Fixture");
  const p = await device();
  await p.viewport(412, 915, true, 2);
  const { result } = await c.rpc("create_pairing");
  await p.goto(`${base}/web/`, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(result.code);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await sleep(1500);

  const only = process.env.ONLY?.split(","), times = [];
  for (const at of Object.keys(AT)) {
    if (only && !only.includes(at)) continue;
    const work = fs.mkdtempSync(path.join(OUT, `work-${at}-`)), name = `Talk ${at}`;
    const id = (await c.rpc("create_session", { cwd: work, title: name })).result.id;
    if (AT[at].ask) await c.rpc("update_session", { session_id: id, permission: "ask" });
    const info = async () => (await c.rpc("get_session", { session_id: id })).result;
    const row = `[...document.querySelectorAll('.srow-main')].find(e => e.getClientRects().length && e.textContent.includes('${name}'))`;
    if (!(await p.eval(`!!${row}`))) await p.eval(`document.querySelector('[aria-label="Show sidebar"], [aria-label="Open sidebar"], [aria-label="Chats"], .tb-menu')?.click()`);
    await p.waitFor(row, 8000);
    await p.eval(`${row}.click()`);
    await sleep(600);
    heard = 0;
    await c.rpc("send", { session_id: id, content: [{ type: "text", text: `Build all of it (${at}) and tell me how it went.` }], delivery: "auto" });
    // Well into it: the wait it began has nothing to do with how it began.
    const busy = await until(async () => {
      const s = await info();
      return at === "approval" ? s.approvals.length : at === "thought" || at === "words" || at === "over" ? (s.streaming?.content ?? []).some((x) => x?.text?.length > 200) : s.running_tools?.length || s.streaming?.running_tools?.length || s.entries.at(-1)?.kind === "assistant";
    }, 9000);
    check(busy, `${at}: the agent is at it`);
    await sleep(1500);
    await p.click(".pane.focused .composer textarea");
    await p.type(SAID);
    let sent = Date.now();
    await p.click(".pane.focused .composer .send-btn:not(.stop)");
    if (at === "over") {
      // The approval opens after it and stays open: "Read now" beside the message has that read first.
      const offered = await until(async () => (await info()).approvals.length && p.eval(`!!document.querySelector('.pane.focused .msg-now.stays')`), 12000);
      await sleep(1500);
      const s = await info();
      check(offered && s.approvals.length === 1 && s.queued.length === 1 && !heard, `${at}: an approval that opens over the message stays open, with "Read now" beside the message`, [offered, s.approvals.length, s.queued.length]);
      await p.shot(`${SHOTS}/talk-real-${at}-open.png`);
      sent = Date.now();
      await p.click(".pane.focused .msg-now");
    }
    const read = await until(async () => (await look(p)).state === "Read", 12000), readAt = Date.now() - sent;
    const said = await until(async () => answer(await look(p)), 15000), saidAt = Date.now() - sent;
    times.push({ at, model: heard - sent, read: readAt, answered: saidAt });
    // What it already writes for the reader to see is finished first: that is the one wait there is.
    const soon = at === "words" ? 9000 : 4000;
    check(read && heard && heard - sent < soon, `${at}: the message is read within seconds`, { model: heard - sent, read: readAt });
    check(said && saidAt < soon + 2000, `${at}: its answer stands right under it, within seconds`, said ? saidAt : await look(p));
    const then = await info();
    check(then.info.status === "running" && !then.approvals.length, `${at}: the agent is still at work, with nothing open`, [then.info.status, then.approvals.length]);
    await p.shot(`${SHOTS}/talk-real-${at}-answered.png`);
    const gaps = new Set();
    await until(async () => {
      gaps.add(answer(await look(p))?.gap);
      const s = await info();
      // What it asks for after the message is a new question.
      for (const a of s.approvals) await c.rpc("respond_approval", { session_id: id, request_id: a.id, decision: "allow" });
      return s.info.status === "idle";
    }, 40000);
    await sleep(800);
    const over = await look(p), rows = over.under.filter((r) => r.kind !== "foot" && r.kind !== "work");
    check(gaps.size === 1 && !gaps.has(undefined), `${at}: the answer never moves or leaves while the work goes on`, [...gaps]);
    check(rows.map((r) => r.kind).join() === "words,line,words" && answer(over) && rows.at(-1).text.startsWith("All of it builds"), `${at}: at the end: the message, its answer, the work in one line, the result`, over.under);
    await p.shot(`${SHOTS}/talk-real-${at}-done.png`);
    if (at === "command" || at === "job") check(await until(() => fs.existsSync(path.join(work, "left")), 20000), `${at}: what ran was not stopped`);
    if (AT[at].ask) check(!fs.existsSync(path.join(work, "installed")), `${at}: what waited for a yes was not done`);
    if (at === "helpers") {
      const told = await until(async () => (await info()).entries.some((e) => e.author?.startsWith?.("subagent:") || JSON.stringify(e).includes("Nothing new in it.")), 60000);
      check(told, `${at}: the helper worked on and reported`);
    }
  }
  check(!p.errors.length, "no page errors", p.errors.slice(0, 4));
  console.log(`times (ms from Send): ${JSON.stringify(times)}`);
  c.close();
  finish();
});
