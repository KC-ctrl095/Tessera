// How the page takes the shell's news (src-tauri/src/page_events.rs): in batches it asks for, each heard once, in order.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
const asked = [], unseen = [], answers = [], told = new Map();
let waiting, seen = 0;
const shell = (cmd, args) => {
  if (cmd === 'page_seen') return Promise.resolve(void seen++);
  assert.equal(cmd, 'page_events');
  // The shell refuses a question that lacks one of them.
  assert.deepEqual(Object.keys(args), ['page', 'after', 'unseen']);
  asked.push([args.page, args.after]);
  unseen.push(args.unseen);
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
const { TauriTransport, heardNow } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
// The page's pictures, and its clock.
let frames = [], now = 5000;
globalThis.document = { hidden: false };
globalThis.requestAnimationFrame = (f) => frames.push(f);
Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true });
const picture = (after) => { now += after; for (const f of frames.splice(0)) f(); };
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
// Seen: the pictures it asks for come, one a second at most, however much it hears.
const news = async (n) => { waiting({ page: 7, after: n, news: [event(n)] }); await settle(); return unseen.at(-1); };
assert.ok(!unseen.some(Boolean));
for (let n = 10; n < 30; n++) { assert.equal(await news(n), false); if (n % 2) picture(300); now += 300; }
assert.equal(seen, 0);
// On another workspace they stay away, minimised the page is hidden. The first picture afterwards says somebody looks.
picture(0);
now += 1500;
assert.equal(await news(30), false);
now += 1100;
assert.equal(await news(31), true);
assert.equal(await news(32), true);
picture(5000);
assert.equal(seen, 1);
assert.equal(await news(33), false);
document.hidden = true;
assert.equal(await news(34), true);
document.hidden = false;
picture(200);
assert.equal(seen, 2);
assert.equal(await news(35), false);
assert.equal(frames.length, 0);
console.log('ok a page nobody sees says so when it asks, and at once when somebody looks again');
const all = asked.length;
waiting(null);
await settle();
assert.equal(asked.length, all, 'another page reads now: this one asks no more');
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

// What came while nobody saw a phone's page (src-tauri/src/unseen.rs): one piece, each event with its own moment.
const moments = [];
other.onEvent((e) => { moments.push([heardNow(), e.n]); if (e.n === 7) throw new Error('one listener fails'); });
console.error = () => {};
told.get('tessera://events')({ payload: [[1000, { type: 'n', n: 6 }], [2000, { type: 'n', n: 7 }], [31_000, { type: 'n', n: 8 }]] });
console.error = error;
assert.deepEqual(listened.slice(3), [6, 7, 8]);
assert.deepEqual(moments, [[1000, 6], [2000, 7], [31_000, 8]]);
assert(Math.abs(heardNow() - Date.now()) < 1000);
told.get('tessera://event')({ payload: { type: 'n', n: 9 } });
assert(Math.abs(moments.at(-1)[0] - Date.now()) < 1000, 'news told one by one came just now');
console.log('ok what came while nobody looked is heard in order, each event at the moment it came');
