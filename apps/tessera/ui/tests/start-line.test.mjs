// What a person hears of a start that fails: a line that breaks meanwhile, or that never let this device in, is told by
// the connection's own words alone; anything else says that nothing could be synced.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";

/** lib/app.ts with a connection that says what it is told, and a start that ends with `error`. */
async function app(error) {
  const source = fs.readFileSync(new URL("../src/lib/app.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, said = [];
  let status;
  const known = {
    "solid-js": { createSignal: (v) => [() => v, (n) => (v = n)] },
    "./backend": { backend: { kind: "browser", onEvent() {}, onStatus: (f) => (status = f), getConfig: async () => ({ servers: [], active: null }) } },
    "./store": { state: { conn: {} }, setState() {}, bootstrap: async () => { throw error; } },
    "./ui": { toastError: (_, title) => said.push(title), setOfflineLate() {} },
    "./devices": { sayHello: async () => null },
    "./util": { lsGet: (_, or) => or },
  };
  const nothing = new Proxy({}, { get: (_, name) => (name === "then" ? undefined : () => {}) });
  const page = { addEventListener() {} };
  vm.runInThisContext(`(function(exports, require, document, window, requestAnimationFrame) { ${js} })`)(exports, (id) => known[id] ?? nothing, page, page, () => {});
  await exports.startApp();
  return { status, said };
}
const failed = (code) => Object.assign(new Error("no"), { code });

test("a line that breaks during the start is no error of its own", async () => {
  for (const code of ["transport", "not_sent"]) {
    const { status, said } = await app(failed(code));
    // The browser asks before the login's answer. Then the line is gone, or the server says no.
    status({ state: "connecting", serverId: "s", epoch: "1" });
    status({ state: "offline", serverId: "s" });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(said, [], code);
  }
});

test("what the server itself can't do is said", async () => {
  const { status, said } = await app(failed("internal"));
  status({ state: "connected", serverId: "s", epoch: "1" });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(said, ["Could not sync with the server"]);
});
