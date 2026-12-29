import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/keptPages.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

/** Pages by name, on a clock of its own: which of them went, in that order. */
function pages() {
  const exports = {}, timers = new Map(), gone = [];
  let now = 0, n = 0;
  runInNewContext(js, { exports, queueMicrotask, setTimeout: (fn, ms) => (timers.set(++n, [now + ms, fn]), n), clearTimeout: (id) => timers.delete(id) });
  return {
    gone, timers,
    hide: (name, used) => exports.keepPage(() => gone.push(name), used),
    pass(ms) { now += ms; for (const [id, [at, fn]] of [...timers]) if (at <= now && timers.delete(id)) fn(); },
  };
}
const MIN = 60_000, told = () => new Promise((done) => setImmediate(done));

test('a page out of sight stays for ten minutes', () => {
  const { gone, hide, pass } = pages();
  hide('seeds');
  pass(9 * MIN);
  assert.deepEqual(gone, []);
  pass(MIN);
  assert.deepEqual(gone, ['seeds']);
});

test('three stay, and the one that is out of sight the longest goes first', async () => {
  const { gone, hide, timers } = pages();
  const seen = hide('seeds');
  for (const name of ['beds', 'water']) hide(name);
  await told();
  assert.deepEqual(gone, []);
  seen(); // in view for a moment, and out of sight again
  hide('seeds');
  hide('tools');
  await told();
  assert.deepEqual(gone, ['beds']);
  hide('frost');
  await told();
  assert.deepEqual(gone, ['beds', 'water']);
  assert.equal(timers.size, 3);
});

test('one nobody has touched goes before one that was used', async () => {
  const { gone, hide } = pages();
  hide('seeds', true);
  hide('beds', false);
  hide('water', true);
  hide('tools', true);
  await told();
  assert.deepEqual(gone, ['beds']);
  hide('frost', false);
  await told();
  assert.deepEqual(gone, ['beds', 'frost']);
});

test('a page goes out of sight as another one comes in its place: that one stays as it is', async () => {
  const { gone, hide } = pages();
  const seeds = hide('seeds');
  for (const name of ['beds', 'water']) hide(name);
  await told();
  hide('tools');
  seeds();
  await told();
  assert.deepEqual(gone, []);
});

test('one that is in view again, or closed, is no longer counted', () => {
  const { gone, hide, pass } = pages();
  for (const name of ['seeds', 'beds', 'water', 'tools']) hide(name)();
  pass(11 * MIN);
  assert.deepEqual(gone, []);
});
