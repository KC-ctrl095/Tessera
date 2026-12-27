// Offline real-build proof: compare every launch-path file/byte set with emitted
// HTML + written Vite manifest, not just entry flags or the plugin's own graph.
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "parse5";
import { build } from "vite";
import { emittedLaunchPaths, emittedStyles, LAUNCH_MODULES } from "../build/first-load-budget.mjs";
import { STARTUP_EDGES } from "../build/startup-edges.mjs";

process.env.TESSERA_STARTUP_PROOF = "1";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let observed;
let failure;
try {
  await build({
    root,
    configFile: resolve(root, "vite.config.ts"),
    build: { manifest: true },
    plugins: [{
      name: "first-load-budget-proof",
      configResolved(config) {
        const guard = config.plugins.find(plugin => plugin.name === "tessera-first-load-budget");
        assert.ok(guard?.writeBundle?.handler, "real final-write budget hook present");
        const original = guard.writeBundle.handler;
        guard.writeBundle.handler = async function(options, bundle) {
          // The guard restores audited metadata inside this hook on Rolldown.
          // Observe that exact graph even when the fixed byte cap rejects it.
          try { return await original.call(this, options, bundle); }
          finally { observed = emittedLaunchPaths(bundle, options.dir); }
        };
      },
    }],
  });
} catch (error) { failure = error; }
assert.ok(observed, `guard reached final emitted files: ${failure?.message ?? "no measurement"}`);
const directory = resolve(root, "dist");
const manifest = JSON.parse(readFileSync(resolve(directory, ".vite/manifest.json"), "utf8"));
const byFile = new Map(Object.entries(manifest).map(([key, entry]) => [entry.file, key]));
const audited = JSON.parse(readFileSync(resolve(directory, 'startup-edges.json'), 'utf8'));
const seeds = new Set();
const inline = [];
function htmlWalk(node) {
  const attrs = Object.fromEntries((node.attrs ?? []).map(a => [a.name, a.value]));
  if (node.tagName === 'script' && (!attrs.type || attrs.type === 'module')) {
    if (attrs.src) seeds.add(attrs.src.replace(/^\.\//, ''));
    else inline.push({ fileName: `index.html#script-${inline.length}`, bytes: Buffer.byteLength((node.childNodes ?? []).map(n => n.value ?? '').join('')) });
  }
  if (node.tagName === 'link' && (attrs.rel === 'modulepreload' || (attrs.rel === 'preload' && attrs.as === 'script'))) seeds.add(attrs.href.replace(/^\.\//, ''));
  node.childNodes?.forEach(htmlWalk);
}
htmlWalk(parse(readFileSync(resolve(directory, 'index.html'), 'utf8')));
function independent(mode) {
  const seen = new Set(), files = new Set();
  const visit = key => {
    if (seen.has(key)) return;
    seen.add(key);
    const entry = manifest[key];
    assert.ok(entry, `manifest dependency ${key} exists`);
    files.add(entry.file);
    for (const dep of entry.imports ?? []) visit(dep);
    for (const dep of entry.dynamicImports ?? []) {
      const sites = audited[entry.file]?.[manifest[dep]?.file];
      if (!sites?.length || sites.some(site => site.modes.includes(mode))) visit(dep);
    }
  };
  for (const seed of seeds) {
    if (byFile.has(seed)) visit(byFile.get(seed));
    else files.add(seed); // a direct HTML JS asset is not required to be a Rollup chunk
  }
  if (LAUNCH_MODULES[mode]) visit(LAUNCH_MODULES[mode]);
  return [...inline, ...[...files].map(fileName => ({ fileName, bytes: statSync(resolve(directory, fileName)).size }))].sort((a,b) => a.fileName.localeCompare(b.fileName));
}
// What the app fetches by itself once it has settled, with only what those files need to run.
function settled() {
  const files = new Set(independent('paired').map(f => f.fileName).filter(name => !name.includes('#')));
  const visit = key => {
    if (files.has(manifest[key].file)) return;
    files.add(manifest[key].file);
    manifest[key].imports?.forEach(visit);
  };
  for (const name of new Set(Object.values(STARTUP_EDGES).map(edge => edge.file).filter(Boolean))) {
    const keys = Object.keys(manifest).filter(key => manifest[key].name === name && key.endsWith('.js'));
    assert.equal(keys.length, 1, `${name} is one file`);
    visit(keys[0]);
  }
  return [...inline, ...[...files].map(fileName => ({ fileName, bytes: statSync(resolve(directory, fileName)).size }))].sort((a,b) => a.fileName.localeCompare(b.fileName));
}
// The page that connects asks for its details when the network may be gone already: what they need besides is there with the page.
const page = independent('static').map(f => f.fileName);
const details = Object.values(manifest).find(entry => entry.name === 'connect').imports.map(key => manifest[key].file);
assert.deepEqual(details.filter(file => !page.includes(file)), [], 'the file of the connecting page needs none that can be lost with it');
const { budgets } = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/first-load-budget.json'), 'utf8'));
const paths = {};
for (const mode of Object.keys(observed)) {
  const files = mode === 'settled' ? settled() : independent(mode);
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  assert.deepEqual(observed[mode].files, files, `${mode} files/bytes equal independent HTML/manifest closure`);
  assert.equal(observed[mode].bytes, bytes);
  if (budgets[mode]) assert.ok(Math.abs(bytes - budgets[mode].measured) < bytes * 0.01, `${mode}: the limit was set from what this build has`);
  paths[mode] = { bytes, kib: bytes / 1024, limit: budgets[mode] ?? null, files };
}
const styles = emittedStyles(directory).bytes;
assert.ok(Math.abs(styles - budgets.styles.measured) < styles * 0.01, `styles: the limit was set from what this build has (${styles})`);
const requests = mode => paths[mode].files.filter(f => !f.fileName.includes('#')).length;
const rejected = ['static', 'paired', 'settled'].some(mode => paths[mode].bytes > budgets[mode].KiB * 1024 || requests(mode) > budgets[mode].files);
assert.equal(!!failure, rejected, "real verdict follows the fixed launch budgets");
if (failure) assert.match(failure.message, /emitted bytes; budget/);
const report = { paths, buildRejected: !!failure, manifestMatched: true };
if (process.argv[2]) writeFileSync(resolve(process.argv[2]), JSON.stringify(report, null, 2) + "\n");
console.log(`BUDGET_PROOF_OK: static ${paths.static.bytes} bytes, paired ${paths.paired.bytes} bytes in ${requests('paired')} script files, HTML/manifest matched, build ${failure ? "rejected" : "accepted"}`);
