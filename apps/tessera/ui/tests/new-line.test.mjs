// The first questions of a new line get no answer in two minutes, and the line stands: src/lib/app.ts opens another one. The
// browser's own transport says that in its words, the apps' in others (crates/client/src/lib.rs, `unanswered`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const js = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

/** What app.ts does with this answer to its first questions. */
function does(thrown) {
  const from = /export class RpcError[\s\S]+?\n}\n/.exec(read("src/lib/transport.ts"))[0], rule = /bootstrap\(\)\.catch\((.+)\);\n/.exec(read("src/lib/app.ts"))[1], did = [];
  new Function("retryNow", "toastError", "thrown", js(`${from.replace("export ", "")}; const rule = ${rule}; rule(RpcError.from(thrown));`))(async () => did.push("a new line"), () => did.push("an error on the screen"), thrown);
  return did;
}
const words = (what) => { const text = read("../../../crates/client/src/lib.rs"), [, said] = new RegExp(`Err\\(unanswered\\("(${what}[^"]*)"\\)\\)`).exec(text); return { code: "internal", reason: "connection", message: said }; };

test("no answer in two minutes, and the line stands: a new line, in a browser and in the apps", () => {
  assert.deepEqual(does({ code: "transport", message: "Request timed out" }), ["a new line"]);
  assert.deepEqual(does(words("request timed out")), ["a new line"], "in the apps");
});
test("that the line is gone, the connection's own words say", () => {
  assert.deepEqual(does({ code: "transport", message: "Connection lost" }), []);
  assert.deepEqual(does(words("connection lost")), [], "in the apps");
});
