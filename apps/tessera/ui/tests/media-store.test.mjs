// A shared file's bytes in the page (src/lib/mediaStore.ts) and the numbers said about them (mediaFacts.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const load = (name, req = () => ({})) => {
  const js = ts.transpileModule(readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const out = {};
  new Function('exports', 'require', js)(out, req);
  return out;
};
const humanBytes = (n) => { for (const [u, k] of [['GB', 30], ['MB', 20], ['KB', 10]]) if (n >= 2 ** k) return `${n / 2 ** k < 10 ? (n / 2 ** k).toFixed(1) : Math.round(n / 2 ** k)} ${u}`; return `${n} B`; };
const facts = load('mediaFacts', () => ({ humanBytes }));
const MB = 1 << 20;

test('a length reads like a clock', () => {
  for (const [s, said] of [[0, '0:00'], [42.9, '0:42'], [725, '12:05'], [3729, '1:02:09'], [NaN, '–:––'], [Infinity, '–:––'], [-1, '–:––']]) assert.equal(facts.clock(s), said);
});
test('how far it is uses the unit of the whole', () => {
  assert.equal(facts.partOf(12.7 * MB, 48 * MB), '12 of 48 MB');
  assert.equal(facts.partOf(0, 48 * MB), '0 of 48 MB');
  assert.equal(facts.partOf(1.26 * MB, 2.5 * MB), '1.3 of 2.5 MB');
  assert.equal(facts.partOf(99 * MB, 48 * MB), '48 of 48 MB');
});
test('only a long save says how long it still takes, measured since it last began to move', () => {
  const left = (received, ran, since = 0) => facts.timeLeft({ received: received * MB, size: 100 * MB, since: { at: 1000, have: since * MB } }, 1000 + ran * 1000);
  assert.equal(left(10, 1), undefined);
  assert.equal(left(95, 10), undefined);
  assert.equal(left(20, 10), '40 s left');
  assert.equal(left(5, 10), '3 min left');
  assert.equal(left(60, 10, 50), '40 s left');
  assert.equal(facts.savingLine({ received: 12 * MB, size: 48 * MB, waiting: true }), 'Offline · 12 of 48 MB');
  // All here, and on its way into its place: nothing left to stop.
  const last = { phase: 'downloading', received: 48 * MB, size: 48 * MB };
  assert.equal(facts.savingLine(last), 'Finishing');
  assert.deepEqual([last, { ...last, received: MB }, { ...last, phase: 'saved' }, undefined].map((d) => !!facts.finishing(d)), [true, false, false, false]);
});
test('the facts leave out what nobody knows', () => {
  assert.equal(facts.factsLine({ seconds: 42, width: 1920, height: 1080, size: 18 * MB }), '0:42 · 1920 × 1080 · 18 MB');
  assert.equal(facts.factsLine({ width: 0, height: 0, size: 18 * MB }), '18 MB');
});

