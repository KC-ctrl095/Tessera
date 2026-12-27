// A device that reads too slowly misses events, whatever they told, and then hears `resync`. Everything it shows is right
// again after that, not only the chats on the screen. The lists themselves are much to read on a slow line: they are
// asked for once in half a minute however often it happens, and what is on its way already isn't asked for anew.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";

const require = createRequire(import.meta.url);
globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 1);

/** The store with a server that answers when it is told to, and with a clock of its own: `pass` is half a minute, and what
 *  waited for that long is done. A phone that is asleep has its timers stand still, only the clock goes on. */
function store() {
  const source = fs.readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, asked = [], waits = new Set();
  let connection = 1, ahead = 0;
  class Clock extends Date { static now() { return Date.now() + ahead; } }
  const call = ({ method, params }) => new Promise((resolve, reject) => asked.push({ method, params, resolve, reject }));
  const later = (f, ms, ...rest) => {
    if (!(ms >= 10_000)) return setTimeout(f, ms, ...rest);
    const wait = { f, ms };
    waits.add(wait);
    return wait;
  };
  vm.runInThisContext(`(function(exports, require, document, __APP_VERSION__, setTimeout, clearTimeout, Date) { ${js} })`)(exports, (id) => {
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
  }, { hidden: false, visibilityState: "visible" }, "0", later, (wait) => { if (!waits.delete(wait)) clearTimeout(wait); }, Clock);
  return Object.assign(exports, {
    asked,
    count: (method) => asked.filter((a) => a.method === method).length,
    of: (method, chat) => asked.findLast((a) => a.method === method && (!chat || a.params.session_id === chat)),
    reconnect: () => connection++,
    pass: () => { ahead += 31_000; [...waits].forEach((wait) => { waits.delete(wait); wait.f(); }); },
    asleep: (ms) => { ahead += ms; },
    waits,
  });
}
const model = { provider: "fixture", model: "m" };
const info = (id, more) => ({
  id, title: id, kind: "chat", cwd: "/fixture", model, thinking: "auto", permission: "default", status: "idle", created_at: 1,
  updated_at: 1, last_seq: 0, members: [], usage: {}, context: {}, private: false, pinned: false, preview: "", steps: 0,
  fast: false, archived: false, revision: 3, ...more,
});
const page = (chat) => ({ info: chat, entries: [], approvals: [], queued: [], background: [], children: [], streaming: null, history_revision: 0, history_before: null });
const soon = () => new Promise((r) => setTimeout(r, 15));

/** What the server has. The list comes in pages of two, as a long one does. */
const has = (more) => ({
  chats: [info("shown"), info("works", { status: "running" }), info("renamed"), info("gone")],
  bots: [{ id: "b", name: "Before" }], jobs: [{ id: "j", name: "Before" }], notes: [{ id: "n", title: "Before" }],
  providers: [{ id: "p", name: "Before", models: [] }], voice: "auto", ...more,
});
const answers = (server) => ({
  hello: () => ({ version: "x", session_list_pages: true, light_events: true, voice_engine: server.voice }),
  list_session_page: ({ before }) => {
    const from = before ? Number(before.id) : 0;
    return { sessions: server.chats.slice(from, from + 2), next_cursor: from + 2 < server.chats.length ? { pinned: false, updated_at: 1, id: `${from + 2}` } : null };
  },
  get_session: ({ session_id }) => page(server.chats.find((c) => c.id === session_id)),
  get_session_page: ({ session_id }) => page(server.chats.find((c) => c.id === session_id)),
  list_bots: () => server.bots, list_jobs: () => server.jobs, list_notes: () => server.notes,
  list_providers: () => server.providers, list_boards: () => [],
});
/** Every question that is open gets the server's answer, until none comes any more. (`but`: not these.) */
async function serve(s, server, but = []) {
  const known = answers(server);
  for (let quiet = 0; quiet < 3; ) {
    await soon();
    const open = s.asked.filter((a) => !a.done && !but.includes(a.method));
    quiet = open.length ? 0 : quiet + 1;
    for (const a of open) {
      a.done = true;
      if (known[a.method]) a.resolve(structuredClone(known[a.method](a.params)));
      else a.reject(Object.assign(new Error("unknown method"), { code: "bad_request" }));
    }
  }
}
/** An app that has been there for a while, with one chat on the screen. */
async function open(server = has()) {
  const s = store();
  s.setOpenSessionsProvider(() => ["shown"], () => ["shown"]);
  void s.bootstrap().catch(() => {});
  await serve(s, server);
  s.pass();
  assert.equal(Object.keys(s.state.sessions).length, server.chats.length);
  return s;
}
const resync = (s) => s.applyEvent({ type: "resync" });
/** The list's first page: how often the whole of it was asked for. */
const lists = (s) => s.asked.filter((a) => a.method === "list_session_page" && !a.params.before).length;

test("what was missed is right again in every list, not only in the chats on the screen", async () => {
  const s = await open();
  resync(s);
  await serve(s, has({
    chats: [info("shown"), info("works", { revision: 4 }), info("renamed", { title: "Another name", revision: 4 }), info("new")],
    bots: [{ id: "b", name: "After" }], jobs: [{ id: "j", name: "After" }], notes: [{ id: "n", title: "After" }],
    providers: [{ id: "p", name: "After", models: [] }],
  }));
  assert.equal(s.state.sessions.renamed.info.title, "Another name", "a lost `session_updated`");
  assert.equal(s.state.sessions.works.info.status, "idle", "it had ended meanwhile");
  assert.equal(s.state.sessions.gone, undefined, "a lost `session_removed`");
  assert.ok(s.state.sessions.new);
  for (const list of ["bots", "jobs", "providers"]) assert.equal(s.state[list][0].name, "After", list);
  assert.equal(s.state.notes.n.title, "After");
});

