// The launch benchmark (scripts/launch-perf.sh) sets measuring points into copies of the app's source. Nobody builds it
// day by day, and twice the source had moved on under it: here every point is looked for in the source of today.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { probes } from "../dev/build-launch-perf.mjs";

const path = (name) => fileURLToPath(new URL(`../src/lib/${name}`, import.meta.url));
const errors = (code) => ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).diagnostics.map((d) => d.messageText);

// What each file tells the benchmark, and how often it does.
const POINTS = {
  "transport.ts": { sent: 1, received: 1 },
  "e2e.ts": { decrypt: 1 },
  "store.ts": { snapshot: 2, installed: 1 },
};

test("the launch benchmark's measuring points match the source of today", () => {
  for (const [name, points] of Object.entries(POINTS)) {
    const source = readFileSync(path(name), "utf8");
    const { code } = probes(source, path(name));
    assert.doesNotMatch(source, /__launch/, `${name}: none of it is in the app itself`);
    const found = [...code.matchAll(/globalThis\.__launch\?\.(\w+)\(/g)].map((m) => m[1]);
    assert.deepEqual(Object.fromEntries([...new Set(found)].sort().map((p) => [p, found.filter((f) => f === p).length])), Object.fromEntries(Object.entries(points).sort()), name);
    assert.deepEqual(errors(code), [], `${name} is still TypeScript`);
  }
});

test("what the benchmark calls by name is there to be handed out", () => {
  const handed = { "backend.ts": "__launchBackend", "workspace.ts": "__launchWorkspace", "store.ts": "__launchStore" };
  for (const [name, global] of Object.entries(handed)) {
    const { code } = probes(readFileSync(path(name), "utf8"), path(name));
    const list = code.match(new RegExp(`globalThis\\.${global} = \\{?([\\w, ]+)\\}?;`))[1].split(",").map((n) => n.trim());
    for (const known of list) assert.match(code, new RegExp(`(?:const|let|function) (?:\\[|\\{)?[^=(]*\\b${known}\\b|import [^;]*\\b${known}\\b`), `${known} in ${name}`);
  }
});

test("a measuring point that no longer matches says so", () => {
  assert.throws(() => probes("nothing of it", path("transport.ts")), /no longer matches/);
  assert.equal(probes("anything", path("other.ts")), null);
});
