// The device missed events (its server dropped some and says `resync`, or the line broke): what src/lib/store.ts asks for
// again, and that the app then shows what the server has. Against a server and a clock of its own (lost-news-world.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { app, clock, line, rng, server, turn, wrong, wrongList } from "./lost-news-world.mjs";

/** An app with chat c1 on the screen, `chats` in the list, and a quiet line. */
async function world({ chats = 6, says = 5, lag = 100, slow = 1, ...o } = {}) {
  const time = clock(), srv = server(o), a = app(time), r = rng(7), asked = [];
  const answer = srv.answer;
  srv.answer = (req) => (asked.push(req), answer(req));
  const w = {
    time, srv, a, asked, st: a.store.state,
    chat: (id) => srv.chats.get(id),
    count: (method, id) => asked.filter((q) => q.method === method && (!id || q.params?.session_id === id)).length,
    async run(ms, each) {
      for (const to = time.now() + ms; time.now() < to; ) {
        srv.tick(10); time.step(10); a.wire()?.step(); each?.();
        await turn(); await turn(); a.ready();
      }
    },
    connect(to = srv) { a.connect(line(to, time, r, a.hear, { lag, slow, hold: o.hold, old: o.old, v030: o.v030 })); },
    /** What `f` does on the server is lost to this app. */
    gap(f = () => {}) { a.wire().lose(); const v = f(); a.wire().caught(); return v; },
    right(...ids) { for (const id of ids) assert.deepEqual(wrong(a, srv, id), []); assert.deepEqual(wrongList(a, srv), []); },
  };
  for (let i = 0; i < chats; i++) { const c = srv.make(); for (let k = 1; k <= says; k++) srv.say(c, `${c.info.id} says ${k}`); srv.updated(c); }
  a.tiles[0] = "c1";
  w.connect();
  await w.run(3000);
  return w;
}
const seqs = (w, id) => w.st.sessions[id].entries.map((e) => e.seq);

test("a changed message is sent and the news of it is lost: the new message and its answer can be seen", async () => {
  const w = await world(), { a, srv } = w, c = w.chat("c1"), old = c.entries[2];
  const answer = srv.answer;
  srv.answer = (req) => {
    if (req.method !== "edit_message") return answer(req);
    srv.rewind(c, req.params.seq - 1);
    srv.say(c, "said otherwise");
    srv.begin(c);
    srv.delta(c, "The answer");
    return { restored: [], deleted: [], skipped: [] };
  };
  const no = () => { throw new Error("not in this test"); };
  Object.assign(a.mods, {
    "../components/chat/ComposerAt": { keep() {} }, "./files": {}, "./images": { typedText: () => "said otherwise", humanBytes: no }, "./mediaStore": {}, "./named": {},
    "./rewind": { REWIND_WAITS: "", rewindBlocked: () => false }, "./sentAttachments": {}, "./workspace": {},
    "./editing": { stillThere: (s, e) => !!s?.entries.some((x) => x.seq === e.seq && x.ts === e.ts) },
    "./ui": { toast() {}, toastError: no, setRewindDialog: no }, "./util": { reducedMotion: () => false, uid: () => "u", plural: no, lsGet: (_k, v) => v, lsSet() {} },
  });
  a.store.setState("server", "edits_messages", true);
  const { sendEdited } = a.load("./rewindAction");
  let sent = false;
  a.wire().lose();
  void sendEdited("c1", { id: "p", content: [], edits: { seq: old.seq, ts: old.ts, files: false } }).then(() => (sent = true));
  await w.run(400);
  a.wire().caught();
  await w.run(3000);
  assert.ok(sent);
  assert.deepEqual(w.st.sessions.c1.entries.map((e) => e.seq), [1, 2, 3], "the messages are here");
  // (Transcript.tsx: every row behind `rewind.from` is faded out.)
  assert.equal(w.st.sessions.c1.rewind, null, "and none of them is faded out");
});

