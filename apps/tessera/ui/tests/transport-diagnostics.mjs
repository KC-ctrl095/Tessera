// Offline regression: execute the actual transport module with deterministic
// timers and fetch/socket doubles. No server, browser, or user settings.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from '../node_modules/typescript/lib/typescript.js';

const source = fs.readFileSync(process.argv[2] ?? new URL('../src/lib/transport.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
let now = 0, next = 1;
const timers = new Map();
let fetcher;
const heard = {};
let seen = 'hidden';
const exports = {};
vm.runInNewContext(js, {
  exports, require: (id) => {
    assert.equal(id, './util');
    return { lsGet: (_k, fallback) => fallback, lsSet() {}, uid: () => 'test' };
  },
  window: { addEventListener: (name, fn) => { heard[name] = fn; } },
  document: { addEventListener: (name, fn) => { heard[name] = fn; }, get visibilityState() { return seen; } },
  location: { origin: 'http://fixture.invalid', host: 'fixture.invalid' },
  AbortController, Date: { now: () => now }, Math,
  setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
  clearTimeout: (id) => timers.delete(id),
  fetch: (...args) => fetcher(...args),
});
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
async function advance(ms) {
  now += ms;
  for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
  await settle();
}
const server = { id: 'fixture', endpoints: ['http://fixture.invalid'], headers: {}, token: '', deviceName: 'test' };
let checks = 0;
const watchdog = setTimeout(() => { throw new Error('diagnostics blocked retry scheduling'); }, 3000);
for (const Base of [exports.WsTransport, exports.WebTransport]) {
  for (const mode of ['fetch never answers', 'body never answers']) {
    timers.clear();
    let signal;
    fetcher = async (_url, options) => {
      signal = options.signal;
      if (mode === 'fetch never answers') return new Promise(() => {}); // deliberately ignores abort
      return { status: 403, text: () => new Promise(() => {}) };
    };
    const t = new Base(true);
    let retries = 0;
    t.openSocket = async () => false;
    // Capture scheduling without actually attempting the next socket yet.
    t.scheduleRetry = function () { retries++; this.attempt++; this.setStatus({ state: 'offline', retryAt: now + 700, error: 'socket failed' }); };
    await t.loop(0, server);
    assert.equal(retries, 1, `${Base.name}: retry scheduled despite ${mode}`); checks++;
    assert.ok(signal && !signal.aborted); checks++;
    const diagnosis = t.diagnoseWsFailure(server.endpoints[0], {});
    await settle();
    if (Base === exports.WebTransport && mode === 'body never answers') {
      // The health diagnostic intentionally reads no body. It must finish
      // immediately, rather than needlessly waiting for/aborting JSON.
      assert.equal(await diagnosis, null, 'WebTransport: no body read'); checks++;
      assert.ok(!signal.aborted, 'WebTransport: already-completed diagnostic'); checks++;
    } else {
      await advance(2000);
      assert.equal(await diagnosis, null, `${Base.name}: diagnostic deadline`); checks++;
      assert.ok(signal.aborted, `${Base.name}: abort includes body reads`); checks++;
    }
    await t.disconnect();
  }
  timers.clear();
  let signal;
  let respond;
  fetcher = (_url, options) => {
    signal = options.signal;
    return new Promise((resolve) => { respond = resolve; });
  };
  const t = new Base(true);
  t.openSocket = async () => false;
  t.scheduleRetry = function () { this.attempt++; this.setStatus({ state: 'offline', error: 'old attempt' }); };
  await t.loop(0, server);
  await t.disconnect();
  assert.ok(signal.aborted, `${Base.name}: disconnect cancels diagnostic`); checks++;
  respond({ status: 403, text: async () => '{"message":"stale diagnostic"}' });
  await settle();
  assert.equal(t.status.state, 'disconnected'); checks++;
  assert.equal(t.status.error, null, `${Base.name}: old diagnostic cannot update new generation`); checks++;

  // Exercise the REAL retry timer too: neither a hung fetch nor its body
  // may stop the next socket attempt, and that attempt aborts stale diagnostics.
  timers.clear();
  const signals = [];
  fetcher = async (_url, options) => { signals.push(options.signal); return new Promise(() => {}); };
  const retrying = new Base(true);
  let socketAttempts = 0;
  retrying.openSocket = async () => { socketAttempts++; return false; };
  await retrying.loop(0, server);
  assert.equal(retrying.status.state, 'offline'); checks++;
  assert.ok(retrying.status.retryAt); checks++;
  await advance(1000);
  assert.equal(socketAttempts, 2, `${Base.name}: real retry is not blocked`); checks++;
  assert.ok(signals[0].aborted, `${Base.name}: next attempt cancels stale diagnostic`); checks++;
  await retrying.disconnect();
}
// Signed out is what the server itself says, in its own words. A proxy on the way that wants a login, or a server
// that is away, never empties a device.
for (const [who, answer, out] of [
  ['the server', { status: 401, text: async () => 'invalid or revoked token' }, true],
  ['a proxy', { status: 401, text: async () => '<html>Sign in</html>' }, false],
  ['a proxy with an explanation', { status: 401, text: async () => '{"message":"Sign in first"}' }, false],
  ['a server that is starting', { status: 503, text: async () => 'invalid or revoked token' }, false],
]) {
  timers.clear();
  fetcher = async () => answer;
  const t = new exports.WsTransport(true);
  let tries = 0;
  t.openSocket = async () => { tries++; return false; };
  await t.loop(0, server);
  await settle();
  assert.equal(!!t.status.signedOut, out, `${who}: signed out`); checks++;
  await advance(60_000);
  assert.equal(tries, out ? 1 : 2, `${who}: ${out ? 'no more tries' : 'tried again'}`); checks++;
  await t.disconnect();
}
// How often it tries: every two seconds while somebody may be looking, gently otherwise, and at once for a key, the app
// in front again, or a network that is back.
for (const Base of [exports.WsTransport, exports.WebTransport]) {
  timers.clear();
  fetcher = async () => { throw new Error('no network'); };
  const t = new Base(true);
  t.getConfig = async () => ({ servers: [server], active: server.id });
  let tries = 0, hangs = false;
  t.openSocket = () => { tries++; return hangs ? new Promise(() => {}) : Promise.resolve(false); };
  const during = async (ms) => { const from = tries; for (let i = 0; i < ms / 100; i++) await advance(100); return tries - from; };
  seen = 'hidden';
  await t.connect(); await settle();
  await during(60_000);
  const away = await during(60_000);
  assert.ok(away >= 3 && away <= 5, `${Base.name}: gentle while nobody looks (${away} in a minute)`); checks++;
  seen = 'visible';
  assert.equal(await (heard.visibilitychange(), during(100)), 1, `${Base.name}: at once when it is in front again`); checks++;
  const looking = await during(60_000);
  assert.ok(looking >= 25 && looking <= 36, `${Base.name}: every two seconds in front (${looking} in a minute)`); checks++;
  seen = 'hidden';
  await during(60_000);
  assert.equal(await (heard.keydown(), during(100)), 1, `${Base.name}: at once for a key`); checks++;
  for (let i = 0, from = tries; i < 10; i++) { heard.keydown(); await during(100); if (i === 9) assert.ok(tries - from <= 1, `${Base.name}: not for each letter`); } checks++;
  hangs = true;
  await during(30_000);
  assert.equal(await (heard.online(), during(100)), 1, `${Base.name}: a network that is back doesn't wait for a try that hangs`); checks++;
  await t.disconnect();
}
clearTimeout(watchdog);
console.log(`transport diagnostics: ${checks} checks passed`);
