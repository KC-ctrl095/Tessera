// How often the start waits for the server before the chats on the screen are asked for: over a phone's network every
// answer waited for is a tenth of a second or three.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";

const require = createRequire(import.meta.url);
/** The store with a server that answers when it is told to. */
function store() {
  const source = fs.readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, asked = [];
  const call = ({ method, params }) => new Promise((resolve, reject) => asked.push({ method, params, resolve, reject }));
  vm.runInThisContext(`(function(exports, require, document, __APP_VERSION__) { ${js} })`)(exports, (id) => {
    if (id === "solid-js" || id === "solid-js/store") return require(id);
    if (id === "./completion") return { isCheckAck: () => false };
    if (id === "./connectionGeneration") return { connectionGeneration: () => 1 };
    if (id === "./backend") return { backend: { call, request: call, on() {}, onEvent() {} } };
    if (id === "./machines") return { machinesChanged() {} };
    if (id === "./transport") return { heardNow: () => Date.now() };
    if (id === "./motion") return { motionMs: () => 0 };
    if (id === "./picture") return { inPicture: (does) => does() };
    if (id === "./ui") return { toast() {} };
    if (id === "./util") return { reducedMotion: () => true, uid: () => "fixture" };
    throw new Error(`unexpected dependency ${id}`);
  }, { hidden: false, visibilityState: "visible" }, "0");
  return { ...exports, asked };
}
const info = (id) => ({
  id, title: id, kind: "chat", cwd: "/fixture", model: { provider: "fixture", model: "m" }, thinking: "auto",
  permission: "default", status: "idle", created_at: 1, updated_at: 1, last_seq: 0, members: [], usage: {}, context: {},
  private: false, pinned: false, preview: "", steps: 0, fast: false, archived: false, revision: 3,
});
const soon = () => new Promise((r) => setTimeout(r, 20));

test("the start asks for the list and the chat on the screen without waiting for an answer", async () => {
  const s = store();
  s.setOpenSessionsProvider(() => ["shown", "beside"], () => ["shown"]);
  void s.bootstrap();
  await soon();
  const methods = s.asked.map((a) => a.method);
  for (const m of ["follow_chats", "hello", "negotiate_events", "list_session_page", "list_bots", "get_session_page"]) assert.ok(methods.includes(m), `${m} in ${methods}`);
  // Of the chats only the one on the screen, and nothing twice.
  assert.deepEqual(s.asked.filter((a) => a.method === "get_session_page").map((a) => a.params.session_id), ["shown"]);
  assert.equal(new Set(methods).size, methods.length, `${methods}`);
});

test("a server that knows no pages of the list is asked for the whole of it", async () => {
  const s = store();
  s.setOpenSessionsProvider(() => [], () => []);
  void s.bootstrap();
  await soon();
  const of = (m) => s.asked.filter((a) => a.method === m);
  of("list_session_page")[0].reject(Object.assign(new Error("unknown method"), { code: "bad_request" }));
  of("follow_chats")[0].reject(Object.assign(new Error("unknown method"), { code: "bad_request" }));
  of("list_bots")[0].resolve([]);
  of("hello")[0].resolve({ version: "0.2.0" });
  await soon();
  of("list_sessions")[0].resolve([info("one"), info("two")]);
  await soon();
  assert.deepEqual(Object.keys(s.state.sessions).sort(), ["one", "two"]);
  assert.equal(s.state.everConnected, true);
});
