// "Edit" on a message whose photo is not here yet (lib/rewindAction.ts): the words are in the message box at once, the photo comes after
// them into its place. It never joins another message, never holds up one, and is never left out without the person seeing it.
// Real code: rewindAction, editing, sentAttachments, images, mediaStore, and the message box's memory out of workspace.ts. Only the server,
// the panes and the toasts are stand-ins.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const from = createRequire(import.meta.url);
const source = (name) => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
function run(text, req) {
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, out = {};
  new Function("exports", "require", js)(out, req);
  return out;
}
const PHOTO = Buffer.alloc(90_000, 7).toString("base64");
const message = (seq, words, ...names) => ({
  seq, ts: 1000 + seq, kind: "user", content: [
    ...names.flatMap((name, i) => [
      { type: "image", mime: "image/jpeg", data: { id: `sent:chat:${seq}.${1000 + seq}:${2 * i}`, size: 90_000, width: 300, height: 400 } },
      { type: "text", text: `[Attached image: ${name} · 88 KB]` }]),
    { type: "text", text: words }],
});

/** A page with one chat in one pane, opened anew while the message 7 was being changed. */
function page() {
  let box = JSON.stringify(["server", "pane", "chat"]);
  const waiting = [], toasts = [], rewinds = [], drafts = { [box]: "What grows here?" };
  const kept = { "tessera.editing": { [box]: { seq: 7, ts: 1007, before: "" } } };
  const conn = { state: "connected", serverId: "server" };
  const state = { conn, sessions: { chat: { info: { id: "chat" }, loaded: true, entries: [
    message(7, "What grows here?", "IMG_2041.jpg"), message(9, "And here?", "IMG_2050.jpg"), message(11, "These two?", "IMG_2061.jpg", "IMG_2062.jpg")] } } };
  const util = { lsGet: (k, d) => kept[k] ?? d, lsSet: (k, v) => { kept[k] = v; }, plural: String, reducedMotion: () => true, base64Blob: (d) => new Blob([Buffer.from(d, "base64")]) };
  // The message box's memory, as it is in workspace.ts.
  const whole = source("workspace"), cut = whole.slice(whole.indexOf("export type ComposerMemory"), whole.indexOf("export const getDraft"));
  const workspace = { ...run(`import { createStore } from "solid-js/store";\nconst draftIdentity = () => ${JSON.stringify(box)}, isPrivatePane = () => false, privateDrafts = new Set(), drafts = {}, staged = {}, state = { conn: {} }, workspaceServer = () => "server";\n${cut}`, from),
    draftIdentity: () => box, draftsOf: () => [box], focusComposer() {}, getDraft: () => drafts[box] ?? "", setDraft: (_, text) => { drafts[box] = text; }, paneSession: () => state.sessions.chat, paneShowing: () => "pane", openSession() {}, stageAttachments() {} };
  const mods = {
    "./workspace": workspace, "./util": util, "./history": { historyTo: async () => {} }, "./rewind": {}, "./named": { namesOf: () => [] }, "../components/chat/ComposerAt": { keep() {} },
    "./ui": { toast() {}, toastError: (e, words) => toasts.push(`${words}: ${e.message ?? e}`), setRewindDialog() {} },
    "./files": { blobBase64: async (b) => Buffer.from(await b.arrayBuffer()).toString("base64") },
    "./store": { state, api: { rewind: (...of) => { rewinds.push(of); return new Promise(() => {}); } }, beginLocalRewind() {}, onSessionRemoved() {}, onServerReset() {}, call: ({ params }) => new Promise((ok, no) => waiting.push({ params, ok, no })) },
    // (No effects here: a connection that comes back is not part of this.)
    "solid-js": { ...from("solid-js"), createEffect() {}, createRoot: (f) => f(() => {}) }, "solid-js/store": from("solid-js/store"),
  };
  const req = (name) => mods[name] ??= run(source(name.replace("./", "")), req);
  const action = req("./rewindAction"), { editing, setEditing } = req("./editing");
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const files = () => workspace.composerAttachments(box);
  return {
    action, toasts, rewinds, settle, waiting, conn, files, editing: () => editing(box), words: () => drafts[box],
    names: () => files().map((a) => a.name), here: () => files().map((a) => a.data === PHOTO), blocked: () => workspace.attachmentsPreparing(box),
    takeOut: (name) => workspace.setComposerAttachments(box, (all) => all.filter((a) => a.name !== name)),
    put: (name) => workspace.setComposerAttachments(box, [{ id: name, name, kind: "file" }]),
    opened: () => void action.filesAgain("chat", box, editing(box)),
    /** The chat goes on in another tile (workspace.ts `carryDraft`): what stands in its message box gets another name there. */
    moves() {
      const was = box;
      box = JSON.stringify(["server", "other", "chat"]);
      drafts[box] = drafts[was];
      workspace.setComposerAttachments(box, workspace.composerAttachments(was)); workspace.setComposerAttachments(was, []);
      setEditing(box, editing(was)); setEditing(was);
    },
    edit: (seq) => action.editMessage({ sessionId: "chat", seq, paneId: "pane" }),
    async arrives(which = () => true) {
      for (const w of waiting.splice(0)) if (which(w.params.id)) w.ok({ offset: w.params.offset, size: 90_000, data: PHOTO, eof: true }); else waiting.push(w);
      await settle();
    },
    async refused(which = () => true) {
      for (const w of waiting.splice(0)) if (which(w.params.id)) w.no(Object.assign(new Error("this picture is no longer in the chat"), { code: "not_found" })); else waiting.push(w);
      await settle();
    },
  };
}

