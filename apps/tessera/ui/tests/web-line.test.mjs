// How a browser at /web/ gets to its first answers: what it says before it has to wait for the server, and that packed
// messages are heard in the order they were said. The real transport; the socket and the sealing are stand-ins (the real
// sealing is proven against the server in crates/server/tests/web_access.rs and tests/e2e/web-access).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import zlib from 'node:zlib';
import ts from 'typescript';

const read = name => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
const load = async code => import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText).toString('base64')}`);
const swap = (text, a, b) => { assert.ok(text.includes(a), a); return text.replace(a, () => b); };

const e2e = read('e2e');
const unpacking = e2e.slice(e2e.indexOf('/** What this browser can unpack'), e2e.indexOf('export interface Channel'));

let pages = 0;
/** The transport with a socket whose server is `server(line)`; `line.say(frame)` answers. Frames are {say} or {packed}. */
async function browser(server) {
  let code = swap(read('transport'), 'import { lsGet, lsSet } from "./util";', `
    const window = new EventTarget(), document = new EventTarget(), location = { origin: 'https://home.test', host: 'home.test' };
    const kept = { 'tessera.web': { token: 'login', deviceId: 'd', deviceName: 'Browser', serverKey: 'key', name: 'Home' } };
    const lsGet = (k, or) => kept[k] ?? or, lsSet = (k, v) => { kept[k] = v; };
    export const seen = [];
    let line;
    export const say = (frame) => line.onmessage({ data: new TextEncoder().encode(JSON.stringify(frame)).buffer });
    const WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      constructor(url) { line = this; seen.push(['open', url]); server.opened?.(this, url); }
      up() { this.readyState = 1; this.onopen?.(); }
      close() { this.readyState = 3; this.onclose?.({ reason: '' }); }
      send(raw) { const got = typeof raw === 'string' ? raw : new TextDecoder().decode(raw); seen.push(['send', got]); server.got?.(got, this); }
    };
    const server = globalThis.__server;
    ${unpacking.replaceAll('export ', '')}
    const lib = {
      handshake: () => ({
        message: 'first+/=',
        finish: () => ({ handshakeHash: 'hash', sealer: { seal: (m) => [m] }, opener: { packed: false, unpacks: false, open(f) {
          const { say, packed } = JSON.parse(new TextDecoder().decode(f));
          this.packed = packed !== undefined;
          return this.packed ? Uint8Array.from(atob(packed), (c) => c.charCodeAt(0)) : new TextEncoder().encode(JSON.stringify(say));
        } } }),
      }),
      prove: async () => 'proof', unb64: (x) => x, b64: (x) => x, fingerprint: () => 'print', unpacks, unpack,
    };
  `);
  code = swap(code, 'import("./e2e"))', 'Promise.resolve(lib))');
  globalThis.__server = server;
  return load(`${code}\n// ${++pages}`); // (The same text would be the same page.)
}
const until = async (what) => { for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(what()); };

