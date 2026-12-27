// The start page: its first picture (index.html) and what the build makes of it (build/start-page.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { startPage } from "../build/start-page.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const source = read("index.html"), tokens = read("src/styles/tokens.css");
const chunk = (fileName, modules, imports = []) => ({ type: "chunk", fileName: `assets/${fileName}`, moduleIds: modules, imports: imports.map((name) => `assets/${name}`) });
const files = [
  chunk("libs-1.js", ["/a/node_modules/solid-js/dist/solid.js"]),
  chunk("app-1.js", ["C:\\a\\src\\App.tsx", "C:\\a\\src\\main.tsx"], ["libs-1.js"]),
  chunk("e2e-1.js", ["/a/src/lib/e2e.ts"], ["app-1.js", "libs-1.js"]),
  chunk("core-1.js", ["/a/node_modules/@tauri-apps/api/core.js"]),
  chunk("event-1.js", ["/a/node_modules/@tauri-apps/api/event.js"], ["core-1.js"]),
  chunk("pair-1.js", ["/a/src/components/Onboarding.tsx"], ["app-1.js", "field-1.js"]),
  chunk("field-1.js", ["/a/src/lib/fieldInView.ts"], ["libs-1.js"]),
  { type: "asset", fileName: "assets/hanken-grotesk-latin-wght-normal-Ab_1.woff2" },
  { type: "asset", fileName: "assets/hanken-grotesk-latin-ext-wght-normal-Ab_1.woff2" },
];
// As Vite hands it over: a script for each file of the start, a file after the ones it needs, and the styles last.
const script = (file) => `<script type="module" crossorigin src="./assets/${file}"></script>`;
const emitted = (scripts = script("libs-1.js") + script("app-1.js")) => source.replace(/ *<script type="module" src="\/src\/main\.tsx"><\/script>\n/, "")
  .replace("  </head>", `${scripts}<link rel="stylesheet" crossorigin href="./assets/app-1.css"></head>`);
const page = (html = emitted(), bundle = files) => startPage().transformIndexHtml.handler(html, { bundle: Object.fromEntries(bundle.map((file) => [file.fileName, file])) });

