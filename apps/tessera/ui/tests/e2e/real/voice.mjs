// The server's own speech on a real computer: a throwaway server fetches its speech programs from where they are
// published, says a sentence and hears it again. Then once more where the data folder's name has a space, signs and
// letters that an English Windows doesn't have, as the folder of somebody called Zoë or 山田 has. It fetches about
// 560 MB, so it is not a part of every run (docs/TESTING.md).
//   TESSERA_BIN=… E2E_OUT=… PORT=… [MINUTES=15] node voice.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { check, finish, sleep } from "../cdp.mjs";

const { TESSERA_BIN: BIN, E2E_OUT: OUT } = process.env, win = process.platform === "win32";
const port = Number(process.env.PORT), minutes = Number(process.env.MINUTES ?? 15);
if (!BIN || !OUT || !port || port === 7878) throw new Error("Set TESSERA_BIN, E2E_OUT and a PORT of its own");
const SAID = "The moon is bright tonight, and the garden is quiet.";
fs.mkdirSync(OUT, { recursive: true });
const root = fs.mkdtempSync(path.join(OUT, "voice-"));
const note = (text) => console.log(`note ${text}`), since = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
/** Whether it is that sentence, by its letters: at most a third of them wrong. (The voice says it a little differently
 *  each time, and the small models then hear "man" for "moon" and "guardian" for "garden".) */
function heard(text) {
  const [a, b] = [SAID, text ?? ""].map((s) => s.toLowerCase().replace(/[^a-z]/g, ""));
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length] * 3 <= a.length;
}