test("chats that went to the archive or came back while news were lost", async () => {
  const w = await world(), { a, srv } = w, put = (id, archived) => { w.chat(id).info.archived = archived; srv.updated(w.chat(id)); };
  put("c5", true);
  put("c6", true);
  await w.run(500);
  await Promise.all([a.store.refreshArchived(), w.run(1500)]); // (Sidebar.tsx does it once, when the app has nothing to do.)
  assert.deepEqual(w.st.archived.map((s) => s.id).sort(), ["c5", "c6"]);
  await w.run(31_000);
  w.gap(() => { put("c4", true); put("c5", false); srv.remove(w.chat("c6")); });
  await w.run(40_000);
  assert.deepEqual(wrongList(a, srv), [], "the list");
  assert.deepEqual(w.st.archived.map((s) => s.id).sort(), ["c4"], "the archive");
});

test("a chat in the archive that waited for the person, and was answered on another device while news were lost", async () => {
  const w = await world(), { a, srv } = w, c = w.chat("c4");
  c.info.archived = true;
  srv.updated(c);
  await w.run(500);
  await Promise.all([a.store.refreshArchived(), w.run(1500)]);
  c.info.now = { needs: [{ kind: "approval", what: "bash", since: 1 }] };
  srv.updated(c);
  await w.run(31_000);
  assert.deepEqual(a.store.allNeeds().map((i) => i.id), ["c4"]);
  w.gap(() => { delete c.info.now; srv.updated(c); });
  await w.run(40_000);
  assert.deepEqual(a.store.allNeeds().map((i) => i.id), [], "nothing waits for the person any more");
});

test("the same over a new connection", async () => {
  const w = await world(), { a, srv } = w, put = (id, archived) => { w.chat(id).info.archived = archived; srv.updated(w.chat(id)); };
  await Promise.all([a.store.refreshArchived(), w.run(1500)]);
  a.cut();
  put("c4", true);
  await w.run(5000);
  w.connect();
  await w.run(40_000);
  assert.ok(!w.st.sessions.c4, "it isn't in the list any more");
  assert.deepEqual(w.st.archived.map((s) => s.id), ["c4"], "so it is in the archive");
});

test("words that come between a question and a second gap stand once", async () => {
  const w = await world({ lag: 200 }), { a, srv } = w, c = w.chat("c1");
  srv.begin(c);
  srv.delta(c, "one ");
  await w.run(1000);
  w.gap(() => srv.delta(c, "two "));
  await w.run(110); // `resync` is here, the question for c1 is on its way
  srv.delta(c, "three ");
  await w.run(20);
  w.gap(() => srv.delta(c, "four "));
  srv.delta(c, "five ");
  await w.run(4000);
  assert.deepEqual(wrong(a, srv, "c1"), []);
});

test("an answer that was begun anew while news were lost", async () => {
  const w = await world(), { a, srv } = w, c = w.chat("c1");
  srv.begin(c);
  srv.delta(c, "First try. ");
  srv.delta(c, "Its second part. ", 1);
  await w.run(1000);
  w.gap(() => { c.streaming = null; srv.begin(c); srv.delta(c, "Second try. "); });
  await w.run(4000);
  assert.deepEqual(wrong(a, srv, "c1"), []);
});

test("a chat whose first page was asked for before news were lost, and that is opened after it", async () => {
  // A long chat takes the server a moment to pack: what was read before the gap leaves after `resync`.
  const w = await world({ lag: 100, hold: (q) => (q.params?.session_id === "c3" ? 300 : 0) }), { a, srv } = w;
  // A helper's or a bot's card asks for a chat that stands in no tile (Subagents.tsx: `ensureLoaded`).
  void a.store.ensureLoaded("c3").catch(() => {});
  await w.run(80); // the server has read it
  w.gap(() => srv.say(w.chat("c3"), "said in the gap"));
  await w.run(80); // `resync` is here, the page isn't
  a.tile(1, "c3"); // and the person opens it
  await w.run(6000);
  assert.deepEqual(wrong(a, srv, "c3"), []);
});

