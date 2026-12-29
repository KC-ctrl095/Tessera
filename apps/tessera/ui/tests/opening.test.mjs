// A chat is opened, or the start asks for it, and at the same moment something happens in it. The answers and the news
// come in any order then: no word may be missing or there twice, and nothing older may lie over what is newer.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";

const require = createRequire(import.meta.url);
globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 1);
globalThis.cancelAnimationFrame ??= clearTimeout;

/** The store with a server that answers when it is told to. */
function store() {
  const source = fs.readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, asked = [];
  let connection = 1;
  const call = ({ method, params }) => new Promise((resolve, reject) => asked.push({ method, params, resolve, reject }));
  vm.runInThisContext(`(function(exports, require, document, __APP_VERSION__) { ${js} })`)(exports, (id) => {
    if (id === "solid-js" || id === "solid-js/store") return require(id);
    if (id === "./completion") return { isCheckAck: () => false };
    if (id === "./connectionGeneration") return { connectionGeneration: () => connection };
    if (id === "./backend") return { backend: { call, request: call, on() {}, onEvent() {} } };
    if (id === "./transport") return { heardNow: () => Date.now(), heardThen: (_at, tell) => tell() };
    if (id === "./machines") return { machinesChanged() {} };
    if (id === "./motion") return { motionMs: () => 0 };
    if (id === "./picture") return { inPicture: (does) => does() };
    if (id === "./ui") return { toast() {} };
    if (id === "./util") return { reducedMotion: () => true, uid: () => "fixture" };
    throw new Error(`unexpected dependency ${id}`);
  }, { hidden: false, visibilityState: "visible" }, "0");
  /** The newest question of this kind still open (about this chat). */
  const of = (m, chat) => asked.findLast((a) => a.method === m && (!chat || a.params.session_id === chat));
  return Object.assign(exports, { asked, of, reconnect: () => connection++ });
}
const model = { provider: "fixture", model: "m" };
const info = (id, more) => ({
  id, title: id, kind: "chat", cwd: "/fixture", model, thinking: "auto", permission: "default", status: "idle", created_at: 1,
  updated_at: 1, last_seq: 0, members: [], usage: {}, context: {}, private: false, pinned: false, preview: "", steps: 0,
  fast: false, archived: false, revision: 3, ...more,
});
const page = (chat, more) => ({ info: chat, entries: [], approvals: [], queued: [], background: [], children: [], streaming: null, history_revision: 0, history_before: null, ...more });
const list = (...sessions) => ({ sessions, next_cursor: null });
const words = (id, text) => ({ type: "stream_delta", session_id: id, delta: { part: "text", index: 0, text } });
const writing = (text) => ({ model, content: [{ type: "text", text }], running_tools: [] });
const soon = () => new Promise((r) => setTimeout(r, 30));
/** The start, with `open` on the screen; the list has these chats. */
async function start(s, open, ...chats) {
  s.setOpenSessionsProvider(() => open, () => open);
  void s.bootstrap().catch(() => {});
  await soon();
  s.of("hello").resolve({ version: "x", session_list_pages: true, light_events: true });
  s.of("list_bots").resolve([]);
  if (chats.length) s.of("list_session_page").resolve(list(...chats));
  await soon();
}

test("the chats asked for in the same breath are named to the server too", async () => {
  const s = store();
  await start(s, ["shown"]);
  assert.deepEqual(s.of("follow_chats").params.session_ids, ["shown"]);
});

test("a page that is here before the list stays, whatever its chat did meanwhile", async () => {
  const s = store();
  await start(s, ["shown"]);
  s.applyEvent({ type: "tool_started", session_id: "shown", call_id: "c1", name: "bash" });
  s.of("get_session_page", "shown").resolve(page(info("shown", { status: "running" })));
  await soon();
  assert.equal(s.state.sessions.shown?.loaded, true);
});

test("a chat deleted while its page was on the way doesn't come back", async () => {
  const s = store();
  await start(s, ["shown"]);
  s.applyEvent({ type: "session_removed", session_id: "shown" });
  s.of("get_session_page", "shown").resolve(page(info("shown")));
  await soon();
  assert.equal(s.state.sessions.shown, undefined);
});

test("a helper's older row in the list doesn't undo what the page of its chat said", async () => {
  const s = store();
  const helper = (status, revision) => info("helper", { kind: "subagent", parent_id: "shown", status, revision });
  await start(s, ["shown"]);
  s.of("get_session_page", "shown").resolve(page(info("shown"), { children: [helper("idle", 8)] }));
  await soon();
  s.of("list_session_page").resolve(list(info("shown"), helper("running", 7)));
  await soon();
  assert.equal(s.state.sessions.helper.info.status, "idle");
});

