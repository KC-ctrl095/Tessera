// What stands in a chat about a password goes by what Passwords & keys holds now (src/lib/saved.ts), not by what a notice
// told once. Made-up names only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const compile = (file, env, more = {}) => {
  const source = readFileSync(new URL(`../src/lib/${file}`, import.meta.url), 'utf8'), built = { exports: {} };
  new Function('module', 'exports', 'require', ...Object.keys(more), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    built, built.exports, (name) => env[name], ...Object.values(more));
  return built.exports;
};
const marks = compile('marks.ts', { './images': {} });

/** The module on its own: `has` is what the server holds, `reads` counts how often it was asked. */
function kept(has = []) {
  const at = { has, reads: 0, wait: null, fails: false, state: { ready: true } };
  const on = {};
  const saved = compile('saved.ts', {
    'solid-js': { createSignal: (v) => [() => v, (n) => { v = n; }], onCleanup: () => {} },
    './marks': marks,
    './store': {
      state: at.state, onBootstrapped: (f) => { on.boot = f; }, onServerReset: (f) => { on.reset = f; },
      api: { listSecrets: async () => { at.reads++; const now = structuredClone(at.has); if (at.wait) await at.wait; if (at.fails) throw new Error('offline'); return now; } },
    },
  }, { window: { addEventListener: (_, f) => { on.focus = f; } }, document: { hidden: false, addEventListener: () => {} } });
  return Object.assign(at, on, saved);
}
const settle = () => new Promise((r) => setTimeout(r));
const token = (name, description, more = {}) => ({ name, kind: 'token', description, fields: [], ...more });
const login = (name, description, more = {}) => ({ name, kind: 'login', description, fields: ['password', 'username'], ...more });
const mark = (name, what, more = {}) => ({ what, how: 'saved', name, var: name, at: 1, ...more });
const says = (m) => `${m.what}${m.how ? marks.END[m.how] : ` (${marks.END[m.soon]})`}`;

test('a mark has the name the list has, and says that it was deleted', async () => {
  const k = kept([token('API_KEY_2', 'API key 2'), login('ROUTER', 'Router upstairs')]);
  const key = mark('API_KEY_2', 'API key'), router = mark('ROUTER', 'Router password', { var: 'ROUTER_PASSWORD' });
  // Nobody knows yet: the end has its place and says nothing.
  assert.equal(says(k.today(key)), 'API key (, saved)');
  await settle();
  assert.deepEqual([key, router].map((m) => says(k.today(m))), ['API key 2, saved', 'Router upstairs, saved']);
  k.has = [login('ROUTER', 'Router upstairs')];
  await k.readSecrets();
  assert.deepEqual([key, router].map((m) => says(k.today(m))), ['API key, deleted', 'Router upstairs, saved']);
  // Nothing leads anywhere from a deleted one: no variable to tell of, no menu.
  assert.equal(k.today(key).var, undefined);
});

test('one that came just now is not called deleted because the list is older', async () => {
  const k = kept([]);
  await k.readSecrets();
  k.has = [login('SHELF', 'Shelf password')];
  const shelf = mark('SHELF', 'Shelf password', { var: 'SHELF_PASSWORD' });
  assert.equal(says(k.today(shelf)), 'Shelf password (, saved)');
  await settle();
  assert.equal(says(k.today(shelf)), 'Shelf password, saved');
  // Deleted, and typed again: the name is the same one, what told of it is new.
  k.has = [];
  await k.readSecrets();
  assert.equal(says(k.today(shelf)), 'Shelf password, deleted');
  k.has = [login('SHELF', 'Shelf password')];
  const again = { ...shelf, at: 2 };
  assert.equal(says(k.today(again)), 'Shelf password (, saved)');
  await settle();
  assert.deepEqual([shelf, again].map((m) => says(k.today(m))), ['Shelf password, saved', 'Shelf password, saved']);
});

test('renamed, it is still the same one', async () => {
  const k = kept([token('FORGE', 'Forge', { was: ['GITHUB_TOKEN_2', 'GIT'] }), token('GIT', 'Another one')]);
  await k.readSecrets();
  assert.equal(says(k.today(mark('GITHUB_TOKEN_2', 'GitHub token 2'))), 'Forge, saved');
  // Whoever has the name now comes before who had it.
  assert.equal(says(k.today(mark('GIT', 'Git token'))), 'Another one, saved');
});

test('while it cannot be read the notice’s word stands, and it is not asked for again and again', async () => {
  const k = kept([]);
  k.fails = true;
  const key = mark('API_KEY', 'API key');
  k.today(key);
  await settle();
  for (let i = 0; i < 5; i++) assert.equal(says(k.today(key)), 'API key, saved');
  await settle();
  assert.equal(k.reads, 1);
  // The connection is back.
  k.fails = false;
  k.keepUp();
  k.boot();
  await settle();
  assert.equal(says(k.today(key)), 'API key, deleted');
});

test('one that a chat keeps for itself is not the one that was saved, and stays its own', async () => {
  const k = kept([token('PIN', 'Gate PIN', { chat: 'other' }), token('CODE', 'Door code', { chat: 'here' })]);
  k.today(mark('PIN', 'Gate PIN'));
  await settle();
  assert.equal(says(k.today(mark('PIN', 'Gate PIN'))), 'Gate PIN, deleted');
  assert.equal(says(k.today(mark('CODE', 'Door code', { how: 'kept' }))), 'Door code, only in this chat');
  // A name this chat has no notice about.
  assert.equal(k.heldAs('PIN', 'here'), undefined);
  assert.equal(says(k.heldAs('CODE', 'here')), 'Door code, only in this chat');
});

test('a code is called what it is, not what its login is; what was removed stays that', async () => {
  const k = kept([{ ...login('FORGE', 'Forge login'), fields: ['password', 'totp'] }, token('ONE_TIME_CODE', 'Something from before')]);
  await k.readSecrets();
  assert.equal(says(k.today(mark('FORGE', 'Two-factor key', { var: 'FORGE_OTP' }))), 'Two-factor key, saved');
  assert.equal(says(k.today(mark('ONE_TIME_CODE', 'One-time code'))), 'One-time code, saved');
  for (const m of [{ what: 'Shed password', how: 'removed' }, { what: 'Saved password', how: 'out' }, { what: 'Shed password', soon: 'saved' }]) assert.equal(k.today(m), m);
  // A login's name for the user is nothing that was taken out.
  assert.equal(k.heldAs('FORGE_USERNAME', 'here'), undefined);
});

test('an answer that comes late does not undo a newer one, nor one of another server', async () => {
  const k = kept([token('API_KEY', 'API key')]), key = mark('API_KEY', 'API key');
  let come;
  k.wait = new Promise((r) => { come = r; });
  k.today(key);
  const slow = k.readSecrets();
  k.wait = null;
  k.has = [];
  await k.readSecrets();
  assert.equal(says(k.today(key)), 'API key, deleted');
  come();
  await slow;
  assert.equal(says(k.today(key)), 'API key, deleted');
  k.wait = new Promise((r) => { come = r; });
  k.has = [token('API_KEY', 'API key')];
  const theirs = k.readSecrets();
  k.reset();
  come();
  await theirs;
  k.wait = null;
  k.has = [];
  assert.equal(says(k.today(key)), 'API key (, saved)');
  await settle();
  assert.equal(says(k.today(key)), 'API key, deleted');
});
