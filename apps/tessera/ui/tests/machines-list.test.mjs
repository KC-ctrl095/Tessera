// When src/lib/machines.ts asks for the list of computers, by whose names cards call them: once something names one, and
// again over a new line.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/lib/machines.ts", import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function start() {
  const asked = [], out = {};
  const mods = {
    "solid-js": require("solid-js"),
    "./backend": { backend: { call: ({ method }) => new Promise((resolve, reject) => asked.push({ method, resolve, reject })) } },
    "./util": { truncate: (s) => s, tryParseJson: JSON.parse },
  };
  vm.runInThisContext(`(function(exports, require) { ${code} \n})`)(out, (id) => mods[id]);
  return { ...out, asked };
}
const turn = () => new Promise((r) => setImmediate(r));
const LIST = [{ id: "m_1", name: "Desktop", connected: true }];

test("the line breaks while the first list is on its way: the new line asks for it again", async () => {
  const m = start();
  m.ensureMachines(); // (a card that shows a command on a computer)
  assert.equal(m.asked.length, 1);
  m.asked[0].reject(Object.assign(new Error("Connection lost"), { code: "transport" }));
  await turn();
  m.machinesChanged(); // (all lists come again over the new line, `everything` in lib/store.ts)
  assert.equal(m.asked.length, 2, "or the card goes on showing the computer's number");
  m.asked[1].resolve(LIST);
  await turn();
  assert.equal(m.machineName("m_1"), "Desktop");
});

test("a list that was there before is asked for again, also when that failed once", async () => {
  const m = start();
  m.ensureMachines();
  m.asked[0].resolve(LIST);
  await turn();
  m.machinesChanged();
  m.asked[1].reject(new Error("Connection lost"));
  await turn();
  m.machinesChanged();
  assert.equal(m.asked.length, 3);
});

test("a page that never named a computer asks for none", async () => {
  const m = start();
  m.machinesChanged();
  m.machinesChanged(true);
  await turn();
  assert.equal(m.asked.length, 0);
});