test("however often it falls behind, the lists come once, and once more half a minute after the last of them", async () => {
  const s = await open(), server = has(), before = lists(s);
  for (let i = 0; i < 20; i++) resync(s);
  await serve(s, server);
  await new Promise((r) => setTimeout(r, 350));
  await serve(s, server);
  // The chat on the screen doesn't wait for that.
  const chats = s.count("get_session"), boards = s.count("list_boards");
  resync(s);
  assert.deepEqual([s.count("get_session") - chats, s.count("list_boards") - boards], [1, 1]);
  for (let i = 0; i < 20; i++) { resync(s); await soon(); }
  await serve(s, server);
  assert.equal(lists(s) - before, 1);
  s.pass();
  await serve(s, server);
  assert.equal(lists(s) - before, 2, "what was missed since");
  s.pass();
  await serve(s, server);
  assert.equal(lists(s) - before, 2, "nothing was missed since");
});

test("lists that take longer than half a minute aren't asked for a second time meanwhile", async () => {
  const s = await open(), before = lists(s);
  resync(s);
  for (let i = 0; i < 5; i++) { await soon(); s.pass(); resync(s); }
  assert.equal(lists(s) - before, 1);
  await serve(s, has());
  assert.equal(lists(s) - before, 1);
  s.pass();
  await soon();
  assert.equal(lists(s) - before, 2);
});

test("a phone that slept through the half minute asks at once", async () => {
  const s = await open(), hour = 3_600_000;
  for (const [n, ms] of [[1, 0], [2, hour], [3, -hour]]) {
    s.asleep(ms);
    const before = lists(s);
    resync(s);
    assert.equal(lists(s) - before, 1, `${n}`);
    await serve(s, has());
  }
  assert.equal(s.waits.size, 0, "and without lost events nothing waits");
});

test("a new connection asks for everything itself: nothing is owed from the one before", async () => {
  const s = await open();
  resync(s);
  resync(s);
  s.reconnect();
  void s.bootstrap().catch(() => {});
  await serve(s, has());
  const before = lists(s);
  s.pass();
  await serve(s, has());
  assert.equal(lists(s), before);
});

test("what is on its way stays on its way", async () => {
  const s = await open();
  void s.loadSession("renamed", false).catch(() => {});
  const first = s.of("get_session_page", "renamed"), told = s.count("follow_chats");
  resync(s);
  await serve(s, has(), ["get_session_page"]);
  assert.equal(s.of("get_session_page", "renamed"), first, "asked for once");
  first.resolve(page(info("renamed")));
  await soon();
  assert.equal(s.state.sessions.renamed.loaded, true, "and its answer counts");
  // (It names the chats that are here. One that is on its way isn't yet, and its words would stay with the server.)
  assert.equal(s.count("follow_chats"), told);
});

test("a list that can't be had leaves what is there", async () => {
  const s = await open();
  resync(s);
  await serve(s, has(), ["list_bots", "list_jobs", "list_notes", "list_providers"]);
  for (const m of ["list_bots", "list_jobs", "list_notes", "list_providers"]) s.of(m)?.reject(Object.assign(new Error("Request timed out"), { code: "transport" }));
  await serve(s, has());
  for (const list of ["bots", "jobs", "providers"]) assert.equal(s.state[list][0]?.name, "Before", list);
  assert.deepEqual([s.state.notes.n?.title, s.state.notesLoaded], ["Before", true]);
});

test("what is told while the lists are on their way is the newer of the two", async () => {
  const s = await open();
  s.reconnect();
  void s.bootstrap().catch(() => {});
  await soon();
  const hello = s.of("hello");
  s.applyEvent({ type: "voice_changed", engine: "off", route_changed: true });
  hello.done = true;
  hello.resolve({ version: "x", session_list_pages: true, light_events: true, voice_engine: "auto" });
  await serve(s, has(), ["list_notes"]);
  assert.equal(s.state.server.voice_engine, "off", "switched off meanwhile");
  s.applyEvent({ type: "job_updated", job: { id: "j", name: "Told" } });
  await serve(s, has());
  assert.equal(s.state.jobs[0].name, "Told", "the notes came later than the tasks");
});

test("a chat that was read and is in no tile gets what was missed when it is opened, once, also within the half minute", async () => {
  const s = await open(), pages = () => s.asked.filter((a) => a.params?.session_id === "renamed").length;
  void s.ensureLoaded("renamed").catch(() => {});
  await serve(s, has());
  const read = pages(), openIt = async (server) => {
    const before = pages();
    void s.ensureLoaded("renamed").catch(() => {});
    void s.ensureLoaded("renamed").catch(() => {}); // (its tile, and whoever opened it)
    if (server) await serve(s, server);
    return pages() - before;
  };
  assert.ok(read > 0);
  assert.equal(await openIt(has()), 0, "nothing was missed");
  resync(s);
  await serve(s, has());
  assert.equal(await openIt(has()), 1, "with all lists asked for again");
  assert.equal(await openIt(has()), 0);
  resync(s);
  await serve(s, has());
  assert.equal(await openIt(), 1, "within the half minute");
  // More is lost while the answer is on its way: it says nothing about that.
  resync(s);
  await serve(s, has());
  assert.equal(await openIt(has()), 1);
  assert.equal(await openIt(has()), 0);
});
