import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";

// Exercise the real renderer with a sanitizer that refuses to return a fragment.
// The real sanitizer's DOM output is tested in e2e/markdown-sanitize.mjs.
test("markdown shows nothing when the sanitizer returns no fragment", async (t) => {
  const source = new URL("../src/lib/markdown.ts", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "dompurify" && context.parentURL === source.href) {
        return { shortCircuit: true, url: "data:text/javascript,export default {addHook() {}, sanitize() { return null; }}" };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === source.href) return {
        shortCircuit: true, format: "module",
        source: ts.transpileModule(readFileSync(source, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText,
      };
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const empty = { childNodes: [] };
  const doc = {
    createDocumentFragment: () => empty,
    createElement: () => ({
      innerHTML: "",
      append(fragment) { assert.equal(fragment, empty); },
    }),
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  t.after(() => { delete globalThis.document; });
  const { renderMarkdown } = await import(source.href);
  assert.equal(renderMarkdown("**This must not be shown**"), "");
});
