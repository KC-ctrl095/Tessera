// Native bridge contract. No browser, desktop profile or real IPC is used.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/native.ts', import.meta.url), 'utf8');
async function bridge(tauri, invoke) {
  const mock = `data:text/javascript,export const invoke=${encodeURIComponent(invoke.toString())}`;
  const fixture = source
    .replace('import { isTauri, isTauriMobile } from "./util";', `const isTauri = ${tauri}; const isTauriMobile = false; const navigator = { userAgent: "Test Linux" };`)
    .replace('import("@tauri-apps/api/core")', `import(${JSON.stringify(mock)})`);
  const js = ts.transpileModule(fixture, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

test('window effects bridge is inert outside the native app', async () => {
  const api = await bridge(false, () => { throw Error('browser must not invoke'); });
  assert.equal(await api.windowEffects(), null);
  assert.equal(await api.setSeeThrough(true), null);
});

test('window effects query distinguishes support from opt-in and preserves false', async () => {
  const api = await bridge(true, (cmd, args) => {
    if (cmd === 'window_effects') return { seeThrough: true, on: false };
    if (cmd === 'set_see_through' && typeof args.on === 'boolean') return { seeThrough: true, on: args.on };
    throw Error('unexpected native command');
  });
  assert.deepEqual(await api.windowEffects(), { seeThrough: true, on: false });
  assert.deepEqual(await api.setSeeThrough(true), { seeThrough: true, on: true });
  assert.deepEqual(await api.setSeeThrough(false), { seeThrough: true, on: false });
});

test('old desktop shells without window effects remain compatible', async () => {
  const api = await bridge(true, () => { throw Error('unknown command'); });
  assert.equal(await api.windowEffects(), null);
  assert.equal(await api.setSeeThrough(true), null);
});