test("a chat opened while it writes misses no word", async () => {
  const s = store();
  await start(s, [], info("w", { status: "running" }));
  // Of a chat nobody opened comes that it writes, not what.
  s.applyEvent({ type: "stream_started", session_id: "w", model });
  s.applyEvent(words("w", ""));
  void s.ensureLoaded("w");
  await soon();
  // From the question on it has every word. The server's copy was made between the two.
  s.applyEvent(words("w", "three "));
  s.applyEvent(words("w", "four "));
  s.of("get_session_page", "w").resolve(page(info("w", { status: "running" }), { streaming: writing("one two three ") }));
  await soon();
  assert.equal(s.state.sessions.w.streaming.content[0].text, "one two three four ");
});

test("nor does one that was writing when the line was lost, and no word is there twice", async () => {
  const s = store();
  await start(s, [], info("w", { status: "running" }));
  void s.ensureLoaded("w");
  await soon();
  s.of("get_session_page", "w").resolve(page(info("w", { status: "running" }), { streaming: writing("one ") }));
  await soon();
  s.setOpenSessionsProvider(() => ["w"], () => ["w"]);
  s.reconnect();
  void s.bootstrap().catch(() => {});
  await soon();
  s.applyEvent(words("w", "four "));
  s.of("get_session", "w").resolve(page(info("w", { status: "running" }), { streaming: writing("one two three ") }));
  await soon();
  assert.equal(s.state.sessions.w.streaming.content[0].text, "one two three four ");
});

test("a chat whose history was rewritten while the line was gone is taken as the server has it", async () => {
  const s = store();
  await start(s, [], info("w", { status: "running" }));
  void s.ensureLoaded("w");
  await soon();
  s.of("get_session_page", "w").resolve(page(info("w", { status: "running" }), { streaming: writing("one ") }));
  await soon();
  // What came while the line was gone is missing between the two.
  s.applyEvent(words("w", "three "));
  void s.loadSession("w", true);
  await soon();
  s.of("get_session", "w").resolve(page(info("w", { status: "running" }), { history_revision: 1 }));
  await soon();
  s.of("get_session_page", "w").resolve(page(info("w", { status: "running" }), { history_revision: 1, streaming: writing("one two three ") }));
  await soon();
  assert.equal(s.state.sessions.w.streaming.content[0].text, "one two three ");
});

test("a chat read before the line broke, and in no tile when it was back, is asked for again when it is opened", async () => {
  const s = store(), said = (seq) => ({ seq, ts: seq, kind: "assistant", content: [{ type: "text", text: String(seq) }], model });
  await start(s, ["read", "shown"], info("read", { last_seq: 1 }), info("shown"));
  s.of("get_session_page", "read").resolve(page(info("read", { last_seq: 1 }), { entries: [said(1)] }));
  s.of("get_session_page", "shown").resolve(page(info("shown")));
  await soon();
  // Another chat has its tile, the line breaks, the agent says two more things, and one when the line is back.
  s.reconnect();
  await start(s, ["shown"], info("read", { last_seq: 3, revision: 5, updated_at: 5 }), info("shown"));
  s.applyEvent({ type: "entry_added", session_id: "read", entry: said(4) });
  const opened = async () => {
    const before = s.asked.length;
    void s.ensureLoaded("read").catch(() => {});
    await soon();
    return s.asked.slice(before).filter((a) => a.params?.session_id === "read");
  };
  const [question] = await opened();
  assert.ok(question, "what came meanwhile is asked for");
  question.resolve(page(info("read", { last_seq: 4, revision: 6, updated_at: 6 }), { entries: [2, 3, 4].map(said) }));
  await soon();
  assert.deepEqual(s.state.sessions.read.entries.map((e) => e.seq), [1, 2, 3, 4], "no hole");
  assert.deepEqual(await opened(), [], "and only once");
});

test("news of a chat that overtakes the list on the way isn't undone by its older row there", async () => {
  const s = store(), row = () => info("other", { status: "running", revision: 5, updated_at: 5 });
  for (const again of [false, true]) {
    if (again) s.reconnect();
    await start(s, []);
    s.applyEvent({ type: "session_updated", session: info("other", { revision: 9 + again, updated_at: 9 + again }) });
    s.of("list_session_page").resolve(list(row()));
    await soon();
    assert.equal(s.state.sessions.other.info.status, "idle", again ? "after a reconnect" : "at the first start");
  }
});
