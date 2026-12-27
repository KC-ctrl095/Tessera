// What agents run on a real computer: a throwaway server in a folder with a space and umlauts, the made-up AI
// (stand-in.mjs) and real programs. Written for Windows (scripts/test-windows.ps1, once a shell), and the same checks
// run on a Mac (scripts/test-mac.sh) and on Linux, where most of it was tried first.
//   TESSERA_BIN=… E2E_OUT=… PORT=… AI_PORT=… [TESSERA_SHELL=…\powershell.exe] node windows-work.mjs
// · a command and its output, with umlauts · a folder with a space, umlauts and signs · a path longer than 260
// · a terminal of the person's own: typed in, ended with "exit", closed while something runs · a web view and a press in it
// · Stop ends everything a command started, however it was started; what a command leaves behind ends with it
// · twelve heavy commands from three chats at once: each runs once and has its whole time
// · a restart in the middle of work: every chat goes on, once
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { check, finish, sleep } from "../cdp.mjs";

const { TESSERA_BIN: BIN, E2E_OUT: OUT, TESSERA_SHELL: SHELL } = process.env;
const port = Number(process.env.PORT), ai = Number(process.env.AI_PORT), win = process.platform === "win32", mac = process.platform === "darwin";
if (!BIN || !OUT || !port || !ai || port === 7878) throw new Error("Set TESSERA_BIN, E2E_OUT, AI_PORT and a PORT of its own");
const ps = /(powershell|pwsh)(\.exe)?$/i.test(SHELL ?? "");
const root = fs.mkdtempSync(path.join(OUT, "work-")), home = path.join(root, "Daten für Zoë"), work = path.join(root, "Fotos & Größe (100%)"), ran = path.join(work, "ran");
for (const d of [home, ran]) fs.mkdirSync(d, { recursive: true });
// (Windows and a Mac have no sandbox, so every command would ask first: this person chose Off.)
fs.writeFileSync(path.join(home, "config.toml"), `default_model = "ai/stand-in"\n${win || mac ? `[security]\nsandbox = "off"\n` : ""}[agent]\nreview_interval = 0\n[voice]\nengine = "off"\nprepare_in_background = false\n[[provider]]\nid = "ai"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:${ai}/v1"\ndiscover = false\nparallel = 16\n[[provider.models]]\nid = "stand-in"\ncontext_window = 200000\n`);
const env = { ...process.env, TESSERA_HOME: home, TESSERA_LOG: "info" };

// ── the server ──
let server = null, c = null;
const log = path.join(OUT, `${path.basename(root)}.log`);
async function start() {
  const out = fs.openSync(log, "a");
  const s = (server = spawn(BIN, ["serve", "--plain", "--bind", `127.0.0.1:${port}`], { env, cwd: root, stdio: ["ignore", out, out], windowsHide: true }));
  fs.closeSync(out);
  s.once("exit", () => server === s && (server = null));
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) break;
    if (i > 600 || !server) throw new Error(`the server never answered: ${fs.readFileSync(log, "utf8").slice(-900)}`);
    await sleep(100);
  }
  if (!fs.existsSync(path.join(home, "cli-token"))) spawnSync(BIN, ["sessions", "--plain"], { env, timeout: 30000, windowsHide: true });
  c = await client();
}
/** Asked to stop, as `tessera service` asks: on Windows through the event it waits for. */
async function stop() {
  const s = server;
  if (!s) return true;
  c?.close();
  if (win) powershell(`[Threading.EventWaitHandle]::OpenExisting('Local\\tessera-stop-${s.pid}').Set() | Out-Null`);
  else s.kill("SIGTERM");
  for (let i = 0; i < 250 && server; i++) await sleep(100);
  if (!server) return true;
  s.kill("SIGKILL");
  await sleep(500);
  return false;
}
function powershell(script) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`], { encoding: "utf8", timeout: 60000, windowsHide: true });
  if (r.status !== 0) throw new Error(`powershell: ${r.status} ${String(r.stderr).slice(0, 400)}`);
  return r.stdout;
}
async function client() {
  const token = fs.readFileSync(path.join(home, "cli-token"), "utf8").trim();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=${encodeURIComponent(token)}`), waiting = new Map();
  await new Promise((yes, no) => ((ws.onopen = yes), (ws.onerror = () => no(new Error("no connection to the server")))));
  let n = 0;
  const hears = new Set();
  ws.onmessage = ({ data }) => { const m = JSON.parse(data), w = waiting.get(m.id); if (m.event) for (const f of hears) f(m.event); else if (w) waiting.delete(m.id), m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.yes(m.result); };
  ws.onclose = () => { for (const w of waiting.values()) w.no(new Error("the connection closed")); };
  const rpc = (method, params) => new Promise((yes, no) => { waiting.set(++n, { yes, no, method }); ws.send(JSON.stringify({ id: n, method, ...(params ? { params } : {}) })); });
  await rpc("hello", { client: "test", version: "0" });
  return { rpc, hears, close: () => ws.close() };
}