/** The store with a server that answers when told to, and a connection to cut. */
function stage() {
  const conn = { state: 'connected', serverId: 'a' }, asked = [], lens = [], waiting = [];
  let changed = () => {}, removed = () => {}, reset = () => {}, busy = 0, most = 0;
  const store = load('mediaStore', (name) => {
    if (name === 'solid-js') return { createRoot: (f) => f(), on: (deps, f) => () => f(deps()), createEffect: (f) => { changed = f; f(); } };
    if (name === './store') return { state: { conn }, onSessionRemoved: (f) => { removed = f; }, onServerReset: (f) => { reset = f; }, call: ({ params }) => { asked.push(params.offset / store.PIECE); lens.push(params.len); most = Math.max(most, ++busy); return new Promise((ok, no) => waiting.push({ params, ok, no })).finally(() => busy--); } };
    return { base64Blob: ({ length }) => new Blob([new Uint8Array(length)]) };
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    store, asked, lens, conn, settle, removed: (id) => removed(id), signedOut: () => reset(), most: () => most, waiting,
    async answer(size, n = Infinity) { await settle(); while (waiting.length && n-- > 0) { const { params, ok } = waiting.shift(); ok({ offset: params.offset, size, data: { length: Math.min(params.len, size - params.offset) }, eof: false }); await settle(); } },
    async refuse(e) { await settle(); for (const w of waiting.splice(0)) w.no(e); await settle(); },
    async link(state, serverId = conn.serverId) { Object.assign(conn, { state, serverId }); changed(); await settle(); },
  };
}

test('pieces come four at a time, in order, once, for everybody who wants them', async () => {
  const s = stage(), size = 10 * s.store.PIECE + 7, seen = [];
  const watch = s.store.take({ id: 'f', size }, { max: 1e9, progress: (p) => seen.push(p.have) }), save = s.store.take({ id: 'f', size }, { max: 1e9 });
  await s.answer(size);
  assert.equal((await watch.blob).size, size);
  assert.equal(await watch.blob, await save.blob);
  assert.deepEqual(s.asked, [...Array(11).keys()]);
  assert.equal(s.most(), 4);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
  assert.equal(seen.at(-1), size);
  // Watched, then saved: nothing is asked for again.
  assert.equal((await s.store.take({ id: 'f', size }, { max: 1e9 }).blob).size, size);
  assert.equal(s.asked.length, 11);
});
test("a message's picture comes in pieces as large as the server allows: for each it reads the whole message", async () => {
  const s = stage(), P = s.store.PIECE;
  const asks = async (id, size) => {
    const from = s.lens.length, { blob } = s.store.take({ id, size }, { max: 1e9 });
    await s.answer(size);
    assert.equal((await blob).size, size);
    return s.lens.slice(from).map((l) => l / P);
  };
  assert.deepEqual(await asks('sent:chat:7.1000:0', 2 * P - 9), [2]);
  assert.deepEqual(await asks('sent:chat:7.1000:1', 5 * P), [2, 2, 2]);
  assert.deepEqual(await asks('file', 2 * P - 9), [1, 1]);
});
test("a chat's pictures go with it, all of them when somebody signs out", async () => {
  const s = stage(), ids = ['sent:one:7.1000:0', 'sent:one:9.1000:0', 'sent:other:7.1000:0', 'file'];
  const here = () => ids.filter((id) => s.store.wholeOf(id));
  for (const id of ids) { const { blob } = s.store.take({ id, size: 900 }, { max: 1e9 }); await s.answer(900); await blob; }
  const shown = s.store.hold(ids[0]), waits = s.store.take({ id: 'sent:one:11.1000:0', size: 900 }, { max: 1e9 });
  const gone = assert.rejects(waits.blob, /cancelled/);
  s.removed('one');
  await gone;
  assert.deepEqual(here(), ids.slice(2));
  shown();
  s.signedOut();
  assert.deepEqual(here(), []);
});
test('a lost connection waits and goes on with what is missing', async () => {
  const s = stage(), size = 8 * s.store.PIECE, seen = [];
  const t = s.store.take({ id: 'f', size }, { max: 1e9, progress: (p) => seen.push(p) });
  await s.answer(size, 3);
  await s.link('offline');
  await s.refuse({ code: 'transport' });
  const before = s.asked.length;
  assert.equal(seen.at(-1).waiting, true);
  assert.equal(seen.at(-1).have, 3 * s.store.PIECE);
  assert.equal(s.asked.length, before);
  await s.link('connected');
  assert.equal(seen.at(-1).waiting, false);
  await s.answer(size);
  assert.equal((await t.blob).size, size);
  assert.deepEqual([...new Set(s.asked)].sort((a, b) => a - b), [...Array(8).keys()]);
  assert.ok(s.asked.filter((n) => n < 3).length === 3, `${s.asked}`);
});
test('what was pressed comes before what is only in view', async () => {
  const s = stage(), P = s.store.PIECE;
  s.store.take({ id: 'seen', size: 20 * P }, { max: 1e9 });
  const saved = s.store.take({ id: 'saved', size: 2 * P }, { max: 1e9, rank: 2 });
  let done = false;
  saved.blob.then(() => { done = true; });
  await s.settle();
  while (!done) { const { params, ok } = s.waiting.shift(); ok({ offset: params.offset, size: (params.id === 'saved' ? 2 : 20) * P, data: { length: P } }); await s.settle(); }
  assert.ok(s.asked.length < 12, `${s.asked.length} pieces before it`);
});
test('on a slow line one comes at a time, the nearest to what is looked at first, and beside it what is pressed', async (t) => {
  const s = stage(), size = 400 << 10, off = { a: 0, b: 300, c: 600, d: 900, e: 1200 };
  const ids = () => s.waiting.map((w) => w.params.id), take = (id, ask) => void s.store.take({ id, size }, { max: 1e9, ...ask });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const comes = async (after) => { now += after; await s.answer(size, 1); };
  for (const id of ['e', 'd', 'c', 'b', 'a']) take(id, { off: () => off[id] });
  await s.settle();
  assert.deepEqual(ids(), ['a', 'b'], 'the nearest of those that are asked for in one go');
  await comes(5000);
  assert.deepEqual(ids(), ['b'], 'it took long: no other behind the one that is on its way');
  // Somebody went on meanwhile.
  Object.assign(off, { c: 900, d: 300, e: 0 });
  await comes(5000);
  assert.deepEqual(ids(), ['e'], 'what is on the screen now');
  take('opened', { rank: 2 });
  await s.settle();
  assert.deepEqual(ids(), ['e', 'opened'], 'pressed: at once');
  await comes(5000);
  assert.deepEqual(ids(), ['opened'], 'and nothing that is only in view beside it');
  // The line is fast again.
  for (const id of ['f', 'g', 'h', 'i']) take(id, { off: () => 9000 });
  await comes(200);
  assert.deepEqual(ids(), ['d', 'c', 'f', 'g']);
});
test('a line far away is not a slow one', async (t) => {
  const s = stage(), size = 400 << 10;
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  for (let n = 0; n < 6; n++) s.store.take({ id: `f${n}`, size }, { max: 1e9 });
  await s.settle();
  now += 700;
  await s.answer(size, 2);
  assert.equal(s.waiting.length, 4);
});
test('stopped, too big, refused, another server', async () => {
  const s = stage(), P = s.store.PIECE;
  assert.equal(await s.store.take({ id: 'big', size: 9 * P }, { max: 4 * P }).blob, null);
  assert.equal(s.asked.length, 0);
  // The list said nothing about its size: the first piece does.
  const grown = s.store.take({ id: 'grown' }, { max: 4 * P });
  await s.settle();
  s.waiting.shift().ok({ offset: 0, size: 9 * P, data: { length: P } });
  assert.equal(await grown.blob, null);
  const stopped = s.store.take({ id: 'stopped', size: 9 * P }, { max: 1e9 });
  await s.answer(9 * P, 2);
  stopped.stop();
  await assert.rejects(stopped.blob, /cancelled/);
  await s.answer(9 * P);
  const kept = s.asked.length, again = s.store.take({ id: 'stopped', size: 9 * P }, { max: 1e9 });
  await s.answer(9 * P);
  await again.blob;
  assert.equal(s.asked.length - kept, 9 - 6, 'what came before the stop was asked for again');
  const gone = s.store.take({ id: 'gone', size: P }, { max: 1e9 });
  const refused = assert.rejects(gone.blob, (e) => e.code === 'not_found');
  await s.refuse({ code: 'not_found', message: 'no such file' });
  await refused;
  const left = s.store.take({ id: 'left', size: P }, { max: 1e9 });
  const other = assert.rejects(left.blob, /Another server/);
  await s.link('connected', 'b');
  await other;
});
