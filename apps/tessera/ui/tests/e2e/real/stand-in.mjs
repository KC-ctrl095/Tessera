// What a test of the installed program needs from the outside world, on this computer only: a made-up AI and a
// made-up place for releases, signed with a key made for the run. No network, no account, no cost.
//   node stand-in.mjs serve FOLDER AI_PORT RELEASE_PORT     both, until it is ended; FOLDER/public has the key's public line
//   node stand-in.mjs publish FOLDER VERSION PLATFORM=FILE… [--signed-by-another]
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The names a release gives its builds (BUILDS in scripts/release-feed.py). */
const NAMES = {
  "windows-x86_64-cli": "tessera-windows-x86_64.zip",
  "windows-x86_64-desktop": "tessera-desktop-windows-x86_64-setup.exe",
  "linux-x86_64-cli": "tessera-linux-x86_64.tar.gz",
  "linux-aarch64-cli": "tessera-linux-aarch64.tar.gz",
  "macos-x86_64-cli": "tessera-macos-x86_64.tar.gz",
  "macos-aarch64-cli": "tessera-macos-aarch64.tar.gz",
};
/** What is signed is this line and then the file (CONTEXT in crates/release/src/lib.rs). */
const CONTEXT = "tessera release\n";

const words = (c) => (typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join("\n"));
/** The plan in a message, also inside other text: the array that starts after `PLAN:`. */
export function planOf(text) {
  const at = text.lastIndexOf("PLAN:[");
  if (at < 0) return null;
  for (let i = at + 5, depth = 0, quoted = false; i < text.length; i++) {
    const c = text[i];
    if (quoted) c === "\\" ? i++ : (quoted = c !== '"');
    else if (c === '"') quoted = true;
    else if ("[{".includes(c)) depth++;
    else if ("]}".includes(c) && !--depth) return JSON.parse(text.slice(at + 5, i + 1));
  }
  return null;
}

/**
 * What the made-up AI says next. A message may hold a plan, `PLAN:[step, …]` with a step
 * `{ text, calls: [[tool, arguments], …], wait: ms }`: the n-th answer after that message is its n-th step.
 * Two sentences a person could write are known too.
 */
export function answer(messages) {
  // The server asks for a title too, and quotes the chat in it.
  if (/Name this conversation/.test(words(messages.findLast((m) => m.role === "user")?.content))) return { text: "First steps" };
  let answers = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") answers++;
    if (m.role !== "user") continue;
    const text = words(m.content), plan = planOf(text);
    if (plan) return plan[answers] ?? { text: "done" };
    if (/run a command|Windows allows it/i.test(text)) {
      if (!answers) return { calls: [["bash", { command: "echo tessera-ran-this" }]] };
      const told = words(messages.at(-1).content);
      return { text: /^\s*tessera-ran-this\s*$/m.test(told) ? "The command said: it ran." : `The command didn't run. ${told.slice(0, 400)}` };
    }
    if (/are you there/i.test(text)) return { text: "Yes, I'm here on your computer." };
  }
  return { text: "ok" };
}