// ── chats ──
/** A chat that does `plan` without asking. */
async function chat(title, plan) {
  const { id } = await c.rpc("create_session", { cwd: work, title });
  await c.rpc("update_session", { session_id: id, permission: "auto" });
  await c.rpc("send", { session_id: id, content: [{ type: "text", text: `PLAN:${JSON.stringify(plan)}` }], delivery: "auto" });
  return id;
}
async function rest(id, limit = 120000) {
  for (const until = Date.now() + limit; Date.now() < until; await sleep(150)) {
    const s = await c.rpc("get_session", { session_id: id });
    // (The turn begins a moment after the message is taken: until then the chat still counts as idle.)
    const begun = !["user", undefined].includes((s.entries.at(-1)?.body ?? s.entries.at(-1))?.kind);
    if (["idle", "error", "interrupted"].includes(s.info.status) && !s.queued.length && begun) return s;
  }
  throw new Error("a chat never came to rest");
}
const bodies = (s, kind) => s.entries.map((e) => e.body ?? e).filter((e) => e.kind === kind);
/** What its commands said, and its last word. */
const told = (s) => bodies(s, "tool_result").map((e) => JSON.stringify(e)).join("\n");
const last = (s) => (bodies(s, "assistant").at(-1)?.content ?? []).map((p) => p.text ?? "").join("").trim();
const bash = (command, more = {}) => ["bash", { command, ...more }];

