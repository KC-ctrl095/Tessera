// Offline unit regression: execute the actual reactive store, with no
// backend/browser/user data, and deliver whole snapshots out of order.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";

const require = createRequire(import.meta.url);
function store() {
  const source = fs.readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  let connection = 0;
  exports.connectForTest = () => connection++;
  // Same realm as Solid's Object.prototype checks, isolated module closure.
  vm.runInThisContext(`(function(exports, require) { ${js}\nexports.applySnapshotForTest = applySnapshot; })`)(exports, (id) => {
      if (id === "solid-js" || id === "solid-js/store") return require(id);
      if (id === "./completion") return { isCheckAck: () => false };
      if (id === "./connectionGeneration") return { connectionGeneration: () => connection };
      if (id === "./backend") return { backend: { call: async () => { throw new Error("no network in a unit test"); } } };
      if (id === "./machines") return { machinesChanged() {} };
      if (id === "./transport") return { heardNow: () => exports.heardAt || Date.now() };
      if (id === "./motion") return { motionMs() { throw new Error("No browser motion in this unit test"); } };
      if (id === "./picture") return { inPicture: (does) => does() };
      if (id === "./ui") return { toast() {} };
      if (id === "./util") return { reducedMotion: () => true, uid: () => "fixture" };
      throw new Error(`unexpected dependency ${id}`);
  });
  return exports;
}
const info = (revision, atOnce = 7, archived = false) => ({
  id: "fixture", title: "Helper revision", kind: "chat", cwd: "/fixture",
  model: { provider: "fixture", model: "model" }, thinking: "auto", permission: "default",
  status: "running", created_at: 1, updated_at: 1, last_seq: 0, members: [],
  usage: {}, context: {}, private: false, pinned: false, preview: "", steps: atOnce,
  fast: false, subagents: true, archived, helper_limits: { at_once: atOnce },
  ...(revision === undefined ? {} : { revision }),
});

test("older updates cannot replace helper settings, counters or archive state", () => {
  const s = store();
  s.setState("archived", []);
  s.applyEvent({ type: "session_updated", session: info(3) });
  s.applyEvent({ type: "session_updated", session: info(2, 1, true) });
  assert.equal(s.state.sessions.fixture.info.revision, 3);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 7);
  assert.equal(s.state.sessions.fixture.info.steps, 7);
  assert.equal(s.state.sessions.fixture.info.archived, false);
  assert.equal(s.state.archived.length, 0);
  s.applyEvent({ type: "session_updated", session: info(4, 9, true) });
  assert.equal(s.state.sessions.fixture.info.revision, 4);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 9);
  assert.equal(s.state.archived[0].revision, 4);
});

test("RPC upserts reject old revisions and missing revision means legacy zero", () => {
  const s = store();
  assert.equal(s.upsertSession(info(undefined, 1)), true);
  assert.equal(s.upsertSession(info(undefined, 2)), true);
  assert.equal(s.upsertSession(info(3, 7)), true);
  assert.equal(s.upsertSession(info(undefined, 1)), false);
  assert.equal(s.upsertSession(info(2, 1)), false);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 7);
  assert.equal(s.upsertSession(info(3, 8)), true);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 8);
});

test("a late full RPC snapshot still loads history without replacing newer public info", () => {
  const s = store();
  s.upsertSession(info(3, 7));
  s.applySnapshotForTest({ info:info(2, 1), entries:[], approvals:[], queued:[], history_revision:0, streaming:null }, false);
  assert.equal(s.state.sessions.fixture.loaded, true);
  assert.equal(s.state.sessions.fixture.info.revision, 3);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 7);
  assert.equal(s.state.sessions.fixture.info.steps, 7);
});

test("loaded anew as a whole with older pages here: what is the same stays, and a photo of mine isn't fetched again", () => {
  const s = store(), photo = "QUJD".repeat(10_000);
  const said = (seq, data) => ({ seq, ts: seq, kind: "user", content: [...(data ? [{ type: "image", mime: "image/jpeg", data }] : []), { type: "text", text: `Message ${seq}` }] });
  const load = (from, data, history_revision) => s.applySnapshotForTest({ info: info(1), entries: [1, 2, 3, 4, 5, 6].filter((n) => n >= from).map((n) => said(n, n === 5 && data)), approvals: [], queued: [], history_revision, streaming: null }, false, 0, []);
  load(1, photo, 0);
  const last = s.state.sessions.fixture.entries.at(-1);
  load(4, { id: "sent:fixture:5.5:0", size: 30_000 }, 1);
  const now = s.state.sessions.fixture.entries;
  assert.deepEqual(now.map((e) => e.seq), [4, 5, 6]);
  assert.equal(now.at(-1), last);
  assert.equal(now[1].content[0].data, photo);
});

function bootstrapFixture(s, sessions) {
  s.api.hello = async () => ({});
  s.api.listSessions = async () => sessions;
  for (const name of ["listJobs", "listBots", "listBoards", "listNotes", "listProviders"]) s.api[name] = async () => [];
}

