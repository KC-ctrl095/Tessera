// For the part "speech" of test-windows.ps1: waits until the server the person started has its speech programs, and lets
// it say the sentence that the microphone of the app will hear (a recording takes the microphone's place there).
//   TESSERA_BIN=…/tessera.exe TESSERA_DATA=…/tessera node windows-speech.mjs FILE.wav [MINUTES]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { check, finish, sleep } from "../cdp.mjs";

const { TESSERA_BIN: BIN, TESSERA_DATA: DATA } = process.env, [file, minutes = "20"] = process.argv.slice(2);
if (!BIN || !DATA || !file) throw new Error("Set TESSERA_BIN and TESSERA_DATA, and name a file");
const base = JSON.parse(fs.readFileSync(path.join(DATA, "server.json"), "utf8")).url;
if (!fs.existsSync(path.join(DATA, "cli-token"))) spawnSync(BIN, ["sessions", "--plain"], { timeout: 30000, windowsHide: true });
const token = fs.readFileSync(path.join(DATA, "cli-token"), "utf8").trim();
const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?token=${encodeURIComponent(token)}`), waiting = new Map();
await new Promise((yes, no) => ((ws.onopen = yes), (ws.onerror = () => no(new Error("no connection to the server")))));
let n = 0;
ws.onmessage = ({ data }) => { const m = JSON.parse(data), w = waiting.get(m.id); if (w) waiting.delete(m.id), m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.yes(m.result); };
const rpc = (method, params) => new Promise((yes, no) => { waiting.set(++n, { yes, no, method }); ws.send(JSON.stringify({ id: n, method, ...(params ? { params } : {}) })); });
await rpc("hello", { client: "test", version: "0" });
const began = Date.now(), since = () => `${Math.round((Date.now() - began) / 1000)} s`;
let v = await rpc("get_voice");
console.log(`note speech when it is first asked: ${v.engine || "-"}, ${v.server.state}, ${v.server.preparation}, ${Math.round(v.server.done_bytes / 1e6)} of ${Math.round(v.server.total_bytes / 1e6)} MB`);
for (const until = began + Number(minutes) * 60000; Date.now() < until && v.server.preparation !== "ready"; await sleep(1500)) v = await rpc("get_voice");
check(v.server.preparation === "ready", `the server got its speech programs by itself (${since()} more)`, `${v.server.state}, ${v.server.preparation}: ${v.server.error}`);
console.log(`note speech: ${JSON.stringify({ ...v.server, voices: v.server.voices.filter((x) => x.installed).map((x) => x.id) })}, talk ${v.talk}`);
const r = await rpc("speak", { text: "The moon is bright tonight, and the garden is quiet.", engine: "server" }).catch((e) => ({ error: e.message }));
check(r.audio, "and it speaks", r.error);
if (r.audio) {
  const wav = Buffer.from(r.audio, "base64");
  let at = 12, rate = 0;
  for (; wav.toString("latin1", at, at + 4) !== "data"; at += 8 + wav.readUInt32LE(at + 4)) if (wav.toString("latin1", at, at + 4) === "fmt ") rate = wav.readUInt32LE(at + 12);
  const pcm = wav.subarray(at + 8), quiet = (s) => Buffer.alloc(Math.round(rate * s) * 2), body = Buffer.concat([quiet(1.2), pcm, quiet(2.5)]);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"), head.writeUInt32LE(36 + body.length, 4), head.write("WAVEfmt ", 8, "latin1"), head.writeUInt32LE(16, 16), head.writeUInt16LE(1, 20), head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24), head.writeUInt32LE(rate * 2, 28), head.writeUInt16LE(2, 32), head.writeUInt16LE(16, 34), head.write("data", 36, "latin1"), head.writeUInt32LE(body.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, body]));
}
ws.close();
finish();