export function startModel(port) {
  let ids = 0;
  const server = http.createServer((req, res) => {
    if (req.url.endsWith("/models"))
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "stand-in", object: "model", context_length: 200000 }] }));
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end("no");
      const asked = JSON.parse(body || "{}"), step = answer(asked.messages ?? []);
      if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
      const usage = { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 20, total_tokens: Math.ceil(body.length / 4) + 20 };
      const calls = (step.calls ?? []).map(([name, args], index) => ({ index, id: `call_${Date.now().toString(36)}_${++ids}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
      const end = calls.length ? "tool_calls" : "stop";
      if (!asked.stream)
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: step.text ?? "", ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: end }], usage }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason = null, more = {}) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], ...more })}\n\n`);
      if (step.text) send({ content: step.text });
      for (const c of calls) send({ tool_calls: [c] });
      send({}, end, { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  return listen(server, port);
}

const listen = (server, port) => new Promise((done, fail) => {
  server.once("error", fail);
  server.listen(port, "127.0.0.1", () => done(server));
});

/** The run's own key: made once a folder, never written anywhere else. The line others know it by. */
function key(folder, name = "key") {
  const file = path.join(folder, `.${name}.pem`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const secret = createPrivateKey(fs.readFileSync(file));
  // An Ed25519 public key ends with its 32 bytes.
  return { secret, line: createPublicKey(secret).export({ type: "spki", format: "der" }).subarray(-32).toString("base64") };
}

/** `name` whole or as it was. Windows refuses while somebody reads it: then again, for two seconds. */
function put(folder, name, data) {
  const part = path.join(folder, `.${name}`);
  fs.writeFileSync(part, data);
  for (let tries = 1; ; tries++) {
    try {
      return fs.renameSync(part, path.join(folder, name));
    } catch (e) {
      if (tries > 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** Announces `version` with these builds (`{ platform: file }`), as releases/latest.json does. */
export function publish(folder, version, builds, { another = false } = {}) {
  const at = path.join(folder, `v${version}`);
  fs.rmSync(at, { recursive: true, force: true });
  fs.mkdirSync(at, { recursive: true });
  const files = {};
  for (const [platform, file] of Object.entries(builds)) {
    const name = NAMES[platform];
    if (!name) throw new Error(`Not a build: ${platform}`);
    const data = fs.readFileSync(file);
    fs.writeFileSync(path.join(at, name), data);
    files[platform] = { name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  }
  const text = JSON.stringify({ schema: 1, version, date: new Date().toISOString().slice(0, 10), notes: [`This is version ${version}, made for a test.`], files }, null, 2);
  const by = key(folder, another ? "another" : "key").secret;
  for (const [name, data] of [["latest.json", text], ["latest.json.sig", sign(null, Buffer.from(CONTEXT + text), by).toString("base64") + "\n"]]) {
    put(folder, name, data);
  }
  fs.writeFileSync(path.join(folder, "public"), key(folder).line);
}

export function startReleases(folder, port) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "public"), key(folder).line);
  const server = http.createServer((req, res) => {
    // Only what `publish` put there: a name, or a version's folder and a name. Never the key.
    const wanted = decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(1);
    const file = /^(latest\.json(\.sig)?|v[\w.+-]+\/[\w.-]+)$/.test(wanted) && !wanted.includes("..") ? path.join(folder, wanted) : null;
    if (!file || !fs.existsSync(file)) return res.writeHead(404).end("no");
    const { size } = fs.statSync(file), from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
    const part = from > 0 && from < size;
    res.writeHead(part ? 206 : 200, { "content-length": part ? size - from : size, "accept-ranges": "bytes", ...(part ? { "content-range": `bytes ${from}-${size - 1}/${size}` } : {}) });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file, { start: part ? from : 0 }).on("error", () => res.destroy()).pipe(res);
  });
  return listen(server, port);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, folder, ...rest] = process.argv.slice(2);
  if (what === "serve" && rest.length === 2) {
    await startReleases(folder, Number(rest[1]));
    await startModel(Number(rest[0]));
    console.log("ready");
  } else if (what === "publish" && rest.length > 1) {
    const [version, ...more] = rest, builds = more.filter((b) => !b.startsWith("--"));
    fs.mkdirSync(folder, { recursive: true });
    publish(folder, version, Object.fromEntries(builds.map((b) => [b.slice(0, b.indexOf("=")), b.slice(b.indexOf("=") + 1)])), { another: more.includes("--signed-by-another") });
    console.log(`published ${version}`);
  } else {
    console.error("stand-in.mjs serve FOLDER AI_PORT RELEASE_PORT | publish FOLDER VERSION PLATFORM=FILE… [--signed-by-another]");
    process.exitCode = 2;
  }
}
