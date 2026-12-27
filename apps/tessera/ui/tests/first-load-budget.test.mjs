// Offline: final HTML/file fixtures, no browser, network or user state.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { emittedFirstLoad, emittedLaunchPaths, emittedStyles, firstLoadBudget } from "../build/first-load-budget.mjs";
import { startupCallsites, startupSource, validateStartupCalls } from '../build/startup-audit.mjs';
import { STARTUP_EDGES } from '../build/startup-edges.mjs';

const fixture = JSON.parse(readFileSync(new URL("./fixtures/first-load-budget.json", import.meta.url), "utf8"));
fixture.chunks.find(chunk => chunk.fileName === "soon.js").moduleIds = Object.entries(STARTUP_EDGES).filter(([, edge]) => edge.file).map(([source]) => `/fixture/${source}`);
const context = { error: message => { throw new Error(message); } };
const temporary = fn => {
  const directory = mkdtempSync(join(tmpdir(), "tessera-first-load-"));
  const bundle = Object.fromEntries([
    ...fixture.chunks.map(chunk => [chunk.fileName, { type: "chunk", ...structuredClone(chunk) }]),
    ...fixture.assets.map(asset => [asset.fileName, { type: "asset", ...asset }]),
  ]);
  writeFileSync(join(directory, "index.html"), fixture.html);
  for (const chunk of fixture.chunks) writeFileSync(join(directory, chunk.fileName), chunk.written);
  for (const asset of fixture.assets) writeFileSync(join(directory, asset.fileName), asset.source.repeat(1000));
  try { return fn(directory, bundle); } finally { rmSync(directory, { recursive: true, force: true }); }
};
const files = result => result.files.map(file => file.fileName);
const { static: { KiB: STATIC }, paired: { KiB: PAIRED } } = fixture.budgets;
// The start of a paired browser here: five files of the page, two of the encryption, two that follow.
const limits = ({ KiB = STATIC, paired = PAIRED, files = [5, 7, 9] } = {}) => ({ static: { KiB, files: files[0] }, paired: { KiB: paired, files: files[1] }, settled: { KiB: 5000, files: files[2] }, styles: { KiB: 16 } });
const guard = (directory, bundle, changed) => firstLoadBudget(limits(changed)).writeBundle.handler.call(context, { dir: directory }, bundle);

test("each limit stands close above what was measured", () => {
  for (const mode of ["static", "paired", "settled"]) {
    const { KiB, measured, files } = fixture.budgets[mode];
    assert.ok(KiB * 1024 >= measured && KiB * 1024 < measured * 1.01, mode);
    assert.ok(files > 0, mode);
  }
  const { KiB, measured } = fixture.budgets.styles;
  assert.ok(KiB * 1024 >= measured && KiB * 1024 < measured * 1.01, "styles");
  assert.match(fixture.budgets.reason, /lib\/e2e.*before a chat/);
});
test("emitted HTML seeds scripts, preloads, inline JS and a JS asset; cycles/shared imports count once", () => temporary((directory, bundle) => {
  const measured = emittedFirstLoad(bundle, directory);
  assert.deepEqual(files(measured), fixture.expected);
  assert.equal(measured.bytes, measured.files.reduce((n, f) => n + (f.fileName.includes('#') ? Buffer.byteLength("var theme='é';") : statSync(join(directory, f.fileName)).size), 0));
  assert.ok(!files(measured).some(name => /lazy|\.css|\.map/.test(name)));
  bundle["unrequested.js"] = { type: "chunk", fileName: "unrequested.js", isEntry: true };
  assert.deepEqual(files(emittedFirstLoad(bundle, directory)), fixture.expected, "unrequested Rollup entry flags do not seed the page");
  assert.notEqual(measured.bytes, fixture.chunks.filter(c => fixture.expected.includes(c.fileName)).reduce((n, c) => n + Buffer.byteLength(c.code), 0));
}));