test("a chat that moves up between two pages of the list while news are lost again stays in the list", async () => {
  const w = await world({ chats: 12, listPage: 4, lag: 200 }), { a, srv } = w;
  await w.run(31_000);
  w.gap(() => {});
  const all = () => [...srv.chats.keys()].filter((id) => !w.st.sessions[id]);
  // The first page is here, the next is on its way: a chat from the last page is written to, and that is lost.
  let pages = 0;
  const answer = srv.answer;
  srv.answer = (req) => {
    const v = answer(req);
    if (req.method === "list_session_page" && ++pages === 1) { a.wire().lose(); srv.say(w.chat("c1"), "x"); srv.updated(w.chat("c1")); srv.say(w.chat("c2"), "x"); srv.updated(w.chat("c2")); setTimeout0 = true; }
    return v;
  };
  let setTimeout0 = false;
  a.tile(0, "c12");
  let missing = 0;
  await w.run(8000, () => { if (setTimeout0) { setTimeout0 = false; a.wire().caught(); } missing = Math.max(missing, all().length); });
  assert.equal(missing, 0, `gone from the list for a while: ${all()}`);
});

test("a chat that is deleted while the lists are on their way doesn't come back", async () => {
  const w = await world({ chats: 6, lag: 200 }), { a, srv } = w;
  await w.run(31_000);
  // The page with the chats is answered at once, `hello` takes its time (or the list of bots does).
  const answer = srv.answer;
  let gone = false;
  srv.answer = (req) => {
    const v = answer(req);
    if (req.method === "list_session_page" && !gone) { gone = true; srv.remove(w.chat("c4")); }
    return v;
  };
  w.gap(() => {});
  await w.run(8000);
  assert.deepEqual(wrongList(a, srv), []);
});

test("over a new line: a chat that moves up between two pages of the list while news are lost stays in the list", async () => {
  const w = await world({ chats: 12, listPage: 4, lag: 200 }), { a, srv } = w;
  a.cut();
  await w.run(500);
  const all = () => [...srv.chats.keys()].filter((id) => !w.st.sessions[id]);
  // The first page is here, the next is on its way: a chat from the last page is written to, and that is lost.
  let pages = 0;
  const answer = srv.answer;
  srv.answer = (req) => {
    const v = answer(req);
    if (req.method === "list_session_page" && ++pages === 1) { a.wire().lose(); srv.say(w.chat("c1"), "x"); srv.updated(w.chat("c1")); srv.say(w.chat("c2"), "x"); srv.updated(w.chat("c2")); setTimeout0 = true; }
    return v;
  };
  let setTimeout0 = false;
  a.tiles[0] = "c12";
  w.connect();
  let missing = 0;
  await w.run(8000, () => { if (setTimeout0) { setTimeout0 = false; a.wire().caught(); } missing = Math.max(missing, all().length); });
  assert.equal(missing, 0, `gone from the list for a while: ${all()}`);
});

test("over a new line: a chat that is deleted while the lists are on their way doesn't come back", async () => {
  const w = await world({ chats: 6, lag: 200 }), { a, srv } = w;
  a.cut();
  await w.run(500);
  // The page with the chats is answered at once, `hello` takes its time (or the list of bots does).
  const answer = srv.answer;
  let gone = false;
  srv.answer = (req) => {
    const v = answer(req);
    if (req.method === "list_session_page" && !gone) { gone = true; srv.remove(w.chat("c4")); }
    return v;
  };
  w.connect();
  await w.run(8000);
  assert.deepEqual(wrongList(a, srv), []);
});

test("the list after the phone was in a pocket, and news were lost twice there", async () => {
  const w = await world(), { a, srv, time } = w;
  await w.run(31_000);
  const gap = (title) => w.gap(() => { const c = w.chat("c4"); c.info.title = title; srv.updated(c); });
  time.visible = false;
  gap("first");
  await w.run(60_000);
  gap("second");
  await w.run(60_000);
  time.visible = true;
  await w.run(1000);
  assert.deepEqual(wrongList(a, srv), [], "a second after somebody looks");
});

