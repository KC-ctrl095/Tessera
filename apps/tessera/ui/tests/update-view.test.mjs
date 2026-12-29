// lib/updateView.ts: what Settings → Updates says in every state, and what one press would do.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/updateView.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const v = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const now = new Date(2026, 11, 28, 12).getTime(), minutes = (n) => now - n * 60_000;
const latest = { version: '0.3.1', date: '2026-12-24', notes: [], page: 'p', manifest: 'm', signature: 's', sizes: { 'linux-x86_64-cli': 31_400_000, 'linux-x86_64-desktop': 12_600_000, 'windows-x86_64-desktop': 58_200_000, 'android-arm64': 44_800_000 } };
const status = (more = {}) => {
  const s = { current: '0.3.0', platform: 'linux-x86_64-cli', latest, checked_at: minutes(5), check: true, auto: false, way: { type: 'itself' }, computers: [], ...more };
  return { available: !!s.latest && v.newer(s.latest.version, s.current), ...s };
};
const app = (more = {}) => ({ version: '0.3.0', platform: 'linux-x86_64-desktop', way: 'itself', brings_server: false, ...more });
const look = (more = {}) => { const k = { status: status(), app: null, appStep: null, plan: null, asked: false, wrong: null, now, ...more }; return { ...v.view(k), words: v.words(k) }; };

test('later versions, by number and not by letter', () => {
  assert.ok(v.newer('0.10.0', '0.9.9') && v.newer('1.0.0', '0.99.0') && v.newer('0.3.1', '0.3'));
  assert.ok(!v.newer('0.3.0', '0.3.0') && !v.newer('0.2.9', '0.3.0') && !v.newer('nonsense', '0.0.0'));
});

test('one press: the server, this app after it, or one setup for both', () => {
  const r = (s, a) => v.reach(s && status(s), a);
  assert.deepEqual(r({}, null), { server: true, app: false, both: false });
  assert.deepEqual(r({}, app()), { server: true, app: true, both: false });
  assert.deepEqual(r({}, app({ version: '0.3.1' })), { server: true, app: false, both: false });
  assert.deepEqual(r({ current: '0.3.1' }, app()), { server: false, app: true, both: false });
  assert.deepEqual(r({}, app({ way: 'setup', brings_server: true, platform: 'windows-x86_64-desktop' })), { server: false, app: true, both: true });
  assert.deepEqual(r({ way: { type: 'by_hand', why: '' } }, app({ way: 'setup', brings_server: true, platform: 'windows-x86_64-desktop' })), { server: false, app: true, both: true });
  // Nothing a press could do: the server by hand, an app its system updates, no build for it, nothing known.
  assert.equal(r({ way: { type: 'by_hand', why: '' } }, app()), null);
  assert.equal(r({ current: '0.3.1' }, app({ way: 'none' })), null);
  assert.equal(r({ current: '0.3.1' }, app({ platform: 'plan9' })), null);
  assert.equal(r({ latest: undefined }, app()), null);
  assert.equal(r(null, app()), null);
});

test('nothing going on: up to date, not known, ready, by hand', () => {
  const day = v.day('2026-12-24');
  const same = look({ status: status({ current: '0.3.1' }) });
  assert.deepEqual([same.face, same.title, same.line, same.words], ['current', 'Tessera 0.3.1 is up to date', 'Checked 5 minutes ago', '0.3.1, up to date']);
  const failed = look({ status: status({ current: '0.3.1', problem: "GitHub can't be reached" }) });
  assert.deepEqual([failed.face, failed.title, failed.line, failed.words], ['unknown', 'Tessera 0.3.1', "GitHub can't be reached.", '0.3.1']);
  assert.equal(look({ status: status({ latest: undefined, checked_at: undefined }) }).line, 'Not checked yet');
  const ready = look();
  assert.deepEqual([ready.face, ready.title, ready.line, ready.words], ['ready', 'Tessera 0.3.1 is ready', `${day} · 31 MB`, '0.3.1 is ready']);
  assert.equal(look({ app: app() }).line, `${day} · 44 MB`);
  assert.equal(look({ app: app({ way: 'setup', brings_server: true, platform: 'windows-x86_64-desktop' }) }).line, `${day} · 58 MB`);
  assert.equal(look({ status: status({ platform: undefined }) }).line, day, 'a server that names no platform: no size rather than a wrong one');
  // A failed look says nothing against a version that is known.
  assert.equal(look({ status: status({ problem: 'x' }) }).face, 'ready');
  const hand = look({ status: status({ way: { type: 'by_hand', why: 'w' } }) });
  assert.deepEqual([hand.face, hand.press], ['by_hand', undefined]);
  const guest = look({ guest: true });
  assert.deepEqual([guest.face, guest.press, guest.elsewhere], ['ready', undefined, true], 'a web browser: shown, and pressed elsewhere');
});