test("a modulepreload of an otherwise dynamic chunk increases the gated set", () => temporary((directory, bundle) => {
  const before = emittedFirstLoad(bundle, directory);
  writeFileSync(join(directory, "index.html"), fixture.html + "<link rel='modulepreload' href='./lazy.js'>");
  const after = emittedFirstLoad(bundle, directory);
  assert.ok(files(after).includes("lazy-only.js"));
  assert.equal(after.bytes - before.bytes, statSync(join(directory, "lazy.js")).size + statSync(join(directory, "lazy-only.js")).size);
}));

test("exactly the limit passes, one final byte over fails with tiny pre-hook source", () => temporary((directory, bundle) => {
  const initial = emittedFirstLoad(bundle, directory).bytes;
  const main = statSync(join(directory, "main.js")).size;
  writeFileSync(join(directory, "main.js"), " ".repeat(STATIC * 1024 - initial + main));
  assert.doesNotThrow(() => guard(directory, bundle, { paired: 1000 }));
  writeFileSync(join(directory, "main.js"), " ".repeat(STATIC * 1024 - initial + main + 1));
  assert.throws(() => guard(directory, bundle, { paired: 1000 }), new RegExp(`${STATIC * 1024 + 1} emitted bytes; budget ${STATIC} KiB`));
  assert.equal(bundle["main.js"].code, "x");
  const plugin = firstLoadBudget(limits());
  assert.equal(plugin.writeBundle.order, "post");
  assert.equal(plugin.writeBundle.sequential, true);
}));

test("the page's style sheets have a limit of their own", () => temporary((directory, bundle) => {
  assert.deepEqual(emittedStyles(directory), { files: [{ fileName: "app.css", bytes: 16_000 }], bytes: 16_000 });
  writeFileSync(join(directory, "app.css"), " ".repeat(16 * 1024));
  assert.doesNotThrow(() => guard(directory, bundle));
  writeFileSync(join(directory, "app.css"), " ".repeat(16 * 1024 + 1));
  assert.throws(() => guard(directory, bundle), /style sheets of the page: .*16385 emitted bytes; budget 16 KiB/);
  writeFileSync(join(directory, "index.html"), `${fixture.html}<link rel='stylesheet' href='./gone.css'>`);
  assert.throws(() => guard(directory, bundle), { code: "ENOENT" });
  const { styles, ...without } = limits();
  assert.throws(() => firstLoadBudget(without).writeBundle.handler.call(context, { dir: directory }, bundle), /Missing style sheet budget/);
}));

test("more files than a start may ask for fail although their bytes fit", () => temporary((directory, bundle) => {
  assert.doesNotThrow(() => guard(directory, bundle));
  assert.throws(() => guard(directory, bundle, { files: [4, 7, 9] }), new RegExp(`static first-load JavaScript: .* in 5 files .*budget ${STATIC} KiB in 4 files`));
  assert.throws(() => guard(directory, bundle, { files: [5, 6, 9] }), new RegExp(`paired first-load JavaScript: .* in 7 files .*budget ${PAIRED} KiB in 6 files`));
  assert.throws(() => guard(directory, bundle, { files: [5, 7, 8] }), /settled first-load JavaScript: .* in 9 files .*in 8 files\): crypto-helper\.js, crypto\.js, .*soon-too\.js, soon\.js, worker\.js/, "it names them");
  for (const mode of ["static", "paired", "settled"]) assert.throws(() => firstLoadBudget({ ...limits(), [mode]: { KiB: 1 } }).writeBundle.handler.call(context, { dir: directory }, bundle), new RegExp(`Missing ${mode}`));
}));