test("the page's first picture is the app's own: its mark, grout and ink, in both themes", () => {
  const mark = (code) => code.match(/<path d="([^"]+)"/)[1];
  const logo = read("src/components/icons.tsx").match(/export function Logo[\s\S]+?<\/svg>/)[0];
  const first = source.match(/<div id="first">.*?<\/div>/)[0];
  assert.equal(mark(first), mark(logo));
  assert.equal(first.match(/viewBox="[^"]+"/)[0], logo.match(/viewBox="[^"]+"/)[0]);
  assert.match(read("src/App.tsx"), /<div class="splash"><Logo size=\{48\} \/>/);
  assert.match(first, /width="48" height="48"/);
  const token = (name, css) => css.match(new RegExp(`--${name}: (#\\w+);`))[1];
  const [dark, light] = tokens.split('[data-theme="light"] {');
  for (const [css, ground, ink] of [[dark, /html \{ background: (#\w+); \}/, /#first \{[^}]*fill: (#\w+); \}/], [light, /html\[data-theme="light"\] \{ background: (#\w+); \}/, /\[data-theme="light"\] #first \{[^}]*fill: (#\w+); \}/]]) {
    assert.equal(source.match(ground)[1], token("grout", css));
    assert.equal(source.match(ink)[1], token("text", css));
  }
});

test("the app is the page's one script, its libraries come beside it, and the styles hold nothing back", () => {
  const html = page();
  assert.deepEqual(html.match(/<script [^>]*src="[^"]+"/g), ['<script type="module" crossorigin src="./assets/app-1.js"']);
  assert.match(html, /<link rel="modulepreload" crossorigin href="\.\/assets\/libs-1\.js">/);
  // (The app sets them to work: main.tsx looks for just this.)
  assert.match(html, /<link rel="stylesheet" media="not all" fetchpriority="high" crossorigin href="\.\/assets\/app-1\.css">/);
  assert.match(read("src/main.tsx"), /'link\[rel="stylesheet"\]\[media="not all"\]'/);
});

test("the app starts once, with its styles or without them", async () => {
  const code = ts.transpileModule(read("src/main.tsx"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText;
  /** src/main.tsx itself, in a page with this sheet that then hears these words about it: how often the app was drawn by then. */
  const drawn = async (sheet, ...words) => {
    const link = Object.assign(new EventTarget(), { media: "not all", sheet }), times = [];
    let n = 0;
    const document = { getElementById: () => ({ replaceChildren() {} }), querySelector: (what) => (/not all/.test(what) ? link : null) };
    new Function("require", "exports", "document", "React", code)((name) => (name === "solid-js/web" ? { render: () => n++ } : { lazy() {}, fileWindowToken() {} }), {}, document, {});
    for (const word of [null, ...words]) {
      if (word) link[`on${word}`]?.(), link.dispatchEvent(new Event(word));
      await new Promise((done) => setTimeout(done));
      times.push(n);
    }
    assert.equal(link.media, n ? "all" : "not all", "they apply with the app, not before");
    return times;
  };
  assert.deepEqual(await drawn({}), [1], "the styles were there first");
  assert.deepEqual(await drawn(null, "load"), [0, 1]);
  assert.deepEqual(await drawn(null, "error"), [0, 1]);
  assert.deepEqual(await drawn(null, "error", "load"), [0, 1, 1], "lost, and there after all once they are switched on (Firefox)");
});

/** What the page's own scripts ask for, run in a page of `place`. */
function asked(html, { path = "/web/", search = "", kept = {}, shell } = {}) {
  const links = [], dataset = {};
  const document = { documentElement: { dataset }, createElement: () => ({}), head: { append: (link) => links.push(link) }, querySelector: () => ({ setAttribute() {} }) };
  const code = [...html.matchAll(/<script>([\s\S]+?)<\/script>/g)].map((m) => m[1]).join("\n");
  new Function("window", "document", "location", "localStorage", "matchMedia", "addEventListener", "setTimeout", code)({ __TAURI_INTERNALS__: shell }, document, { pathname: path, search }, { getItem: (key) => kept[key] ?? null }, () => ({ matches: false }), () => {}, () => {});
  return { links, names: links.map((link) => link.href.replace("./assets/", "")), file: "file" in dataset };
}

test("what always follows is asked for with the page: for a paired browser, one that has yet to pair, and the apps", () => {
  const html = page(), font = "hanken-grotesk-latin-wght-normal-Ab_1.woff2";
  assert.deepEqual(asked(html, { kept: { "tessera.web": "{}" } }).names, [font, "e2e-1.js"]);
  assert.deepEqual(asked(html).names, [font, "pair-1.js", "field-1.js"], "all it needs to run, without what the page has");
  assert.deepEqual(asked(html, { path: "/", shell: {} }).names, [font, "core-1.js", "event-1.js"]);
  assert.deepEqual(asked(html, { path: "/", kept: { "tessera.web": "{}" } }).names, [], "another address of the server knows nothing of it");
  const [letters, code] = asked(html, { kept: { "tessera.web": "{}" } }).links;
  assert.deepEqual({ ...letters, href: "" }, { rel: "preload", as: "font", type: "font/woff2", crossOrigin: "", href: "" });
  assert.deepEqual({ ...code, href: "" }, { rel: "modulepreload", crossOrigin: "", href: "" });
  assert.deepEqual(asked(source, { kept: { "tessera.web": "{}" } }).names, [], "nothing while developing");
});

test("a file's own window has no picture of the app and asks for nothing of it", () => {
  for (const place of [{ search: "?view=abcdefgh", kept: { "tessera.web": "{}" } }, { path: "/", shell: { metadata: { currentWindow: { label: "file-3" } } } }]) {
    assert.deepEqual([asked(page(), place).names, asked(page(), place).file], [[], true]);
  }
  assert.equal(asked(page(), { path: "/", shell: { metadata: { currentWindow: { label: "main" } } } }).file, false);
  assert.match(source, /\[data-file\] #first \{ display: none; \}/);
});

test("the page and the app agree on which address is a file's own window", () => {
  const code = ts.transpileModule(read("src/lib/fileWindow.ts"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const app = (search) => { const module = {}; new Function("exports", "window", "location", code)(module, {}, { search }); return module.fileWindowToken() !== null; };
  for (const [search, file] of [["?view=abcdefgh", true], ["?a=1&view=0123456789abcdef&b=2", true], ["", false], ["?view=", false], ["?view=list", false], ["?view=Some-Thing", false], ["?view=abcdefgh-1", false], [`?view=${"a".repeat(41)}`, false], ["?review=abcdefgh", false]]) {
    assert.deepEqual([asked(page(), { search }).file, app(search)], [file, file], search);
  }
});

test("when a file of the app doesn't come, or for long, the page says so and offers to try again, until the app draws", () => {
  const code = page().match(/<script>([\s\S]+?)<\/script>/)[1];
  const place = () => {
    const hears = {}, waits = [], said = [], reloads = [];
    let first = { style: {}, querySelector: () => said.find((e) => e.onclick), append: (...all) => said.push(...all) };
    const document = { documentElement: { dataset: {} }, createElement: () => ({}), querySelector: () => ({ setAttribute() {} }), getElementById: () => first };
    new Function("window", "document", "location", "localStorage", "matchMedia", "addEventListener", "setTimeout", code)({}, document, { search: "", reload: () => reloads.push(1) }, { getItem: () => null }, () => ({}), (what, f, early) => (hears[what] = early && f), (f, ms, ...all) => waits.push([ms, () => f(...all)]));
    return { fails: (tagName) => hears.error({ target: { tagName } }), late: () => waits[0][1](), ms: waits[0][0], said, reloads, draw: () => (first = null) };
  };
  const lost = place();
  lost.fails("LINK"), lost.fails(undefined);
  assert.deepEqual(lost.said, [], "only the script is all of it");
  lost.fails("SCRIPT"), lost.late();
  assert.deepEqual([lost.said.length, lost.said[0], lost.said[1].textContent], [2, "Tessera couldn't be loaded.", "Try again"], "said once");
  lost.said[1].onclick();
  assert.equal(lost.reloads.length, 1);
  const slow = place();
  slow.late();
  assert.ok(slow.ms >= 10_000 && slow.said.length === 2);
  const good = place();
  good.draw(), good.late();
  assert.deepEqual(good.said, [], "nothing once the app has drawn");
});

test("a page that isn't as expected isn't built", () => {
  assert.throws(() => page(emitted(script("libs-1.js"))), /one script/);
  assert.throws(() => page(emitted(`${script("app-1.js")}<script defer src="./more.js"></script>`)), /one script/);
  assert.throws(() => page(emitted(), files.filter((file) => !/app-1/.test(file.fileName))), /main\.tsx in one file, found 0/);
  assert.throws(() => page(emitted(), [...files, { ...files[1], fileName: "assets/twice.js" }]), /main\.tsx in one file, found 2/);
  assert.throws(() => page(emitted().replace('<link rel="stylesheet"', '<link rel="stylesheet" href="./more.css"><link rel="stylesheet"')), /has changed/);
  assert.throws(() => page(emitted().replace("var early = {};", "")), /has changed/);
});
