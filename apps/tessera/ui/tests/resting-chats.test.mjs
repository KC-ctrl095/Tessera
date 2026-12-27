// What the page keeps of chats nobody looks at (src/lib/store.ts, src/lib/history.ts): the real store, with a stand-in
// for the server. A day with thirty busy chats must not stay in the page's memory.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
function page() {
  const load = (name) => {
    if (parts[name]) return parts[name];
    const js = ts.transpileModule(fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const exports = (parts[name] = {});
    vm.runInThisContext(`(function(exports, require) { ${js} })`)(exports, (id) => (id.startsWith("solid-js") ? require(id) : load(id.slice(2))));
    return exports;
  };
  const server = new Map(), asked = [];
  const request = async ({ method, params: { session_id: id, before_seq: before = Infinity, since_seq: since, limit } }) => {
    asked.push(method);
    const all = server.get(id);
    if (method === "get_session") return { info: info(id, all.at(-1)?.seq), entries: all.filter((e) => e.seq > since), history_revision: 0, approvals: [], queued: [], streaming: null };
    assert.equal(method, "get_session_page");
    const older = all.filter((e) => e.seq < before), entries = older.slice(-limit);
    return { info: info(id, all.at(-1)?.seq), entries, history_before: older.length > limit ? entries[0].seq : undefined, history_revision: 0, approvals: [], queued: [], streaming: null };
  };
  const parts = {
    completion: { isCheckAck: () => false }, connectionGeneration: { connectionGeneration: () => 0 }, backend: { backend: { call: request } }, machines: { machinesChanged() {} },
    motion: { motionMs: () => 0 }, ui: { toast() {} }, util: { reducedMotion: () => true, uid: () => "id" }, transcript: {},
  };
  const store = load("store"), tiles = [];
  store.setOpenSessionsProvider(() => tiles);
  const says = (e) => { if (e.type === "entry_added") server.set(e.session_id, [...(server.get(e.session_id) ?? []), e.entry]); store.applyEvent(e); };
  return { store, tiles, server, asked, says, chat: (id) => store.state.sessions[id] };
}
const info = (id, last_seq = 0) => ({ id, title: id, kind: "chat", status: "running", last_seq, revision: 1, members: [], private: false, steps: 0, fast: false });
globalThis.requestAnimationFrame ??= (f) => setTimeout(f);
globalThis.cancelAnimationFrame ??= clearTimeout;
const settled = () => new Promise((done) => setTimeout(done, 20));
/** One step of an agent: a command, what it writes, its result. */
function step(p, id, n) {
  const call = `call_${id}_${n}`, seq = (p.server.get(id)?.length ?? 0) + 1;
  p.says({ type: "entry_added", session_id: id, entry: { seq, ts: seq, kind: "assistant", content: [{ type: "tool_call", id: call, name: "bash", arguments: {} }], stop: "tool_use" } });
  p.says({ type: "tool_started", session_id: id, call_id: call, name: "bash" });
  for (let i = 0; i < 5; i++) p.says({ type: "tool_output", session_id: id, call_id: call, chunk: "x".repeat(1000) });
  return () => p.says({ type: "entry_added", session_id: id, entry: { seq: seq + 1, ts: seq, kind: "tool_result", call_id: call, tool: "bash", content: [], is_error: false } });
}

test("a chat nobody opened: the command that runs, not what it writes, and nothing of the ones before", async () => {
  const p = page();
  p.store.upsertSession(info("far"));
  for (let n = 0; n < 200; n++) step(p, "far", n)();
  assert.deepEqual(Object.keys(p.chat("far").running), []);
  step(p, "far", 200);
  await settled();
  assert.deepEqual(Object.values(p.chat("far").running).map((r) => [r.name, r.output.length]), [["bash", 0]]);
  assert.equal(p.chat("far").info.last_seq, 401);
});

test("a chat that works on in no tile keeps its newest page, and scrolling up brings back the rest", async () => {
  const p = page();
  p.store.upsertSession(info("near")); p.server.set("near", []);
  await p.store.ensureLoaded("near");
  p.tiles.push("near");
  for (let n = 0; n < 400; n++) step(p, "near", n)();
  await settled();
  assert.equal(p.chat("near").entries.length, 800, "all of it while a tile shows it");
  p.tiles.length = 0;
  for (let n = 400; n < 900; n++) { step(p, "near", n)(); if (n % 50 === 0) await settled(); }
  await settled();
  const kept = p.chat("near").entries.length;
  assert.ok(kept >= 120 && kept <= 420, `kept ${kept}`);
  assert.equal(p.chat("near").entries.at(-1).seq, 1800);
  assert.equal(Object.keys(p.chat("near").results).length, p.chat("near").entries.filter((e) => e.kind === "tool_result").length);
  assert.equal(p.chat("near").hasOlderHistory, true);
  p.tiles.push("near");
  for (let i = 0; i < 40 && p.chat("near").hasOlderHistory; i++) await p.store.loadOlderHistory("near");
  assert.deepEqual(p.chat("near").entries.map((e) => e.seq), Array.from({ length: 1800 }, (_, i) => i + 1));
  assert.equal(Object.keys(p.chat("near").results).length, 900);
});

test("a chat the server only counts for this page: its lists go on, and one that is held here is asked for", async () => {
  const p = page();
  p.store.upsertSession(info("far"));
  p.says({ type: "tool_started", session_id: "far", call_id: "c1", name: "bash" });
  p.says({ type: "entry_noted", session_id: "far", seq: 7, call_id: "c1" });
  assert.equal(p.chat("far").info.last_seq, 7);
  assert.deepEqual(Object.keys(p.chat("far").running), []);
  assert.deepEqual(p.asked, []);
  p.store.upsertSession(info("held")); p.server.set("held", []);
  await p.store.ensureLoaded("held");
  p.server.set("held", [1, 2].map((seq) => ({ seq, ts: seq, kind: "notice", level: "info", text: "words" })));
  p.says({ type: "entry_noted", session_id: "held", seq: 2 });
  await settled();
  assert.deepEqual(p.chat("held").entries.map((e) => e.seq), [1, 2]);
  assert.deepEqual(p.asked, ["get_session_page", "get_session"]);
});