test('while it runs: the server first, then this app', () => {
  const plan = { version: '0.3.1', server: 's', at: now, app: true };
  const step = (stage, percent) => look({ status: status({ step: { version: '0.3.1', stage, percent, since: now } }), app: app(), plan });
  assert.deepEqual([look({ asked: true }).title, look({ asked: true }).line, look({ asked: true }).words], ['Updating to 0.3.1', 'Starting…', 'Updating…']);
  assert.deepEqual([step('downloading', 40).line, step('downloading', 40).percent], ['Downloading…', 40]);
  assert.equal(step('waiting').line, 'Waiting for what is running to finish');
  assert.equal(step('restarting').line, 'Starting again as 0.3.1…');
  assert.deepEqual([look({ status: null, away: '0.3.1' }).title, look({ away: '0.3.1' }).line], ['Updating to 0.3.1', 'Starting again as 0.3.1…']);
  const own = (stage, a = {}, p = plan) => look({ status: status({ current: '0.3.1' }), app: app(a), appStep: { stage }, plan: p }).line;
  assert.equal(own('downloading'), 'Downloading this app…');
  assert.equal(own('restarting'), 'This app starts again as 0.3.1…');
  assert.equal(own('installing', { way: 'system' }), 'Installing… If Android asks, say yes.');
  assert.equal(own('downloading', { way: 'setup' }, { ...plan, computers: true }), 'Downloading…');
  assert.equal(own('installing', { way: 'setup' }), 'Tessera closes for a moment and opens again by itself');
  assert.equal(look({ away: '0.3.1', late: true }).face, 'late');
});

test('afterwards: it went well, it went back, this app could not', () => {
  const last = { version: '0.3.1', from: '0.3.0', at: minutes(2), ok: true, message: '' };
  const said = (l, more = {}) => look({ status: status({ current: '0.3.1', last: { ...last, ...l } }), ...more });
  assert.deepEqual([said({}).face, said({}).title], ['done', 'Updated to 0.3.1']);
  assert.equal(said({ at: minutes(30) }).face, 'current', 'half an hour later it is no news');
  assert.match(said({ at: minutes(9 * 60), by_itself: true }).line, /^Installed by itself at /);
  assert.equal(said({ at: minutes(24 * 60), by_itself: true }).face, 'current');
  assert.equal(said({ at: minutes(30) }, { done: '0.3.1' }).face, 'done');
  const back = look({ status: status({ last: { ...last, ok: false, message: "It didn't start, 0.3.0 runs again" } }) });
  assert.deepEqual([back.face, back.title, back.line, !!back.press, back.words], ['failed', "0.3.1 couldn't be installed", "It didn't start, 0.3.0 runs again.", true, 'Not updated']);
  assert.equal(look({ status: status({ last: { ...last, version: '0.3.0', ok: false, message: 'x' } }) }).face, 'ready', 'an older failure says nothing about a new version');
  assert.equal(look({ status: status({ current: '0.3.1' }), app: app(), wrong: { app: true, text: 'No room' } }).title, "This app couldn't be updated");
});

test('how long ago, and the other computers', () => {
  assert.deepEqual([0, 1, 59, 60, 47 * 60, 72 * 60].map((m) => v.ago(minutes(m), now)), ['just now', '1 minute ago', '59 minutes ago', '1 hour ago', '47 hours ago', '3 days ago']);
  const c = (state, more = {}, next = false) => v.computerSays({ id: 'a', name: 'A', version: '0.3.0', state, ...more }, next);
  assert.deepEqual([c('current'), c('ready'), c('ready', {}, true), c('updating', { percent: 30 }), c('updating'), c('offline'), c('offline', { message: 'It is paused.' }), c('by_hand', { message: 'Run this there' })],
    ['', '', 'Comes next', 'Updating… 30%', 'Updating…', 'Not connected', 'It is paused.', 'Run this there.']);
});
