// Of which messages the app tells the server while they are written (src/components/chat/ComposerKeys.ts `writes`), against
// stand-ins for the store and the tiles. What of it a person sees: tests/e2e/get-ready.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const file = new URL("../src/components/chat/ComposerKeys.ts", import.meta.url);
const ast = ts.createSourceFile("ComposerKeys.ts", readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
const taken = (name) => ast.statements.find((s) => s.declarationList?.declarations.some((d) => d.name.text === name)).getText(ast);
const code = ts.transpileModule(`${taken("told")}\n${taken("writes")}`.replaceAll("export ", ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;

const MINUTE = 60_000;
/** An app with one tile, as on a phone. */
function app() {
  const asked = [], at = { now: 1_000_000, tile: 0, connection: 1, model: "opus" };
  const state = { server: { gets_ready: true }, providers: [{ id: "claude-code", kind: "claude_code" }] };
  const workspace = { panes: { tile: { content: { type: "chat", sessionId: null } } } };
  const paneSettings = () => ({ model: { provider: "claude-code", model: at.model }, thinking: "high", permission: "default", cwd: "", fast: false, daybreak: false, subagents: true });
  const names = ["state", "workspace", "paneSettings", "isPrivatePane", "isBusy", "call", "Date", "paneReplacement", "connectionGeneration"];
  const writes = new Function(...names, `${code}\nreturn writes;`)(
    state, workspace, paneSettings, () => false, () => false, (r) => (asked.push(r.method), Promise.resolve(null)), { now: () => at.now }, () => at.tile, () => at.connection);
  return { asked, at, writes, shows: (content) => { at.tile++; workspace.panes.tile.content = content; } };
}
const chat = (id, seq) => ({ info: { id, private: false }, entries: [{ seq }] });

test("each new chat of a tile has its own", () => {
  const a = app();
  a.writes("tile");
  a.writes("tile");
  assert.deepEqual(a.asked, ["get_new_chat_ready"]);
  // It is sent, answered, and the person begins another new chat there, two minutes later.
  a.shows({ type: "chat", sessionId: "one" });
  a.at.now += 2 * MINUTE;
  a.shows({ type: "chat", sessionId: null });
  a.writes("tile");
  assert.deepEqual(a.asked, ["get_new_chat_ready", "get_new_chat_ready"]);
});

test("each message of a chat has its own, and a long one is told of again", () => {
  const a = app();
  a.shows({ type: "chat", sessionId: "one" });
  a.writes("tile", chat("one", 4));
  a.at.now += 2 * MINUTE;
  a.writes("tile", chat("one", 4));
  assert.equal(a.asked.length, 1);
  a.writes("tile", chat("one", 8));
  assert.equal(a.asked.length, 2);
  a.at.now += 5 * MINUTE;
  a.writes("tile", chat("one", 8));
  assert.deepEqual(a.asked, ["get_ready", "get_ready", "get_ready"]);
});

test("a chat that is still loading is no new one", () => {
  const a = app();
  a.shows({ type: "chat", sessionId: "one" });
  a.writes("tile");
  assert.deepEqual(a.asked, []);
  // It is there by the next letter.
  a.writes("tile", chat("one", 4));
  assert.deepEqual(a.asked, ["get_ready"]);
});

test("a server that was started anew is told again", () => {
  const a = app();
  a.writes("tile");
  a.at.connection++;
  a.writes("tile");
  assert.equal(a.asked.length, 2);
});

test("another choice alone says it only where someone writes", () => {
  const a = app();
  a.writes("tile", undefined, true);
  assert.deepEqual(a.asked, [], "nobody has written anything");
  a.writes("tile");
  a.at.model = "sonnet";
  a.writes("tile", undefined, true);
  assert.equal(a.asked.length, 2);
  a.writes("tile");
  assert.equal(a.asked.length, 2, "the next letter has nothing to add");
  // It is sent, and the next new chat of this tile is set to something else before anything is written.
  a.shows({ type: "chat", sessionId: "one" });
  a.shows({ type: "chat", sessionId: null });
  a.at.model = "opus";
  a.writes("tile", undefined, true);
  assert.equal(a.asked.length, 2, "nobody has written anything there");
  a.writes("tile");
  assert.equal(a.asked.length, 3);
});