test("two gaps shortly after each other: the lists come once more half a minute later, and all is right", async () => {
  const w = await world(), { srv } = w;
  await w.run(31_000);
  w.gap(() => { srv.say(w.chat("c1"), "a"); w.chat("c4").info.title = "first"; srv.updated(w.chat("c4")); });
  await w.run(300);
  w.gap(() => { srv.say(w.chat("c1"), "b"); w.chat("c5").info.title = "second"; srv.updated(w.chat("c5")); srv.remove(w.chat("c6")); });
  await w.run(1500);
  assert.deepEqual(wrong(w.a, srv, "c1"), [], "the chat on the screen at once");
  await w.run(32_000);
  w.right("c1");
});

test("a gap while a chat is being loaded, one with a tile", async () => {
  for (const at of [20, 60, 110, 160, 210]) {
    const w = await world({ lag: 200 }), { srv, a } = w;
    a.tile(1, "c2");
    await w.run(at);
    w.gap(() => srv.say(w.chat("c2"), "in the gap"));
    await w.run(4000);
    w.right("c1", "c2");
  }
});

test("a gap while an answer is being written in the open chat, and it ends in the gap or after it", async () => {
  for (const ends of [false, true]) {
    const w = await world(), { srv } = w, c = w.chat("c1");
    srv.begin(c);
    for (let i = 0; i < 20; i++) { srv.delta(c, `word${i} `); await w.run(50); }
    const node = w.st.sessions.c1.streaming;
    w.gap(() => { for (let i = 20; i < 40; i++) srv.delta(c, `word${i} `); if (ends) { srv.end(c); srv.idle(c); } });
    if (!ends) for (let i = 40; i < 60; i++) { srv.delta(c, `word${i} `); await w.run(50); }
    await w.run(3000);
    w.right("c1");
    if (!ends) assert.equal(w.st.sessions.c1.streaming, node, "it stays the same row on the page");
  }
});

test("a chat in two tiles is asked for once, and right in both", async () => {
  const w = await world(), { srv, a } = w;
  a.tile(1, "c1");
  await w.run(500);
  const before = w.count("get_session", "c1");
  w.gap(() => srv.say(w.chat("c1"), "in the gap"));
  await w.run(3000);
  assert.equal(w.count("get_session", "c1") - before, 1);
  w.right("c1");
});

test("a chat opened from the list while the lists come again", async () => {
  for (const read of [false, true]) for (const at of [120, 220, 330, 450]) {
    const w = await world({ lag: 200, listPage: 2 }), { srv, a } = w;
    if (read) { a.tile(1, "c3"); await w.run(1000); a.tile(1, null); }
    await w.run(31_000);
    w.gap(() => { srv.say(w.chat("c3"), "in the gap"); srv.updated(w.chat("c3")); });
    await w.run(at);
    a.tile(1, "c3");
    await w.run(4000);
    w.right("c1", "c3");
  }
});

test("a switch to another server in the middle of it all", async () => {
  for (const at of [10, 120, 220, 400]) {
    const w = await world({ lag: 200 }), { srv, a } = w, other = server();
    const c = other.make({ title: "of the other" });
    other.say(c, "hello");
    await w.run(31_000);
    w.gap(() => srv.say(w.chat("c1"), "in the gap"));
    await w.run(at);
    w.gap(() => {}); // half a minute is owed now
    a.store.resetServerState();
    a.cut();
    a.tiles.fill(null);
    a.hear({ type: "session_updated", session: { ...srv.info(w.chat("c2")), revision: 99 } }); // a last word of the old one
    w.connect(other);
    await w.run(40_000);
    assert.deepEqual(Object.keys(w.st.sessions), [c.info.id], `${at}: only the other's chats`);
    a.tile(0, c.info.id);
    await w.run(1000);
    assert.deepEqual(wrong(a, other, c.info.id), []);
  }
});