test("a part loaded on first use that no list names is refused with its name, and with the place to name it", () => temporary((directory, bundle) => {
  bundle["new.js"] = { type: "chunk", fileName: "new.js", isDynamicEntry: true, moduleIds: ["/fixture/src/components/New.tsx"], imports: [], code: "x" };
  bundle["main.js"].dynamicImports.push("new.js");
  writeFileSync(join(directory, "new.js"), "// opens with a press");
  writeFileSync(join(directory, "main.js"), `${fixture.chunks[0].written}const New = lazy(() => import('./new.js'));`);
  assert.throws(() => guard(directory, bundle), /static first-load JavaScript: .* in 6 files .*, new\.js, .*nothing says when it is wanted: new\.js \(asked for by main\.js\)[,.] .*build\/startup-calls\.mjs and build\/startup-edges\.mjs/);
  assert.deepEqual(files(emittedLaunchPaths(bundle, directory).static).filter(name => !fixture.expected.includes(name)), ["new.js"]);
}));

test("what the app fetches by itself counts with all it needs to run, not with what it may fetch later", () => temporary((directory, bundle) => {
  const { paired, settled } = emittedLaunchPaths(bundle, directory);
  assert.deepEqual(files(settled).filter(name => !files(paired).includes(name)), ["soon-too.js", "soon.js"]);
  // The bundler's helper once lay in the file of a big library: whoever needed it fetched all of that.
  bundle["soon.js"].imports.push("lazy.js");
  assert.ok(files(emittedLaunchPaths(bundle, directory).settled).includes("lazy-only.js"));
  assert.throws(() => guard(directory, bundle), /settled first-load JavaScript: .* in 11 files/);
}));

/** What the app fetches by itself and `settled` leaves out, each for its reason. */
const LEFT_OUT = {
  "src/lib/highlight.ts": "the library that colours code, before the first block is read",
  "src/components/board/AssistTile.tsx": "only where tiles stand side by side",
  "src/components/MosaicOverview.tsx": "only where they don't",
  "src/avatars/portrait.ts": "only with bots",
  "src/components/notes/NoteTile.tsx": "only with notes",
  "src/components/chat/FileCard.tsx": "only with notes",
  "src/components/chat/Subagents.tsx": "only with helpers",
};
test("whatever the app fetches by itself a moment later counts, or is left out for a reason", async () => {
  const ui = fileURLToPath(new URL("..", import.meta.url));
  const find = async (specifier, importer) => {
    const base = resolve(dirname(importer), specifier);
    return { id: specifier.startsWith(".") ? [base, `${base}.ts`, `${base}.tsx`].find(path => existsSync(path) && statSync(path).isFile()) : specifier };
  };
  const read = path => startupSource(readFileSync(path, "utf8"), path, find);
  const parts = new Set();
  for (const user of readdirSync(join(ui, "src"), { recursive: true }).filter(name => /\.tsx?$/.test(name)).map(name => join(ui, "src", name))) {
    const calls = readFileSync(user, "utf8").split("\n").filter(line => /(?<!function )\bpreloadSoon\(/.test(line));
    if (!calls.length) continue;
    const own = await read(user);
    for (const line of calls) {
      const asked = own.edges.filter(edge => line.includes(`import("${edge.specifier}")`));
      for (const name of new Set(line.match(/[A-Za-z_$][\w$]*/g))) {
        asked.push(...own.edges.filter(edge => edge.loaders.includes(name)));
        const { target, imported } = own.bindings[name] ?? {};
        if (target?.startsWith(ui)) asked.push(...(await read(target)).edges.filter(edge => edge.loaders.includes(imported)));
      }
      assert.ok(asked.length, `which part is it? ${line.trim()}`);
      for (const edge of asked) parts.add(edge.target.slice(ui.length));
    }
  }
  const counted = Object.entries(STARTUP_EDGES).filter(([, edge]) => edge.file).map(([source]) => source);
  assert.deepEqual([...parts].filter(part => !counted.includes(part)).sort(), Object.keys(LEFT_OUT).sort());
  assert.deepEqual(counted.filter(part => !parts.has(part)), [], "and nothing counts that isn't fetched");
});

test("an address known only when it runs is allowed for the two modules that repair a part, one each, wherever they travel", () => temporary((directory, bundle) => {
  const main = bundle["main.js"], code = fixture.chunks[0].written;
  const wrote = (n) => writeFileSync(join(directory, "main.js"), code + "import(address);".repeat(n));
  wrote(1);
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted JavaScript dependency in main\.js/);
  main.moduleIds = ["/fixture/src/main.tsx", "/fixture/src/lib/retryImport.ts"];
  assert.doesNotThrow(() => emittedFirstLoad(bundle, directory));
  wrote(2);
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted JavaScript dependency in main\.js/);
  main.moduleIds.push("/fixture/src/lib/chunkRecovery.ts");
  assert.doesNotThrow(() => emittedFirstLoad(bundle, directory));
  wrote(3);
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted JavaScript dependency in main\.js/);
}));