test("opened anew and waited for: the message's photo is in the box", async () => {
  const p = page();
  p.opened(); await p.settle();
  assert.equal(p.blocked(), true, "it can be sent without its photo");
  await p.arrives();
  assert.deepEqual([p.names(), p.here()], [["IMG_2041.jpg"], [true]]);
  assert.equal(p.blocked(), false);
});
test("the X before the photo is there: the box stays empty", async () => {
  const p = page();
  p.opened(); await p.settle();
  p.action.endEditing("pane");
  assert.equal(p.editing(), undefined);
  assert.deepEqual([p.words(), p.names()], ["", []]);
  await p.arrives();
  assert.deepEqual(p.names(), [], "a photo of the old message came into the empty box");
});
test("the X: a new message can be sent at once", async () => {
  const p = page();
  p.opened(); await p.settle();
  p.action.endEditing("pane");
  assert.equal(p.blocked(), false, "Send is still off, nothing is being changed any more");
});
test("Edit on another message before the photo is there: only that one's photo", async () => {
  const p = page();
  p.opened(); await p.settle();
  const other = p.edit(9);
  await p.settle();
  // The second message's photo comes first, the first one's after it.
  await p.arrives((id) => id.includes(":9.")); await other;
  assert.deepEqual([p.names(), p.here(), p.blocked()], [["IMG_2050.jpg"], [true], false]);
  await p.arrives();
  assert.deepEqual(p.names(), ["IMG_2050.jpg"], "the first message's photo joined the second one's");
});
test("a rewind that only puts files back doesn't wait for a photo", async () => {
  const p = page();
  void p.action.confirmRewind({ sessionId: "chat", seq: 7, paneId: "pane" }, { files: true, conversation: false, fadeFrom: 6 });
  await p.settle();
  assert.equal(p.rewinds.length, 1, `nothing was put back yet, ${p.waiting.length} photo is asked for first`);
});
test("a rewind of the chat has its photos before the messages go, and nothing happens where one can't be asked for", async () => {
  const p = page(), go = () => p.action.confirmRewind({ sessionId: "chat", seq: 11, paneId: "pane" }, { files: false, conversation: true, fadeFrom: 10 });
  const first = go();
  await p.settle();
  for (const { no } of p.waiting.splice(0)) no(Object.assign(new Error("the connection was lost"), { code: "transport" }));
  await assert.rejects(first, /connection was lost/);
  assert.equal(p.rewinds.length, 0);
  void go();
  await p.settle();
  assert.equal(p.rewinds.length, 0);
  // (One that is gone for good is not in the way.)
  await p.arrives((id) => id.endsWith(":0")); await p.refused();
  assert.equal(p.rewinds.length, 1);
});
test("Edit without a connection: the words and the photo are in the box", async () => {
  const p = page();
  p.action.endEditing("pane");
  p.conn.state = "disconnected";
  await p.edit(9);
  assert.deepEqual([p.words(), p.names(), p.toasts], ["And here?", ["IMG_2050.jpg"], []]);
});
test("a photo that is gone: the message can't be sent without it as if nothing was", async () => {
  const p = page();
  p.opened(); await p.settle(); await p.refused();
  assert.ok(p.names().length || p.blocked() || !p.editing(), `Send is on, "Editing" is on, no photo in the box (${p.toasts})`);
});
test("one of two can't come: the other is there, and the place of the first says so, also in the message if it is sent like that", async () => {
  const p = page();
  await p.edit(11); await p.settle();
  await p.refused((id) => id.endsWith(":0")); assert.equal(p.blocked(), true);
  await p.arrives();
  assert.deepEqual([p.names(), p.here(), p.blocked()], [["IMG_2061.jpg", "IMG_2062.jpg"], [false, true], false]);
  const [gone, there] = p.files();
  assert.deepEqual([gone.lost, gone.kind, gone.kept], [true, "file", "[Attached image: IMG_2061.jpg · 88 KB]\n(Couldn't be loaded)"]);
  assert.deepEqual([there.kind, there.kept, there.preview.slice(0, 23)], ["image", undefined, "data:image/jpeg;base64,"]);
});
test("a photo taken out while it is on its way: nobody waits for it any more", async () => {
  const p = page();
  await p.edit(11); await p.settle();
  await p.arrives((id) => id.endsWith(":0"));
  p.takeOut("IMG_2062.jpg");
  assert.equal(p.blocked(), false);
  await p.arrives();
  assert.deepEqual(p.names(), ["IMG_2061.jpg"]);
});
test("the chat goes on in another tile: its photo is there once, and the X brings back what was in the box before", async () => {
  const p = page();
  p.action.endEditing("pane");
  p.put("seeds.csv");
  await p.edit(9); await p.arrives();
  p.moves();
  p.opened(); await p.settle();
  assert.deepEqual([p.names(), p.here(), p.waiting.length], [["IMG_2050.jpg"], [true], 0]);
  p.action.endEditing("pane");
  assert.deepEqual(p.names(), ["seeds.csv"]);
});
