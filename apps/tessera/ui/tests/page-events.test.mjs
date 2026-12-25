// How the page takes the shell's news (src-tauri/src/page_events.rs): in batches it asks for, each heard once, in order.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
const asked = [], answers = [], told = new Map();
let waiting;
const shell = (cmd, args) => {
  assert.equal(cmd, 'page_events');
  asked.push([args.page, args.after]);
  if (!answers.length) return new Promise((resolve) => { waiting = resolve; });
  const next = answers.shift();
  return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
};
globalThis.nativeCore = { invoke: shell };
globalThis.nativeEvent = { listen: async (name, fn) => { told.set(name, fn); } };
const source = fs.readFileSync(new URL('../src/lib/transport.ts', import.meta.url), 'utf8')
  .replace(/^import .*from "\.\/util";$/m, 'const lsGet = () => null, lsSet = () => {}, uid = () => "test";')
  .replace('import("@tauri-apps/api/core")', 'Promise.resolve(globalThis.nativeCore)')
  .replace('import("@tauri-apps/api/event")', 'Promise.resolve(globalThis.nativeEvent)');
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { TauriTransport } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const real = setTimeout, pauses = [];
globalThis.setTimeout = (f, ms) => { pauses.push(ms); return real(f, 0); };
const settle = () => new Promise((r) => real(r, 20));
const event = (n) => ['tessera://event', { type: 'n', n }], status = (state) => ['tessera://status', { state, serverId: 'one', epoch: 1 }];

const link = new TauriTransport(), heard = [], errors = [];
const error = console.error;
console.error = (e) => errors.push(String(e));
link.onStatus((s) => heard.push(s.state));
link.onEvent((e) => { heard.push(e.n); if (e.n === 2) throw new Error('one listener fails'); });
link.onConfigChanged(() => heard.push('servers'));
answers.push({ page: 7, after: 3, news: [] }, { page: 7, after: 6, news: [status('connected'), event(1), event(2)] },
  new Error('lost'), { page: 7, after: 8, news: [event(3), ['tessera://servers', null]] });
await settle();
assert.deepEqual(heard, ['connected', 1, 2, 3, 'servers'], 'each once and in order, and one failing listener stops nothing');
assert.deepEqual(asked, [[0, 0], [7, 3], [7, 6], [7, 6], [7, 8]], 'an answer that was lost is asked for again, from the same place');
assert.deepEqual(pauses, [1000]);
assert.equal(errors.length, 1);
console.error = error;
console.log('ok the page asks on from where it is, and hears each piece of news once and in order');

waiting({ page: 7, after: 9, news: [event(4)] });
await settle();
assert.equal(heard.at(-1), 4);
waiting(null);
await settle();
assert.equal(asked.length, 6, 'another page reads now: this one asks no more');
console.log('ok it waits for as long as nothing comes, and ends when another page reads');

asked.length = 0;
answers.push(null);
const other = new TauriTransport(), listened = [];
other.onStatus((s) => listened.push(s.state));
other.onEvent((e) => listened.push(e.n));
other.onConfigChanged(() => listened.push('servers'));
await settle();
for (const [name, payload] of [status('connected'), event(5), ['tessera://servers', null]]) told.get(name)({ payload });
assert.deepEqual(asked, [[0, 0]]);
assert.deepEqual(listened, ['connected', 5, 'servers']);
console.log('ok where the shell has nothing to read (Windows, Android) it listens');