// ── the server ──
let server = null, c = null, log = "";
async function start(home) {
  fs.mkdirSync(home, { recursive: true });
  // (An AI that is never asked: a server without one would look for local ones on this computer's network.)
  fs.writeFileSync(path.join(home, "config.toml"), `default_model = "none/none"\n[lsp]\nenabled = false\n[voice]\nengine = "server"\nlanguage = "en"\nprepare_in_background = true\n[[provider]]\nid = "none"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:1/v1"\ndiscover = false\n[[provider.models]]\nid = "none"\n`);
  log = path.join(OUT, `server-${path.basename(home).replace(/[^a-z]+/gi, "-")}.log`);
  const env = { ...process.env, TESSERA_HOME: home, TESSERA_LOG: "info,tessera_core::voice=debug" };
  const out = fs.openSync(log, "w");
  const s = (server = spawn(BIN, ["serve", "--plain", "--bind", `127.0.0.1:${port}`], { env, cwd: root, stdio: ["ignore", out, out], windowsHide: true }));
  fs.closeSync(out);
  s.once("exit", () => server === s && (server = null));
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) break;
    if (i > 600 || !server) throw new Error(`the server never answered: ${fs.readFileSync(log, "utf8").slice(-900)}`);
    await sleep(100);
  }
  if (!fs.existsSync(path.join(home, "cli-token"))) spawnSync(BIN, ["sessions", "--plain"], { env, timeout: 30000, windowsHide: true });
  const token = fs.readFileSync(path.join(home, "cli-token"), "utf8").trim();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=${encodeURIComponent(token)}`), waiting = new Map(), hears = new Set();
  await new Promise((yes, no) => ((ws.onopen = yes), (ws.onerror = () => no(new Error("no connection to the server")))));
  let n = 0;
  ws.onmessage = ({ data }) => { const m = JSON.parse(data), w = waiting.get(m.id); if (m.event) for (const f of hears) f(m.event); else if (w) waiting.delete(m.id), m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.yes(m.result); };
  ws.onclose = () => { for (const w of waiting.values()) w.no(new Error("the connection closed")); };
  const rpc = (method, params) => new Promise((yes, no) => { waiting.set(++n, { yes, no, method }); ws.send(JSON.stringify({ id: n, method, ...(params ? { params } : {}) })); });
  c = { rpc, hears, close: () => ws.close() };
  await rpc("hello", { client: "test", version: "0" });
}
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
/** The programs that run below the server, with their memory in MB. */
function below(top) {
  const all = win
    ? powershell("Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$([int]($_.WorkingSetSize / 1MB))|$($_.Name)|$($_.CommandLine)\" }").split(/\r?\n/).filter(Boolean).map((l) => l.split("|"))
    : spawnSync("ps", ["-eo", "pid=,ppid=,rss=,comm=,args="], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((l) => { const [pid, ppid, rss, name, ...rest] = l.trim().split(/\s+/); return [pid, ppid, String(Math.round(rss / 1024)), name, rest.join(" ")]; });
  const found = [], tops = new Set([String(top)]);
  for (let more = true; more;) {
    more = false;
    for (const p of all) if (tops.has(p[1]) && !tops.has(p[0])) tops.add(p[0]), found.push(p), (more = true);
  }
  return found.map(([pid, , mb, name, args]) => ({ pid, mb: Number(mb), name, args }));
}

// ── sound ──
/** The numbers in a WAV file (16 bits, one channel). */
function sound(wav) {
  let rate = 0, bits = 0, channels = 0;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString("latin1", at, at + 4), size = wav.readUInt32LE(at + 4);
    if (id === "fmt ") channels = wav.readUInt16LE(at + 10), rate = wav.readUInt32LE(at + 12), bits = wav.readUInt16LE(at + 22);
    if (id === "data") {
      const pcm = wav.subarray(at + 8, Math.min(wav.length, at + 8 + size));
      return { rate, bits, channels, pcm, seconds: pcm.length / (rate * channels * (bits / 8)) };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error("no sound in the file");
}
/** The same at 16,000 a second, as live words want it. */
function slower({ rate, pcm }) {
  const from = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1))), step = rate / 16000;
  const to = new Int16Array(Math.floor(from.length / step));
  for (let i = 0; i < to.length; i++) {
    const a = Math.floor(i * step), b = Math.max(a + 1, Math.min(from.length, Math.floor((i + 1) * step)));
    let sum = 0;
    for (let j = a; j < b; j++) sum += from[j];
    to[i] = sum / (b - a);
  }
  return Buffer.from(to.buffer);
}

// ── what a person does ──
async function ready(limit) {
  const began = Date.now();
  let last = "", v;
  for (; Date.now() - began < limit; await sleep(1000)) {
    v = await c.rpc("get_voice");
    const now = `${v.server.state}, ${v.server.preparation ?? "-"}${v.server.error ? `: ${v.server.error}` : ""}`;
    if (now !== last) note(`after ${since(began)}: ${now} (${Math.round(v.server.done_bytes / 1e6)} of ${Math.round(v.server.total_bytes / 1e6)} MB)`), (last = now);
    if (["ready", "failed", "unsupported", "low_disk", "metered"].includes(v.server.preparation)) break;
  }
  return { v, took: since(began) };
}
let recording = null;
async function tried(what) {
  const speak = async (text, more = {}) => { const t = Date.now(), r = await c.rpc("speak", { text, engine: "server", ...more }); return { ...r, took: Date.now() - t }; };
  let first = null;
  for (const which of ["the first sentence", "the next one"]) {
    const r = await speak(SAID).catch((e) => ({ error: e.message }));
    const s = r.audio ? sound(Buffer.from(r.audio, "base64")) : null;
    check(s && s.bits === 16 && s.seconds > 1.5 && s.seconds < 12, `${what}: ${which} is spoken${s ? ` (${s.seconds.toFixed(1)} s of speech after ${(r.took / 1000).toFixed(1)} s, ${s.rate} a second)` : ""}`, r.error ?? r.mime);
    first ??= s && { wav: Buffer.from(r.audio, "base64"), ...s };
  }
  // (What hears it doesn't have to wait for what speaks.)
  first ??= recording;
  if (!first) return void (await stop());
  recording = first;
  fs.writeFileSync(path.join(OUT, `${what.replace(/[^a-z]+/gi, "-")}.wav`), first.wav);
  for (const which of ["a recording", "the next one"]) {
    const t = Date.now(), r = await c.rpc("transcribe", { audio: first.wav.toString("base64"), mime: "audio/wav", engine: "server", language: "en" }).catch((e) => ({ error: e.message, text: "" }));
    check(heard(r.text), `${what}: ${which} becomes words (${since(t)}): “${r.text}”`, r.error);
  }
  // Words while somebody speaks, and the whole phrase heard again at its end.
  for (const which of ["words come while somebody speaks", "and with the next phrase"]) {
    const operation = crypto.randomUUID(), words = [], pcm = slower(first);
    const on = (e) => e.type === "listen_words" && e.operation === operation && words.push(e.text);
    c.hears.add(on);
    try {
      const t = Date.now();
      await c.rpc("listen_start", { operation, language: "en", refine: true });
      const opened = since(t), began = Date.now();
      for (let at = 0, seq = 0; at < pcm.length; at += 3200, seq++) {
        await sleep(Math.max(0, began + seq * 100 - Date.now()));
        await c.rpc("listen_audio", { operation, seq, audio: pcm.subarray(at, at + 3200).toString("base64") });
      }
      const end = Date.now(), r = await c.rpc("listen_end", { operation, refine: true });
      check(words.length > 1 && heard(words.at(-1)), `${what}: ${which} (ready after ${opened}): “${words.at(-1) ?? ""}”`, words.length);
      check(heard(r.text), `${what}: the finished phrase, ${since(end)} after its end${r.refined ? ", heard a second time" : ""}: “${r.text}”`, JSON.stringify(r));
    } catch (e) { check(false, `${what}: ${which}`, e.message); }
    c.hears.delete(on);
  }
  {
    const operation = crypto.randomUUID(), pieces = [], t = Date.now();
    let begins = 0;
    const on = (e) => { if (e.type === "speech_piece" && e.operation === operation) begins ||= Date.now() - t, pieces.push(e); };
    c.hears.add(on);
    const r = await speak("The kettle is on, the bread is warm, and somebody has already set the table for four. Come in and sit down.", { operation, stream: true }).catch((e) => ({ error: e.message }));
    c.hears.delete(on);
    check(!r.error && (r.pieces ? pieces.length === r.pieces : r.audio), `${what}: a longer sentence ${r.pieces ? `comes in ${r.pieces} pieces, the first after ${(begins / 1000).toFixed(1)} s` : "comes whole"} (${(r.ms / 1000).toFixed(1)} s of speech in ${(r.took / 1000).toFixed(1)} s)`, r.error);
  }
  {
    const operation = crypto.randomUUID();
    const long = speak(`${SAID} `.repeat(30).trim(), { operation }).then(() => "it was spoken to its end", (e) => e.message);
    await sleep(1500);
    const t = Date.now();
    await c.rpc("cancel_voice", { operation });
    const said = await Promise.race([long, sleep(8000).then(() => "nothing came back")]);
    check(!/to its end|nothing came/.test(said), `${what}: Stop ends a long answer (${since(t)}): ${said}`);
    const again = await speak(SAID).catch((e) => ({ error: e.message }));
    check(again.audio, `${what}: and the next one is spoken (${((again.took ?? 0) / 1000).toFixed(1)} s)`, again.error);
  }
  const v = await c.rpc("get_voice");
  note(`${what}: ${JSON.stringify({ ...v.server, voices: v.server.voices.filter((x) => x.installed).map((x) => x.id) })}, talk ${v.talk}`);
  const now = below(server.pid);
  note(`${what}: below the server run ${now.map((p) => `${p.name} (${p.mb} MB)`).join(", ") || "none"}`);
  const running = now.map((p) => p.pid);
  check(await stop(), `${what}: the server stops when it is asked to`);
  await sleep(1500);
  const left = running.filter((pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } });
  check(!left.length, `${what}: and no speech program runs on`, left.join(", "));
}
const errors = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => /voice|speech|ERROR|WARN/i.test(l)).slice(-12);

const plain = path.join(root, "plain"), special = path.join(root, "Daten für Zoë & 山田 (100%)");
try {
  await start(plain);
  const { v, took } = await ready(minutes * 60000);
  check(v.server.preparation === "ready", `the speech programs come by themselves (${took})`, `${v.server.state}, ${v.server.preparation}: ${v.server.error}`);
  await tried("a plain folder");
  for (const l of errors()) note(`log: ${l.slice(0, 260)}`);
  fs.mkdirSync(special);
  fs.cpSync(path.join(plain, "voice"), path.join(special, "voice"), { recursive: true });
  await start(special);
  const again = await ready(4 * 60000);
  check(again.v.server.preparation === "ready", `in the folder ${path.basename(special)} they are ready too (${again.took})`, `${again.v.server.state}, ${again.v.server.preparation}: ${again.v.server.error}`);
  await tried("a folder with such letters");
  for (const l of errors()) note(`log: ${l.slice(0, 260)}`);
} catch (e) {
  check(false, "the run gets to its end", e.stack);
  if (log) for (const l of errors()) note(`log: ${l.slice(0, 260)}`);
} finally {
  await stop().catch(() => {});
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* the test's own folder */ }
}
finish();