test('all the start asks goes out in its order, before the answer to the login', async () => {
  const { WebTransport, seen, say } = await browser({ opened: (line) => queueMicrotask(() => { line.up(); say({ say: 'handshake' }); }) });
  // What the page tells of itself comes first: the server answers the chats by it. One a later page tells of goes the same way.
  const store = read('store'), from = store.search(/^export function bootstrap\(/m);
  const told = [...store.slice(from, store.indexOf('api.listSessionPage(', from)).matchAll(/rpc\("(\w+)"/g)].map(([, m]) => m);
  assert.ok(told.includes('negotiate_events'), `${told}`);
  const start = [...told, 'negotiate_something_later', 'hello', 'list_session_page', 'list_bots', 'get_session_page'];
  const line = new WebTransport();
  let asked = 0;
  line.onStatus((s) => { if (s.epoch && !asked++) for (const method of start) void line.call({ method, params: {} }).catch(() => {}); });
  await line.connect();
  await until(() => seen.length >= 3 + start.length);
  assert.deepEqual(seen.slice(3).map(([, m]) => JSON.parse(m).method), start);
  await line.disconnect();
});

test('the page asks right behind its login, without waiting for the answer to it', async () => {
  const states = [];
  const { WebTransport, seen, say } = await browser({ opened: (line) => queueMicrotask(() => { line.up(); say({ say: 'handshake' }); }) });
  const line = new WebTransport();
  const asked = [];
  line.onStatus((s) => {
    states.push([s.state, !!s.epoch]);
    if (s.epoch && !asked.length) for (const method of ['hello', 'list_session_page', 'get_session_page']) asked.push(line.call({ method, params: {} }));
  });
  await line.connect();
  await until(() => seen.length >= 6);
  // One address with the handshake in it, the handshake again, the login, the questions: nobody was waited for since.
  assert.deepEqual(seen[0], ['open', 'wss://home.test/web/api/secure?first=first%2B%2F%3D']);
  assert.equal(seen[1][1], 'first+/=');
  assert.deepEqual(JSON.parse(seen[2][1]), { token: 'login', proof: 'proof', unpacks: { from: 2048 } });
  assert.deepEqual(seen.slice(3).map(([, m]) => JSON.parse(m).method), ['hello', 'list_session_page', 'get_session_page']);
  // What changes something waits until the server has let us in.
  let sent = false;
  const change = line.call({ method: 'create_session', params: {} }).then(() => { sent = true; });
  await assert.rejects(line.call({ method: 'send', params: {} }, new AbortController().signal), { code: 'not_sent' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(seen.length, 6);
  say({ say: { ok: true } });
  await until(() => seen.length === 7);
  assert.equal(JSON.parse(seen[6][1]).method, 'create_session');
  for (const [, m] of seen.slice(3)) say({ say: { id: JSON.parse(m).id, result: JSON.parse(m).method } });
  assert.deepEqual(await Promise.all(asked), ['hello', 'list_session_page', 'get_session_page']);
  await change;
  assert.ok(sent);
  assert.deepEqual(states.filter(([, epoch]) => epoch), [['connecting', true], ['connected', true]]);
  await line.disconnect();
});

test('a login that is refused leaves no question open and signs out as before', async () => {
  const { WebTransport, seen, say } = await browser({ opened: (line) => queueMicrotask(() => { line.up(); say({ say: 'handshake' }); }) });
  const line = new WebTransport();
  let asked, last;
  line.onStatus((s) => { last = s; if (s.epoch && !asked) asked = line.call({ method: 'hello' }).then(() => 'answered', (e) => e.code); });
  await line.connect();
  await until(() => seen.length >= 4);
  say({ say: { ok: false, error: { message: 'this device was revoked' } } });
  assert.equal(await asked, 'transport');
  assert.equal(last.state, 'offline');
  assert.equal(last.signedOut, true);
  assert.equal(seen.length, 4);
});

test('packed messages are heard in the order they were said', async () => {
  const { WebTransport, seen, say } = await browser({ opened: (line) => queueMicrotask(() => { line.up(); say({ say: 'handshake' }); }) });
  const line = new WebTransport(), heard = [];
  line.onEvent((e) => heard.push(e.n));
  let up = false;
  line.onStatus((s) => { up = s.state === 'connected'; });
  await line.connect();
  await until(() => seen.length >= 3);
  say({ say: { ok: true } });
  assert.ok(up);
  const pack = (n, size) => ({ packed: zlib.deflateRawSync(JSON.stringify({ event: { type: 'x', n, text: 'Grüße '.repeat(size) } })).toString('base64') });
  // A long one, a short one, one as it is: each would be ready before the one in front of it.
  say({ say: { event: { type: 'x', n: 0 } } });
  assert.deepEqual(heard, [0], 'at once, nothing in front of it');
  say(pack(1, 400_000)); say(pack(2, 10)); say({ say: { event: { type: 'x', n: 3 } } }); say(pack(4, 50_000)); say({ say: { event: { type: 'x', n: 5 } } });
  await until(() => heard.length === 6);
  assert.deepEqual(heard, [0, 1, 2, 3, 4, 5]);
  say({ say: { event: { type: 'x', n: 6 } } });
  assert.deepEqual(heard.at(-1), 6, 'and at once again after them');
  // One that can't be unpacked ends the connection, as one that was tampered with does.
  say({ packed: btoa('not packed at all') });
  await until(() => !up);
  await line.disconnect();
});

test('a message is never unpacked beyond the limit', async () => {
  const { unpack } = await load(unpacking);
  const zeros = zlib.deflateRawSync(Buffer.alloc(20 << 20, 48));
  assert.ok(zeros.length < 30_000);
  assert.equal((await unpack(zeros, 20 << 20)).length, 20 << 20);
  await assert.rejects(unpack(zeros, (20 << 20) - 1), /message too large/);
  await assert.rejects(unpack(zeros.subarray(0, 1000)));
});

test('after a message that could not be unpacked the page asks for no more of them', async () => {
  const { unpack, unpacks } = await load(`${unpacking}\n// a page of its own`);
  assert.deepEqual(unpacks(), { from: 2048 });
  const whole = zlib.deflateRawSync('Grüße '.repeat(1000));
  assert.equal(await unpack(whole), 'Grüße '.repeat(1000));
  assert.deepEqual(unpacks(), { from: 2048 });
  // The server would answer the same question with the same bytes, for ever.
  await assert.rejects(unpack(whole.subarray(0, whole.length - 3)));
  assert.equal(unpacks(), undefined);
});