test("encrypted startup includes e2e, all its pre-chat imports, and fails its own cap while static passes", () => temporary((directory, bundle) => {
  const paths = emittedLaunchPaths(bundle, directory);
  assert.deepEqual(files(paths.paired), [...fixture.expected, 'crypto.js', 'crypto-helper.js'].sort((a,b) => a.localeCompare(b)));
  assert.ok(paths.onboarding.bytes > paths.static.bytes && paths.fileWindowShell.bytes > paths.static.bytes);
  const encrypted = statSync(join(directory, "crypto.js")).size;
  writeFileSync(join(directory, "crypto.js"), " ".repeat(PAIRED * 1024 - paths.paired.bytes + encrypted + 1));
  assert.throws(() => guard(directory, bundle), new RegExp(`paired.*${PAIRED * 1024 + 1} emitted bytes; budget ${PAIRED} KiB`));
}));

test("unknown/missing HTML scripts and external imports fail closed", () => temporary((directory, bundle) => {
  for (const addition of ["<script src='./missing.js'></script>", "<link rel='modulepreload' href='./missing.js'>", "<script src='https://foreign.invalid/app.js'></script>", "<body onload='import(\"./hidden.js\")'>", "<a href='javascript:run()'>", "<base href='/other/'>", "<script src='./app.css'></script>", "<script type='importmap'>{}</script>"]) {
    writeFileSync(join(directory, "index.html"), fixture.html + addition);
    assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted/);
  }
  writeFileSync(join(directory, "index.html"), fixture.html);
  for (const dependency of ['missing.js', 'https://foreign.invalid/app.js']) {
    bundle['main.js'].imports = [dependency];
    assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted/);
  }
}));

test("post-hook imports not in chunk metadata and JS-asset dependencies cannot disappear", () => temporary((directory, bundle) => {
  writeFileSync(join(directory, "main.js"), "import './missing-late.js';");
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted.*missing-late/);
  writeFileSync(join(directory, "main.js"), fixture.chunks[0].written);
  writeFileSync(join(directory, "worker.js"), "import './lazy-only.js';");
  assert.ok(files(emittedFirstLoad(bundle, directory)).includes('lazy-only.js'));
  writeFileSync(join(directory, "worker.js"), "import './missing-asset-dependency.js';");
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted.*missing-asset/);
}));

test("workers are counted, and an unresolvable worker fails closed", () => temporary((directory, bundle) => {
  const original = fixture.chunks[0].written;
  writeFileSync(join(directory, "main.js"), original + "new Worker(new URL('./lazy-only.js', import.meta.url));");
  assert.ok(files(emittedFirstLoad(bundle, directory)).includes('lazy-only.js'));
  writeFileSync(join(directory, "main.js"), original + "new window.Worker('./lazy-only.js');");
  assert.ok(files(emittedFirstLoad(bundle, directory)).includes('lazy-only.js'));
  writeFileSync(join(directory, "worker.js"), "importScripts('./lazy-only.js');");
  assert.ok(files(emittedFirstLoad(bundle, directory)).includes('lazy-only.js'));
  writeFileSync(join(directory, "worker.js"), "importScripts('./missing-worker-dependency.js');");
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted.*missing-worker/);
  writeFileSync(join(directory, "worker.js"), fixture.assets[2].source);
  writeFileSync(join(directory, "main.js"), original + "new Worker(runtimeUrl);");
  assert.throws(() => emittedFirstLoad(bundle, directory), /Uncounted JavaScript dependency/);
}));

