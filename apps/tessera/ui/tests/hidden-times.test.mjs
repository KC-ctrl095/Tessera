// A window nobody sees hears of its chats once a second. What it keeps of how long a step or a thought took stays on the screen
// for as long as the chat is open, so it has to be what it was. The real store and the real transport, with a stand-in for the shell
// that does what src-tauri/src/page_events.rs does: an unseen page rests a second, then gets all there is, what waited with its moment.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const read = (name) => fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
const js = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

globalThis.requestAnimationFrame = () => 1; // nobody looks: no picture comes
globalThis.cancelAnimationFrame = () => {};

/** The page's own modules, each once, as in the app; only what asks a browser for something is a stand-in. */
function thePage(shell) {
  const parts = {
    "./completion": { isCheckAck: () => false }, "./connectionGeneration": { connectionGeneration: () => 0 }, "./backend": { backend: { call: async () => ({}) } },
    "./machines": { machinesChanged() {} }, "./motion": { motionMs: () => 0 }, "./ui": { toast() {} },
    "./util": { reducedMotion: () => true, uid: () => "id", lsGet: () => null, lsSet() {} },
    "@tauri-apps/api/core": { invoke: shell.invoke }, "@tauri-apps/api/event": { listen: async () => () => {} },
  };
  const load = (id) => {
    if (id.startsWith("solid-js")) return require(id);
    if (!parts[id]) vm.runInThisContext(`(function(exports, require) { ${js(read(id.slice(2)))} })`)(parts[id] = {}, load);
    return parts[id];
  };
  return { store: load("./store"), TauriTransport: load("./transport").TauriTransport };
}

/** The shell: `push` is what the server says, `unseen` questions rest a second. */
function shell() {
  let news = [], after = 0, wake;
  const answer = () => ({ page: 1, after: (after += news.length), news: news.splice(0).map(([event, came]) => (Date.now() - came < 100 ? ["tessera://event", event] : ["tessera://events", [[came, event]]])) });
  return {
    push: (event) => { news.push([event, Date.now()]); wake?.(); },
    invoke: async (cmd, args) => {
      if (cmd !== "page_events") return null;
      if (!args.page) return { page: 1, after: 0, news: [] };
      if (args.unseen && !news.length) await wait(1000);
      while (!news.length) await new Promise((done) => { wake = done; });
      return answer();
    },
  };
}

async function heardBy(hidden) {
  globalThis.document = { hidden };
  const tauri = shell(), { store, TauriTransport } = thePage(tauri);
  const info = { id: "s", title: "s", kind: "chat", status: "running", last_seq: 0, revision: 1, members: [], private: false, steps: 0, fast: false, model: { provider: "p", model: "m" } };
  store.upsertSession(info);
  store.setState("sessions", "s", "loaded", true);
  const transport = new TauriTransport();
  transport.onEvent(store.applyEvent);
  await wait(50);
  const say = (e) => tauri.push({ session_id: "s", ...e });
  // The page hears a first thing and asks on, unseen from now on.
  say({ type: "stream_started", model: info.model });
  await wait(100);
  const thinks = performance.now();
  say({ type: "stream_delta", delta: { part: "thinking", index: 0, text: "hm" } });
  await wait(650);
  const thought = performance.now() - thinks;
  say({ type: "stream_delta", delta: { part: "text", index: 1, text: "I look." } });
  say({ type: "stream_ended" });
  say({ type: "entry_added", entry: { seq: 1, ts: 1, kind: "assistant", content: [{ type: "thinking", text: "hm" }, { type: "text", text: "I look." }, { type: "tool_call", id: "c", name: "bash", arguments: {} }], stop: "tool_use" } });
  const runs = performance.now();
  say({ type: "tool_started", call_id: "c", name: "bash" });
  await wait(700);
  const ran = performance.now() - runs;
  say({ type: "entry_added", entry: { seq: 2, ts: 2, kind: "tool_result", call_id: "c", tool: "bash", content: [], is_error: false } });
  await wait(2200);
  const chat = store.state.sessions.s;
  return { thought: Math.round(thought), saysThought: chat.thinkMs[1], ran: Math.round(ran), saysRan: chat.toolMs.c };
}

for (const hidden of [false, true]) test(`how long a thought and a command took, in a window ${hidden ? "nobody sees" : "somebody sees"}`, async () => {
  const t = await heardBy(hidden);
  console.log(`   thought ${t.thought} ms, the page says ${t.saysThought}; the command ran ${t.ran} ms, the page says ${t.saysRan}`);
  assert.ok(Math.abs(t.saysThought - t.thought) < 250, `a thought of ${t.thought} ms is kept as ${t.saysThought} ms`);
  assert.ok(Math.abs(t.saysRan - t.ran) < 250, `a command of ${t.ran} ms is kept as ${t.saysRan} ms`);
});