test("reconnect bootstrap resets revision 3 to legacy zero and legacy updates apply", async () => {
  const s = store();
  bootstrapFixture(s, [info(3, 7)]);
  await s.bootstrap();
  s.applyEvent({ type:"session_updated", session:info(2, 1) });
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 7, "same-connection older event is ignored");
  s.connectForTest();
  // An event before authoritative bootstrap cannot preserve the old watermark.
  s.applyEvent({ type:"session_updated", session:info(9, 9) });
  bootstrapFixture(s, [info(undefined, 1)]);
  await s.bootstrap();
  assert.equal(s.state.sessions.fixture.info.revision, 0);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 1);
  s.applyEvent({ type:"session_updated", session:info(undefined, 2) });
  assert.equal(s.state.sessions.fixture.info.revision, 0);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 2);
  s.applyEvent({ type:"session_updated", session:info(3, 7) });
  // A second bootstrap on this SAME connection must not reset revision again.
  await s.bootstrap();
  assert.equal(s.state.sessions.fixture.info.revision, 3);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 7);
});

test("a bootstrap response from an earlier connection cannot reset the new baseline", async () => {
  const s = store();
  bootstrapFixture(s, [info(3, 7)]);
  let finishOld;
  s.api.listSessions = () => new Promise((resolve) => { finishOld = resolve; });
  const old = s.bootstrap();
  await Promise.resolve();
  assert.equal(typeof finishOld, "function");
  s.connectForTest();
  bootstrapFixture(s, [info(undefined, 1)]);
  await s.bootstrap();
  finishOld([info(3, 7)]);
  await old;
  assert.equal(s.state.sessions.fixture.info.revision, 0);
  s.applyEvent({ type:"session_updated", session:info(undefined, 2) });
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 2);
});

test("a full session response from an earlier connection keeps its generation guard", async () => {
  const s = store();
  s.upsertSession(info(3, 7));
  let finishOld;
  s.api.getSession = () => new Promise((resolve) => { finishOld = resolve; });
  const old = s.loadSession("fixture", false);
  s.connectForTest();
  bootstrapFixture(s, [info(undefined, 1)]);
  await s.bootstrap();
  finishOld({ info:info(3, 7), entries:[], approvals:[], queued:[], history_revision:0, streaming:null });
  await old;
  assert.equal(s.state.sessions.fixture.info.revision, 0);
  assert.equal(s.state.sessions.fixture.info.helper_limits.at_once, 1);
});

test("what a phone heard while nobody looked keeps its own moments", () => {
  const s = store();
  const live = () => s.state.sessions.fixture;
  const at = (ms, e) => { s.heardAt = ms; s.applyEvent({ session_id: "fixture", ...e }); };
  s.upsertSession({ ...info(1), status: "idle" }, true);
  at(1_000, { type: "session_updated", session: info(2) });
  assert.deepEqual([live().turnStart, live().statusSince], [1_000, 1_000]);
  at(3_000, { type: "tool_started", call_id: "c", name: "bash" });
  assert.equal(live().running.c.startedAt, 3_000);
  s.setState("sessions", "fixture", "loaded", true);
  at(9_000, { type: "entry_added", entry: { seq: 1, ts: 0, kind: "tool_result", call_id: "c", tool: "bash", content: [], is_error: false } });
  assert.equal(live().toolMs.c, 6_000);
  at(10_000, { type: "stream_started", model: info(2).model });
  assert.equal(live().streaming.startedAt, 10_000);
});

test("a picture that is here stays when the server only tells of it", () => {
  // Three photos of mine: their base64 ends with none, one and two signs that stand for nothing.
  const bytes = [30_000, 30_002, 30_001], here = bytes.map((n) => Buffer.alloc(n, 7).toString("base64"));
  const image = (data) => ({ type: "image", mime: "image/jpeg", data });
  const told = (words, sizes = bytes, ts = 1000) => ({ seq: 1, ts, kind: "user", client_id: "mine", content: [...sizes.map((size, n) => image({ id: `sent:fixture:1.${ts}:${n}`, size })), { type: "text", text: words }] });
  const shown = (s) => s.state.sessions.fixture.entries[0].content.filter((p) => p.type === "image").map((p) => (typeof p.data === "string" ? here.indexOf(p.data) : "told"));
  const snapshot = (entry) => ({ info: info(2), entries: [entry], approvals: [], queued: [], history_revision: 0, streaming: null });
  const s = store();
  s.upsertSession(info(1));
  s.applySnapshotForTest({ ...snapshot(), entries: [] }, false);
  s.setState("sessions", "fixture", "pending", [{ id: "mine", at: 900, content: [...here.map(image), { type: "text", text: "my password is x" }] }]);
  s.applyEvent({ type: "entry_added", session_id: "fixture", entry: told("my password is x") });
  assert.deepEqual(shown(s), [0, 1, 2], "the message I sent comes back");
  s.applyEvent({ type: "entries_changed", session_id: "fixture", entries: [told("my password is […]")] });
  assert.equal(s.state.sessions.fixture.entries[0].content.at(-1).text, "my password is […]");
  assert.deepEqual(shown(s), [0, 1, 2], "a password is taken out of it");
  s.applySnapshotForTest(snapshot(told("my password is […]")), false);
  assert.deepEqual(shown(s), [0, 1, 2], "the chat is loaded anew");
  // Another message in its place has pictures of its own.
  s.applySnapshotForTest(snapshot(told("another one", bytes, 2000)), false);
  assert.deepEqual(shown(s), ["told", "told", "told"]);
  s.applyEvent({ type: "entries_changed", session_id: "fixture", entries: [told("another one", [30_000], 2000)] });
  assert.deepEqual(shown(s), ["told"]);
});