test("missing disk files, missing startup modules, and absent HTML fail rather than measuring zero", () => temporary((directory, bundle) => {
  delete bundle['crypto.js'];
  assert.throws(() => emittedLaunchPaths(bundle, directory), /Uncounted startup module src\/lib\/e2e/);
  rmSync(join(directory, 'shared.mjs'));
  assert.throws(() => emittedFirstLoad(bundle, directory), { code: 'ENOENT' });
  rmSync(join(directory, 'index.html'));
  assert.throws(() => emittedFirstLoad(bundle, directory), { code: 'ENOENT' });
  assert.throws(() => firstLoadBudget(limits()).writeBundle.handler.call(context, {}, bundle), /output directory/);
}));

test("onboarding and FileWindow are reported without imposing either launch cap", () => temporary((directory, bundle) => {
  writeFileSync(join(directory, 'onboarding.js'), ' '.repeat(700 * 1024));
  writeFileSync(join(directory, 'setup.js'), ' '.repeat(700 * 1024));
  writeFileSync(join(directory, 'file-window.js'), ' '.repeat(700 * 1024));
  const paths = emittedLaunchPaths(bundle, directory);
  assert.ok(paths.onboarding.bytes > PAIRED * 1024 && paths.setup.bytes > PAIRED * 1024 && paths.fileWindowShell.bytes > PAIRED * 1024);
  assert.doesNotThrow(() => guard(directory, bundle));
}));

test("a late startup dynamic import cannot evade the paired gate via missing metadata", () => temporary((directory, bundle) => {
  bundle['crypto.js'].dynamicImports = [];
  writeFileSync(join(directory, 'crypto.js'), "import('./crypto-helper.js');");
  assert.ok(files(emittedLaunchPaths(bundle, directory).paired).includes('crypto-helper.js'));
  writeFileSync(join(directory, 'crypto.js'), "import('./missing-startup.js');");
  assert.throws(() => emittedLaunchPaths(bundle, directory), /Uncounted.*missing-startup/);
  writeFileSync(join(directory, 'crypto.js'), 'import(runtimeUrl);');
  assert.throws(() => emittedLaunchPaths(bundle, directory), /Uncounted JavaScript dependency/);
}));

for (const mode of ['static', 'paired']) test(`${mode}: startup dynamic edges on a static dependency are counted through the whole closure`, () => temporary((directory, bundle) => {
  // Not on the HTML entry or selected e2e root: the former blind spot.
  const owner = mode === 'static' ? 'shared.mjs' : 'crypto-helper.js';
  writeFileSync(join(directory, owner), "import(`./lazy-only.js`);");
  const measured = emittedLaunchPaths(bundle, directory)[mode];
  assert.ok(files(measured).includes('lazy-only.js'));
  writeFileSync(join(directory, 'lazy-only.js'), ' '.repeat((mode === 'static' ? STATIC : PAIRED) * 1024));
  assert.throws(() => guard(directory, bundle), new RegExp(`${mode}.*emitted bytes; budget`));
  writeFileSync(join(directory, owner), "import('./missing-transitive-startup.js');");
  assert.throws(() => emittedLaunchPaths(bundle, directory), /Uncounted.*missing-transitive/);
}));