test("a chat that is deleted in the gap: its row goes, and its tile", async () => {
  const w = await world(), { srv, a } = w;
  a.tile(1, "c2");
  await w.run(31_000); // (Within the first half minute the row waits for the end of it. The tile doesn't.)
  w.gap(() => { srv.remove(w.chat("c2")); srv.remove(w.chat("c3")); });
  await w.run(3000);
  assert.deepEqual([w.st.sessions.c2, w.st.sessions.c3, a.tiles[1]], [undefined, undefined, null]);
  w.right("c1");
});

test("an older chat of which only the last page was read, and one whose older pages are here or on their way", async () => {
  for (const older of ["none", "here", "on the way"]) {
    const w = await world({ says: 25, lag: 200 }), { srv, a } = w, c = w.chat("c1");
    assert.deepEqual(seqs(w, "c1"), [20, 21, 22, 23, 24, 25]);
    if (older !== "none") void a.store.loadOlderHistory("c1").catch(() => {});
    if (older === "here") await w.run(1000);
    if (older === "on the way") await w.run(60);
    w.gap(() => { for (let i = 0; i < 9; i++) srv.say(c, `gap ${i}`); });
    await w.run(3000);
    const first = older === "none" ? 20 : 14;
    assert.deepEqual(seqs(w, "c1"), Array.from({ length: 34 - first + 1 }, (_, i) => first + i), `${older}: no hole, and what the reader looks at stays`);
    w.right("c1");
    await Promise.all([a.store.loadOlderHistory("c1"), w.run(1500)]);
    assert.equal(seqs(w, "c1")[0], first - 6, "and further up it goes on");
    w.right("c1");
  }
});

test("a phone that comes back every minute: right each time, for one round of questions", async () => {
  const w = await world({ chats: 12 }), { srv } = w;
  let n = 0;
  await w.run(31_000);
  for (let minute = 0; minute < 5; minute++) {
    w.gap(() => { srv.say(w.chat("c1"), `minute ${minute}`); srv.updated(w.chat("c1")); const c = w.chat(`c${2 + minute}`); c.info.title = `t${++n}`; srv.updated(c); });
    const before = w.asked.length;
    await w.run(2000);
    w.right("c1");
    const asked = w.asked.slice(before).map((q) => q.method);
    assert.deepEqual([asked.filter((m) => m === "list_session_page").length, asked.filter((m) => /^get_session/.test(m)).length, asked.length < 16], [3, 1, true], `${asked}`);
    await w.run(58_000);
  }
});

test("a server like 0.3.0, and one newer than the page", async () => {
  for (const o of [{ v030: true }, { newer: true }]) {
    const w = await world(o), { srv, a } = w;
    if (o.newer) { const answer = srv.answer; srv.answer = (req) => (req.method === "hello" ? { ...answer(req), version: "9", more: { of: "it" } } : answer(req)); }
    a.tile(1, "c2");
    await w.run(31_000);
    a.tile(1, null);
    w.gap(() => { srv.say(w.chat("c1"), "a"); srv.say(w.chat("c2"), "b"); srv.remove(w.chat("c5")); if (o.newer) srv.emit({ type: "of_a_later_version", session_id: "c1", what: 1 }); });
    if (o.newer) srv.emit({ type: "of_a_later_version", session_id: "c1", what: 1 });
    await w.run(3000);
    w.right("c1");
    a.tile(1, "c2");
    await w.run(1500);
    w.right("c1", "c2");
  }
});

test("a private chat, on the screen and only in the list", async () => {
  const w = await world(), { srv, a } = w, c = srv.make({ private: true }), d = srv.make({ private: true });
  srv.say(c, "between us");
  a.tile(1, c.info.id);
  await w.run(31_000);
  w.gap(() => { srv.say(c, "more"); srv.updated(c); d.info.title = "other"; srv.updated(d); });
  await w.run(3000);
  w.right("c1", c.info.id);
  assert.equal(w.st.sessions[d.info.id].info.title, "other");
  assert.ok(a.store.privateIds.has(c.info.id) && a.store.privateIds.has(d.info.id), "and both are known as private");
});
