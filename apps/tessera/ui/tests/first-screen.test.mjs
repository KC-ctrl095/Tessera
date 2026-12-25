// What the first screen must not carry: code only later screens use stays in files that nothing on
// the way to the first screen imports (a dynamic `import()` is a later load). The size budget says
// only that the total fits; this says what went back in. Plain source reading, no build.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const src = fileURLToPath(new URL("../src", import.meta.url));

/** What each later screen keeps to itself. A name here must exist, so a rename can't pass quietly. */
const LATER = {
  "pairing and first setup": ["parsePairLink", "defaultDeviceName", "suggestedName", "onLocalServerStep", "SettleTiles"],
  "web views and boards": ["checkBoardUrl", "normalizeUrl", "toAddress", "urlContent", "fillDraft", "boardOfCall", "pinFrames", "boardCapture", "webPageSrc"],
  notes: ["previewSrc", "findNote", "openLinkedNote", "markReviewed", "noteFileName"],
  "a chat's extras": ["refsForCall", "detailsChildren", "rewindLast", "parseThinking", "messageAttachments", "onOpenSession"],
  "settings and the picture viewer": ["Segmented", "fitSize", "imageFileName"],
};

const sources = [];
const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (/(?<!\.d)\.tsx?$/.test(name)) sources.push(path); } };
walk(src);

const fileAt = base => [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(p => existsSync(p) && statSync(p).isFile());

/** The files a file imports at run time before it can run itself (type-only imports don't count). */
function staticImports(path) {
  const js = ts.transpileModule(readFileSync(path, "utf8"), { fileName: path, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve } }).outputText;
  const tree = ts.createSourceFile("out.jsx", js, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JSX);
  return tree.statements
    .filter(s => (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) && s.moduleSpecifier)
    .map(s => s.moduleSpecifier.text)
    .filter(spec => spec.startsWith("."))
    .map(spec => fileAt(resolve(dirname(path), spec)))
    .filter(found => found && /\.tsx?$/.test(found));
}

/** Everything the first screen loads: from the entry, and the paired browser's encryption. */
function firstScreen() {
  const seen = new Set();
  const queue = [join(src, "main.tsx"), join(src, "lib/e2e.ts")];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    queue.push(...staticImports(path));
  }
  return seen;
}

test("the first screen leaves later screens' code to the files they load", () => {
  const first = firstScreen();
  assert.ok(first.has(join(src, "App.tsx")) && first.has(join(src, "lib/store.ts")), "the walk reaches the app");
  const code = new Map(sources.map(path => [path, readFileSync(path, "utf8")]));
  const carried = [];
  for (const [screen, names] of Object.entries(LATER)) {
    for (const name of names) {
      const declares = new RegExp(`^(?:export )?(?:(?:async )?function|const|let) ${name}\\b`, "m");
      const homes = [...code].filter(([, text]) => declares.test(text)).map(([path]) => path);
      assert.ok(homes.length, `${name} (${screen}) is declared somewhere`);
      for (const home of homes) if (first.has(home)) carried.push(`${name} (${screen}) is in ${relative(src, home)}, which the first screen loads`);
    }
  }
  assert.deepEqual(carried, []);
});