test('deferred targets do not exempt another importing call site', async () => {
  const resolve = async () => ({ id: '/fixture/src/components/Settings.tsx' });
  const audited = 'const SettingsModal = lazy(() => import("./components/Settings").then((m) => ({ default: m.SettingsModal })));';
  assert.equal((await startupCallsites(audited, '/fixture/src/App.tsx', resolve)).length, 1);
  await assert.rejects(startupCallsites('import("./components/Settings");', '/fixture/src/App.tsx', resolve), /Unaudited.*call site/);
  await assert.rejects(startupCallsites(audited + '\nimport("./components/Settings");', '/fixture/src/App.tsx', resolve), /Unaudited.*call site/);
  await assert.rejects(startupCallsites(audited, '/fixture/src/other.tsx', resolve), /Unaudited.*call site/);
});
for (const mode of ['static', 'paired']) test(`${mode}: emitted unconditional import of deferred target counts`, () => temporary((directory, bundle) => {
  writeFileSync(join(directory, 'shared.mjs'), fixture.chunks[2].written + "import('./lazy.js');");
  bundle['shared.mjs'].dynamicImports = ['lazy.js'];
  assert.ok(files(emittedLaunchPaths(bundle, directory)[mode]).includes('lazy-only.js'));
  // Even a second late import in the audited owning chunk must not inherit its exemption.
  writeFileSync(join(directory, 'main.js'), fixture.chunks[0].written + "import('./lazy.js');import('./lazy.js');");
  assert.ok(files(emittedLaunchPaths(bundle, directory)[mode]).includes('lazy-only.js'));
}));

test('audited imports must be function-contained and loader/preload calls cannot run at module top level', async () => {
  const resolver = async () => ({ id: '/fixture/src/components/Settings.tsx' });
  const deferred = 'const SettingsModal = lazy(() => import("./components/Settings"));';
  for (const call of ['SettingsModal.preload();', 'void SettingsModal.preload();', '(() => SettingsModal.preload())();', 'void function(){SettingsModal.preload()}();']) {
    await assert.rejects(startupCallsites(deferred + call, '/fixture/src/App.tsx', resolver), /top level/);
  }
  for (const code of ['import("./components/Settings");', 'const SettingsModal = (() => import("./components/Settings"))();']) {
    await assert.rejects(startupCallsites(code, '/fixture/src/App.tsx', resolver), /top-level/);
  }
  const arrow = await startupSource('export const loadSettings = () => import("./components/Settings");', '/fixture/src/App.tsx', resolver);
  assert.doesNotThrow(() => validateStartupCalls(new Map([['/fixture/src/App.tsx', arrow]])));
  for (const code of ['import {loadSettings as boot} from "./App";void boot();', 'import * as app from "./App";(() => app.loadSettings())();']) {
    const other = await startupSource(code, '/fixture/src/other.ts', async () => ({ id: '/fixture/src/App.tsx' }));
    assert.throws(() => validateStartupCalls(new Map([['/fixture/src/App.tsx', arrow], ['/fixture/src/other.ts', other]])), /top level/);
  }
});

test('named function expressions bind their importing loader to both variable and internal name', async () => {
  const resolve = async () => ({ id: '/fixture/src/components/Settings.tsx' });
  const source = 'const loadSettings = function inner(){ return import("./components/Settings"); };';
  const edges = await startupCallsites(source, '/fixture/src/App.tsx', resolve);
  assert.deepEqual(edges[0].loaders, ['loadSettings', 'inner']);
  await assert.rejects(startupCallsites(source + 'void loadSettings();', '/fixture/src/App.tsx', resolve), /top level/);
});
test('optional lazy preload member and call are top-level loader calls', async () => {
  const resolve = async () => ({ id: '/fixture/src/components/Settings.tsx' });
  const source = 'const SettingsModal = lazy(() => import("./components/Settings"));';
  for (const call of ['SettingsModal?.preload();', 'SettingsModal.preload?.();', 'SettingsModal?.preload?.();']) {
    await assert.rejects(startupCallsites(source + call, '/fixture/src/App.tsx', resolve), /top level/);
  }
});