// ── commands, in the shell this server uses ──
const note = (name) => (ps ? `Add-Content -LiteralPath 'ran/${name}' -Value x` : `echo x >> 'ran/${name}'`);
const busy = (secs) => (ps ? `$end = (Get-Date).AddSeconds(${secs}); while ((Get-Date) -lt $end) { }` : `end=$((SECONDS + ${secs})); while [ $SECONDS -lt $end ]; do :; done`);
const count = (name) => { try { return fs.readFileSync(path.join(ran, name), "utf8").split("\n").filter((l) => l.trim() === "x").length; } catch { return 0; } };
/** Programs that run on for hours, each started in another way; a number of its own tells them apart. */
function starts(n) {
  // (On a Mac, Stop doesn't reach a program that left its command's group. The system itself brings no tool that does.)
  if (!win) return { child: `sleep ${n + 1} &`, "a child's child": `sh -c 'sleep ${n + 2} & wait' &`, "with nohup": `(nohup sleep ${n + 3} >/dev/null 2>&1 &)`, ...(!mac && { "left alone": `(setsid sh -c 'sleep ${n + 4} >/dev/null 2>&1 </dev/null &' &)` }) };
  const ping = (k) => `-n ${n + k} 127.0.0.1`;
  // (Spares the inner PowerShell the search described below.)
  const known = (escape) => `Import-Module ${escape}$PSHOME/Modules/Microsoft.PowerShell.Management; `;
  if (ps) return {
    "Start-Process": `Start-Process ping -ArgumentList '${ping(1)}' -WindowStyle Hidden`,
    // (In a console of its own: PowerShell waits for a program until nobody holds its output open any more.)
    "cmd /c start": `Start-Process cmd -ArgumentList '/c start /b ping ${ping(2)}' -WindowStyle Hidden`,
    "a program that starts another and ends": `powershell -NoProfile -Command "${known("`")}Start-Process ping -ArgumentList '${ping(3)}' -WindowStyle Hidden"`,
  };
  return {
    child: `ping ${ping(1)} > /dev/null &`,
    "a child's child": `sh -c 'ping ${ping(2)} > /dev/null & wait' &`,
    "cmd /c start": `cmd //c "start /b ping ${ping(3)} > nul"`,
    "a program that starts another and ends": `powershell -NoProfile -Command "${known("\\")}Start-Process ping -ArgumentList '${ping(4)}' -WindowStyle Hidden"`,
  };
}
const main = (n) => (win ? `ping -n ${n + 9} 127.0.0.1 ${ps ? "| Out-Null" : "> /dev/null"}` : `sleep ${n + 9}`);
/** The programs that run now, as they were started. */
function programs() {
  if (win) return powershell("Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }").split("\n");
  if (mac) return spawnSync("ps", ["-axo", "command="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n");
  return fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map((d) => { try { return fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replaceAll("\0", " "); } catch { return ""; } });
}
/** Which of these numbers still run. */
function alive(numbers) {
  const lines = programs().filter((l) => (win ? /^\S*ping(\.exe)?"? /i : /^sleep /).test(l));
  return numbers.filter((n) => lines.some((l) => new RegExp(`\\b${n}\\b`).test(l)));
}
const until = async (what, limit = 20000) => { for (const end = Date.now() + limit; Date.now() < end; await sleep(150)) if (await what()) return true; return false; };

const parts = {
  async "a command and its folder"() {
    const s = await rest(await chat("Words", [{ calls: [bash(ps ? `Write-Output "Grüße-ÄÖÜ-€"; Set-Content -LiteralPath 'Grüße.txt' -Value hallo; (Get-Location).Path` : `echo "Grüße-ÄÖÜ-€"; echo hallo > Grüße.txt; pwd`)] }, { text: "written" }]));
    check(last(s) === "written" && told(s).includes("Grüße-ÄÖÜ-€"), "a command runs, and umlauts come back as they were", told(s).slice(-700));
    check(fs.existsSync(path.join(work, "Grüße.txt")) && /hallo/.test(fs.readFileSync(path.join(work, "Grüße.txt"), "latin1")), "it ran in the chat's folder, whose name has a space, umlauts, & and %", fs.readdirSync(work));
    if (win) check(ps ? /[A-Z]:\\/.test(told(s)) : /\/[a-z]\//.test(told(s)), `it was ${ps ? "PowerShell" : "Git Bash"}`, told(s).slice(-300));
  },
  // To find a command, a new account's PowerShell reads every module on the computer, and writes down what it found only
  // if it runs on for a while. With an agent's short commands it never did: each one took 24 seconds here.
  async "PowerShell in a new account"() {
    if (!ps) return;
    const seconds = async (command) => {
      const began = Date.now();
      await rest(await chat("Quick", [{ calls: [bash(command)] }, { text: "over" }]));
      return (Date.now() - began) / 1000;
    };
    const shown = (list) => `${list.map((t) => t.toFixed(1)).join(", ")} s`;
    const everyday = [];
    for (let i = 0; i < 3; i++) everyday.push(await seconds(`(Get-Location).Path; ${note("quick")}; Get-ChildItem | Select-Object -First 1`));
    check(Math.max(...everyday) < 10, `everyday commands are quick from the start (${shown(everyday)})`);
    const others = [];
    for (const end = Date.now() + 300000; Date.now() < end && !(others.at(-1) < 6); ) others.push(await seconds("Get-ScheduledTask | Select-Object -First 1; a-name-nobody-has"));
    check(others.at(-1) < 6, `all others soon after (${shown(others)})`);
  },
  async "a path longer than 260"() {
    const deep = path.join(work, ...Array.from({ length: 6 }, (_, i) => `${i} ${"ein sehr langer Name ".repeat(2)}für Fotos`), "Notiz.txt");
    const s = await rest(await chat("Deep", [{ calls: [["write", { path: deep, content: "tief unten\n" }]] }, { calls: [["read", { path: deep }]] }, { text: "read" }]));
    check(deep.length > 260 && fs.existsSync(path.toNamespacedPath(deep)) && fs.readFileSync(path.toNamespacedPath(deep), "utf8").includes("tief unten"), `a file at a path of ${deep.length} letters is written`, told(s).slice(0, 700));
    check(/tief unten/.test(JSON.stringify(bodies(s, "tool_result").at(-1))), "and read again");
  },
  // The person's own (Settings → Privacy & safety), as the app opens one: the server has no window and no input here
  // either, which is what a service has.
  async "a terminal"() {
    const { settings } = await c.rpc("terminal_status");
    await c.rpc("set_terminal_settings", { settings: { ...settings, access: "full" } });
    const shown = new Map(), over = new Map();
    c.hears.add((e) => {
      if (e.type === "terminal_output") shown.set(e.id, Buffer.concat([shown.get(e.id) ?? Buffer.alloc(0), Buffer.from(e.data, "base64")]));
      if (e.type === "terminal_exit") over.set(e.id, e);
    });
    // Without colours and the like; a step to the right is a space.
    const read = (id) => (shown.get(id) ?? "").toString("utf8").replace(/\x1b\[(\d*)C/g, (_, n) => " ".repeat(Number(n || 1))).replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[=>()][0-9A-Z]?/g, "");
    const open = async () => {
      const t = await c.rpc("terminal_open", { cols: 100, rows: 30 });
      // (A prompt first: what is typed before it can be lost.)
      await until(() => /[>$#%]\s*$/.test(read(t.id)) || over.has(t.id), 40000);
      return t;
    };
    const t = await open(), type = (data) => c.rpc("terminal_input", { id: t.id, data });
    // The answer is in neither what is typed nor the prompt.
    const me = `${process.env.COMPUTERNAME}\\${process.env.USERNAME}`.toLowerCase();
    await type(win ? "whoami\r" : "expr 40 + 2\r");
    const came = await until(() => (win ? read(t.id).toLowerCase().includes(me) : /[\r\n]42\b/.test(read(t.id))));
    check(came, `a terminal opens (${t.shell}), takes a command and shows what it says`, { shown: read(t.id).slice(-500), over: over.get(t.id) });
    await type("echo Grüße-€\r");
    check(await until(() => read(t.id).split("Grüße-€").length > 2), "umlauts typed there come back as they were", read(t.id).slice(-300));
    await type("exit\r");
    check(await until(() => over.has(t.id)), "`exit` ends it", read(t.id).slice(-300));
    const other = await open();
    await c.rpc("terminal_input", { id: other.id, data: `${win ? "ping -n 77900 127.0.0.1" : "sleep 77900"}\r` });
    const ran = await until(() => alive([77900]).length);
    await c.rpc("terminal_close", { id: other.id });
    check(ran && (await until(() => !alive([77900]).length)), "closed, what runs in it ends with it", { ran });
  },
  async "a web view"() {
    const info = await c.rpc("get_browser");
    const site = http.createServer((_, res) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Grüße</title><body style="margin:0"><button style="width:400px;height:300px;font:60px sans-serif" onclick="document.title = 'pressed'">Press</button>`));
    await new Promise((yes) => site.listen(0, "127.0.0.1", yes));
    const { id } = await c.rpc("create_session", { cwd: work, title: "A page" });
    const board = await c.rpc("create_board", { session_id: id, title: "Page", content: { type: "local", port: site.address().port, path: "/" } });
    let title = "", picture = 0;
    c.hears.add((e) => {
      if (e.type === "browser_state" && e.tab.board_id === board.id) title = e.tab.title;
      if (e.type === "browser_frame" && e.board_id === board.id) (picture = Math.max(picture, Buffer.from(e.data, "base64").length)), c.rpc("browser_ack", { board_id: board.id, frame: e.frame }).catch(() => {});
    });
    const began = Date.now(), tab = await c.rpc("browser_attach", { board_id: board.id, width: 800, height: 600, dpr: 1 });
    title ||= tab.title;
    check(await until(() => title === "Grüße" && picture > 1000, 60000), `a web view opens a page and shows it (${((Date.now() - began) / 1000).toFixed(1)} s)`, { title, picture, info });
    for (const kind of ["down", "up"]) await c.rpc("browser_input", { board_id: board.id, event: { type: "mouse", kind, x: 200, y: 150, button: "left", clicks: 1 } });
    check(await until(() => title === "pressed"), "and a press in it arrives", title);
    await c.rpc("browser_detach", { board_id: board.id });
    site.close();
  },
  async "stop"() {
    let n = 77000;
    const ways = [["a command", { timeout: 3000 }, true], ["a command in the background", { background: true }, true]];
    // On Windows everything a command started belongs to it and ends with it; on Linux it may go on (docs/WINDOWS.md).
    if (win) ways.push(["a command that ended by itself", { timeout: 60 }, false]);
    for (const [how, more, waits] of ways) {
      n += 100;
      const kinds = starts(n), all = [...Object.keys(kinds).map((_, i) => n + i + 1), ...(waits ? [n + 9] : [])];
      // (One that ends by itself takes six seconds, so that there is something to see from outside.)
      const id = await chat(`Stop ${n}`, [{ calls: [bash([...Object.values(kinds), waits ? main(n) : ps ? "Start-Sleep 6" : "sleep 6"].join("\n"), more)] }, { text: "over" }]);
      let up = [];
      for (let i = 0; i < 40 && up.length < all.length; i++) await sleep(400), (up = alive(all));
      const names = (list) => list.map((x) => (x === n + 9 ? "itself" : Object.keys(kinds)[x - n - 1]));
      check(up.length === all.length, `${how}: everything it starts is running (${names(up).join(", ")})`, { missing: names(all.filter((x) => !up.includes(x))), told: told(await c.rpc("get_session", { session_id: id })).slice(-500) });
      if (waits) await c.rpc("abort_all", { session_id: id });
      else await rest(id, 60000);
      let left = all;
      for (let i = 0; i < 25 && (left = alive(all)).length; i++) await sleep(400);
      check(!left.length, waits ? `${how}: Stop ends all of it` : `${how}: what it left running ended with it`, names(left));
      await rest(id, 30000);
    }
  },
  async "twelve heavy commands"() {
    const began = Date.now(), secs = 4;
    // Each may take twelve seconds of its own; one that had to wait for its place still has them all.
    const ids = await Promise.all([0, 1, 2].map((k) => chat(`Heavy ${k}`, [{ calls: [0, 1, 2, 3].map((i) => bash(`${busy(secs)}\n${note(`heavy-${k}-${i}`)}`, { timeout: secs * 3 })) }, { text: `heavy ${k} done` }])));
    const all = await Promise.all(ids.map((id) => rest(id, 240000)));
    const times = ids.flatMap((_, k) => [0, 1, 2, 3].map((i) => count(`heavy-${k}-${i}`)));
    check(times.every((t) => t === 1), `twelve heavy commands of three chats each ran once (${((Date.now() - began) / 1000).toFixed(0)} s together)`, times);
    check(all.every((s, k) => last(s) === `heavy ${k} done`) && !/timed out|time limit/i.test(all.map(told).join()), "none lost, none out of its time because it waited", all.map((s) => told(s).slice(-300)));
  },
  async "a restart in the middle"() {
    const names = (k) => Array.from({ length: 6 }, (_, i) => `on-${k}-${i}`);
    const ids = await Promise.all([0, 1, 2].map((k) => chat(`Goes on ${k}`, [...names(k).map((n) => ({ calls: [bash(`${ps ? "Start-Sleep 2" : "sleep 2"}\n${note(n)}`)] })), { text: `chat ${k} done` }])));
    for (let i = 0; i < 200 && !ids.every((_, k) => count(`on-${k}-1`)); i++) await sleep(100);
    const pid = server.pid, w = spawnSync(BIN, ["service", "wind-down", "--timeout", "60s"], { env, encoding: "utf8", timeout: 90000, windowsHide: true });
    check(w.status === 0, "winding down says when it is safe", `${w.status} ${w.stdout} ${w.stderr}`.slice(-500));
    check(ids.every((_, k) => !count(`on-${k}-5`)), "the chats were in the middle of it");
    check(await stop(), "asked to stop, the server stops by itself");
    await start();
    check(server.pid !== pid, "it is another process afterwards");
    const all = await Promise.all(ids.map((id) => rest(id, 120000)));
    const times = ids.map((_, k) => names(k).map(count).join(""));
    check(times.every((t) => t === "111111"), "every command of every chat ran exactly once", times);
    check(all.every((s, k) => last(s) === `chat ${k} done`), "and every chat came to its end", all.map(last));
  },
};

console.log(`— ${SHELL ?? "the shell Tessera finds"}, ${root}`);
try {
  await start();
  for (const [name, part] of Object.entries(parts)) {
    console.log(`— ${name}`);
    // Each by itself, so one that breaks doesn't hide the others.
    await part().catch((e) => check(false, `${name}: gets to its end`, String(e.message).slice(0, 600)));
  }
  const errors = fs.readFileSync(log, "utf8").match(/^.*\bERROR\b.*$/gm) ?? [];
  check(!errors.length, "no error in the server's log", errors.slice(0, 5));
} catch (e) {
  check(false, "the server starts", String(e.message).slice(0, 1200));
}
check(await stop(), "the server stops when it is asked to");
// Its browser too: every program of it names this folder.
const its = () => programs().filter((l) => l.includes(path.basename(root)) && !l.includes("windows-work.mjs"));
check(await until(() => !its().length), "and nothing of it runs on", its().map((l) => l.slice(0, 200)).slice(0, 4));
finish();
process.exit(process.exitCode);
