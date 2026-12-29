import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// The large pictures of shown pages (lib/pagePreview.ts): one request per picture,
// a bounded amount kept (never the ones on screen or on their way), and a lost
// connection tried again later while a picture the server no longer has is not.
const js = ts.transpileModule(readFileSync(new URL('../src/lib/pagePreview.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function load({ answer, decode = () => Promise.resolve() }) {
  const calls = [];
  const clock = { now: 1_000_000 };
  const resets = [];
  const store = { onServerReset: cb => resets.push(cb), call: async (req) => { calls.push(req.params.id); return answer(req.params.id, calls.length); } };
  class Image { decode() { return decode(calls.length); } }
  const mod = { exports: {} };
  const fakeDate = { now: () => clock.now };
  new Function('module', 'exports', 'require', 'Image', 'Date', js)(mod, mod.exports, (name) => (name === './store' ? store : {}), Image, fakeDate);
  return { m: mod.exports, calls, clock, reset: () => resets.forEach(cb => cb()) };
}
const picture = (size = 1000) => ({ mime: 'image/png', data: 'A'.repeat(size) });
const lost = () => Object.assign(new Error('the connection dropped'), { code: 'internal' });
const gone = () => Object.assign(new Error('this picture is no longer on the server'), { code: 'not_found' });
const view = {};

test('one request per picture while it is on its way and after', async () => {
  const { m, calls } = load({ answer: () => picture() });
  const [a, b] = await Promise.all([m.loadPreview(view, 's', 'p1'), m.loadPreview(view, 's', 'p1')]);
  assert.ok(a?.startsWith('data:image/png;base64,'));
  assert.equal(a, b);
  assert.equal(await m.loadPreview(view, 's', 'p1'), a);
  assert.equal(m.knownPreview(view, 's', 'p1'), a);
  assert.deepEqual(calls, ['p1']);
});

test('a lost connection is tried again after a while, not at once', async () => {
  const { m, calls, clock } = load({ answer: (_id, n) => { if (n === 1) throw lost(); return picture(); } });
  assert.equal(await m.loadPreview(view, 's', 'p2'), null);
  assert.equal(m.knownPreview(view, 's', 'p2'), null);
  assert.equal(await m.loadPreview(view, 's', 'p2'), null);
  assert.equal(calls.length, 1);
  assert.ok(m.retryIn(view, 's', 'p2') > 0);
  clock.now += m.retryIn(view, 's', 'p2');
  assert.equal(m.knownPreview(view, 's', 'p2'), undefined);
  assert.ok((await m.loadPreview(view, 's', 'p2'))?.startsWith('data:'));
  assert.equal(calls.length, 2);
});

test('a picture that could not be decoded is a passing failure, asked for again later', async () => {
  const broken = () => Promise.reject(Object.assign(new Error('The source image cannot be decoded.'), { name: 'EncodingError' }));
  const { m, calls, clock } = load({ answer: () => picture(), decode: (n) => (n === 1 ? broken() : Promise.resolve()) });
  assert.equal(await m.loadPreview(view, 's', 'p4'), null);
  assert.ok(m.retryIn(view, 's', 'p4') > 0, 'it may be asked for again');
  clock.now += m.retryIn(view, 's', 'p4');
  assert.ok((await m.loadPreview(view, 's', 'p4'))?.startsWith('data:'));
  assert.equal(calls.length, 2);
});

test('a picture the server no longer has is never asked for again', async () => {
  const { m, calls, clock } = load({ answer: () => { throw gone(); } });
  assert.equal(await m.loadPreview(view, 's', 'p3'), null);
  assert.equal(m.retryIn(view, 's', 'p3'), null);
  clock.now += 3_600_000;
  assert.equal(await m.loadPreview(view, 's', 'p3'), null);
  assert.equal(m.knownPreview(view, 's', 'p3'), null);
  assert.equal(calls.length, 1);
});

test('an oversized picture is refused before decoding', async () => {
  let decodes = 0;
  const { m } = load({ answer: id => picture(Number(id)), decode: () => ++decodes });
  assert.ok(await m.loadPreview(view, 's', '1000000'));
  const oversized = await m.loadPreview(view, 's', '1000001');
  assert.equal(decodes, 1);
  assert.ok(oversized === null);
  assert.equal(m.shotOf({ shot: { ...picture(1000001), width: 100, height: 100 } }), null);
});

test('a store reset drops even held and in-flight pictures without reviving them later', async () => {
  let finish;
  const { m, reset, calls } = load({ answer: id => id === 'pending' ? new Promise(r => { finish = r; }) : picture() });
  await m.loadPreview(view, 's', 'shown');
  const release = m.retainPreview(view, 's', 'shown');
  const pending = m.loadPreview(view, 's', 'pending');
  reset();
  assert.equal(m.keptBytes(), 0);
  assert.equal(m.knownPreview(view, 's', 'shown'), undefined);
  finish(picture());
  assert.equal(await pending, null);
  release();
  assert.equal(m.keptBytes(), 0);
  assert.equal(m.knownPreview(view, 's', 'pending'), undefined);
  await m.loadPreview(view, 's', 'shown');
  assert.deepEqual(calls, ['shown', 'pending', 'shown']);
});

test('the kept pictures stay under a byte budget; the ones on screen stay', async () => {
  const size = 480_000; // 360 KB before base64, within the server's 400 KB cap.
  const { m, calls } = load({ answer: () => picture(size) });
  const v = {};
  const n = Math.ceil(m.PICTURE_BUDGET / size) + 4;
  await m.loadPreview(v, 's', 'shown');
  const release = m.retainPreview(v, 's', 'shown');
  for (let i = 0; i < n; i++) await m.loadPreview(v, 's', `p${i}`);
  assert.ok(m.keptBytes() <= m.PICTURE_BUDGET, `kept ${m.keptBytes()} of ${m.PICTURE_BUDGET}`);
  assert.ok(m.knownPreview(v, 's', 'shown'), 'the picture on screen is kept');
  assert.equal(m.knownPreview(v, 's', 'p0'), undefined, 'the oldest picture nobody shows went');
  assert.ok(m.knownPreview(v, 's', `p${n - 1}`), 'the newest is kept');
  release();
  const before = calls.length;
  await m.loadPreview(v, 's', 'p0');
  assert.equal(calls.length, before + 1, 'a picture that went is fetched again when it is wanted');
});
