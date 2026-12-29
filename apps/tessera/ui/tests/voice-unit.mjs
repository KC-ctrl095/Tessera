// Pure voice logic in Node, no audio devices, servers, downloads or paid calls.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { lexBlocks } from './fixtures/voice-markdown.mjs';
globalThis.__voiceLexBlocks = lexBlocks;
const unitSource = source => source.replace('import { lexBlocks } from "../markdown";', 'const lexBlocks = globalThis.__voiceLexBlocks;');
import { completion, tools, transcript, turnAnswers } from './fixtures/transcript.mjs';
const load = async path => {
  const source = fs.readFileSync(path === '../src/lib/voice.ts' && process.env.VOICE_BASE_CAPTURE || new URL(path, import.meta.url), 'utf8');
  const code = ts.transpileModule(unitSource(source), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
};
const { compose, Pauses, sentence, spoken, echo, Overlap, onlyFillers, pickVoice, voiceQuality, deviceSpeaks, serverMaySpeak } = await load('../src/lib/voice/flow.ts');
const voice = await load('../src/lib/voice.ts');
const { wav, startRecording } = voice;
let count = 0;
const check = (name, fn) => { if (process.env.VOICE_CASE && !name.startsWith(process.env.VOICE_CASE)) return; fn(); count++; console.log(`ok ${name}`); };
check('a delayed loudspeaker copy is removed from the words but an unrelated voice stays', () => {
  let seed = 42;
  const noise = () => ((seed = seed * 16807 % 2147483647) / 2147483647 - .5) * .4;
  const speaker = Float32Array.from({ length: 16384 }, (_, i) => Math.sin(i * .18 + .00008 * i * i) * .18 + noise());
  const near = Float32Array.from({ length: 1920 }, () => noise() * .4);
  const mic = near.map((x, i) => x + .6 * speaker[i + 9701]);
  const clean = mic.slice();
  voice.removeEcho?.(clean, speaker);
  const error = x => x.reduce((s, v, i) => s + (v - near[i]) ** 2, 0);
  assert.ok(error(clean) < .01 * error(mic), 'echo left in the first word');
  const only = near.slice();
  voice.removeEcho(only, speaker);
  assert.deepEqual(only, near);
});
check('silence never sends', () => { const p = new Pauses(); assert.deepEqual(p.tick(0, 2000), { interrupt: false, finish: false, discard: false }); });
check('short click cannot barge in', () => { const p = new Pauses(); p.tick(.5, 1000); assert.equal(p.tick(0, 1100).interrupt, false); });
check('starved page: one new sample cannot complete a stale onset', () => {
  const p = new Pauses(); p.tick(.5, 1000);
  assert.equal(p.tick(.5, 1800).interrupt, false);
  assert.equal(p.candidate, false);
});
check('starved page: audio from six actual frames counts even if the UI catches up at once', () => {
  const p = new Pauses();
  for (let i = 1; i <= 6; i++) p.tick(.5, 1000 + i, false, '', false, 0, true, 40);
  assert.equal(p.hasSpeech, true);
});
check('sustained speech barges in', () => { const p = new Pauses(); for (let now = 1000; now < 1480; now += 40) p.tick(.5, now); assert.equal(p.tick(.5, 1480).interrupt, true); });
check('120ms of sustained speech interrupts but a brief transient does not', () => { const p = new Pauses(); p.tick(.5, 1000, true); p.tick(.5, 1040, true); assert.equal(p.tick(.5, 1079, true, "", false, 0, true, 39).interrupt, false); assert.equal(p.tick(.5, 1080, true, "", false, 0, true, 1).interrupt, true); });
check('a complete unpunctuated thought ends before a fragment or a short answer', () => {
  for (const [text, hold, endpoint, english] of [
    ['tell me something about the moon tonight', 720, false, true],
    ['tell me something about the moon tonight', 680, true, true],
    ['this is something i would like to know', 1360, true, true],
    ['milk bread and', 1360, true, true], ['done', 1360, true, true],
    ['quelque chose de nouveau sur la lune', 1000, true, false],
  ]) {
    const p = new Pauses();
    for (let t = 1000; t <= 1480; t += 80) p.tick(.5, t);
    assert.equal(p.tick(0, 1480+hold-1, false, text, endpoint, 0, english).finish, false, text);
    assert.equal(p.tick(0, 1480+hold, false, text, endpoint, 0, english).finish, true, text);
  }
});
check('a click or short cough is discarded rather than sent', () => {
  const p = new Pauses(); p.tick(.6, 1000); p.tick(.6, 1080);
  const stop = p.tick(0, 2080); assert.equal(stop.finish, false); assert.equal(stop.discard, true);
});
check('playback guard needs higher residual signal than normal listening', () => {
  const p = new Pauses(); for(let t = 1000; t <= 1500; t += 80) assert.equal(p.tick(.15, t, true).interrupt, false);
  assert.equal(p.heard, false);
});
check('reset prevents repeat sends', () => { const p = new Pauses(); p.tick(.5, 1000); p.reset(); assert.equal(p.tick(0, 4000).finish, false); });
check('long turns are bounded', () => { const p = new Pauses(); for (let t = 1000; t < 121000; t += 40) assert.equal(p.tick(.5, t).finish, false); assert.equal(p.tick(.5, 121000).finish, true); });
check('partial sentence waits', () => assert.equal(sentence('An unfinished answer', false), null));
check('stream extracts one sentence', () => assert.deepEqual(sentence('First answer. Another answer', false), { text: 'First answer. ', used: 14 }));
check('final tail is spoken', () => assert.deepEqual(sentence('unfinished answer', true), { text: 'unfinished answer', used: 17 }));
check('chunks bounded to engine limit', () => assert.ok(sentence('word '.repeat(1000), false).used <= 600));
check('markdown not read literally', () => assert.equal(spoken('**Read** [this](https://example.com) ```secret code```'), 'Read example.com The code is in the chat.'));
check('streaming code is never read across partial sentences', () => {
  assert.equal(sentence('```js\nOne. Two.\n', false), null);
  const whole = '```js\nOne. Two.\n```\nNext.';
  const part = sentence(whole, false);
  assert.equal(part.text, 'The code is in the chat.'); assert.equal(whole.slice(part.used), 'Next.');
});
check('an address and its path are never read as distinct sentences', () => {
  const part = sentence('See [this](https://example.com/pages?a=4.2). Next', false);
  assert.equal(spoken(part.text), 'See example.com.');
});
check('playback echo ignored', () => assert.equal(echo('this is the answer', 'Here, this is the answer.'), true));
check('new question not echo', () => assert.equal(echo('stop now I have a question', 'Here is the answer.'), false));
check('tiny echo match not overfiltered', () => assert.equal(echo('no', 'No problem'), false));
check('WAV mono PCM header and downsample', () => { const b = Buffer.from(wav(new Float32Array(48000).fill(.5), 48000), 'base64'); assert.equal(b.length, 32044); assert.equal(b.subarray(0, 4).toString(), 'RIFF'); assert.equal(b.readUInt32LE(24), 16000); assert.equal(b.readUInt16LE(22), 1); assert.equal(b.readUInt16LE(34), 16); assert.equal(b.readInt16LE(44), 16384); });
check('WAV clamps samples', () => { const b = Buffer.from(wav(new Float32Array([-2, 2]), 16000), 'base64'); assert.equal(b.readInt16LE(44), -32768); assert.equal(b.readInt16LE(46), 32767); });
check('an advisory endpoint does not shorten quiet', () => {
  for (const [text, delay] of [['Can you help me this afternoon?', 680], ['Milk, bread,', 1360], ['I was thinking because', 1360]]) {
    const p = new Pauses();
    for (let t = 1000; t <= 1560; t += 40) p.tick(.5, t);
    assert.equal(p.tick(0, 1560 + delay - 1, false, text, true).finish, false);
    assert.equal(p.tick(0, 1560 + delay, false, text, true).finish, true);
  }
});
check('loud output raises the interruption floor for residual echo', () => {
  const p = new Pauses();
  for (let t = 1000; t < 1600; t += 40) assert.equal(p.tick(.28, t, true, '', false, .8).interrupt, false);
  for (let t = 1600; t < 1680; t += 40) assert.equal(p.tick(.6, t, true, '', false, .8).interrupt, false);
  assert.equal(p.tick(.6, 1680, true, '', false, .8).interrupt, true);
});
check('only the opening plain clause can be spoken before punctuation', () => {
  const text = 'The moon keeps the same face toward us, which';
  assert.equal(sentence(text, false), null);
  const part = sentence(text, false, true);
  // The comma stays: a full stop would drop the voice as if the sentence ended.
  assert.equal(part.text, 'The moon keeps the same face toward us,');
  assert.equal(text.slice(part.used), 'which');
  assert.equal(sentence('See [these notes](https://example.com), and', false, true), null);
  assert.equal(sentence('```js\nThe moon keeps the same face, which', false, true), null);
});
check('a long opening splits at a natural break and preserves names, numbers and quotes', () => {
  const first = 'The moon keeps the same face toward us';
  const text = `${first} because it spins around the Earth.`;
  const part = sentence(text, false, true);
  assert.equal(part.text, first);
  assert.equal(text.slice(part.used), 'because it spins around the Earth.');
  for (const unsafe of [
    'The meal for the party came from Smith and Jones Market ',
    'They read every line of the speech “Here and now we can ',
    'Travel takes nearly one hour and reaches platform 2 and more ',
  ]) assert.equal(sentence(unsafe, false, true), null, unsafe);
});
const flowSource = fs.readFileSync(new URL('../src/lib/voice/flow.ts', import.meta.url), 'utf8');
const flowCode = ts.transpileModule(unitSource(flowSource), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const flowUrl = `data:text/javascript;base64,${Buffer.from(flowCode).toString('base64')}`;
let controllerSource = fs.readFileSync(new URL('../src/lib/voice/conversation.ts', import.meta.url), 'utf8');
controllerSource = controllerSource.replace(/^import \{ api, type SessionState.* from "\.\.\/store";$/m, 'const api = globalThis.__voiceFixture.api;');
controllerSource = controllerSource.replace(/import \{ (.*) \} from "\.\.\/(transcript|tools|completion)";/g, (_, names, mod) => `const { ${names} } = globalThis.__voiceFixture.${mod};`);
controllerSource = controllerSource.replace('from "./flow";', `from ${JSON.stringify(flowUrl)};`);
controllerSource = controllerSource.replace('import { android, listen, playback, support, type Input, type Playback } from "./engines";', 'const { listen, playback, support } = globalThis.__voiceFixture; const android = () => !!globalThis.__voiceFixture.android;');
if (controllerSource.includes('"./engines"')) throw new Error('the engines import of conversation.ts changed: update this fixture');
controllerSource = controllerSource.replace('import { phraseLimitMs } from "../voice";', 'const phraseLimitMs = 120_000;');
controllerSource = controllerSource.replace('import { LiveListen } from "./live";', 'const LiveListen = globalThis.__voiceFixture.LiveListen;');
// The controller asks for a line of speech with the same text, engine and stop signal as before.
controllerSource = controllerSource.replace('import { speakLine, type Speech } from "./speech";', 'const speakLine = (...args) => globalThis.__voiceFixture.api.speak(...args);');
if (controllerSource.includes('"./speech"')) throw new Error('the speech import of conversation.ts changed: update this fixture');
const code = ts.transpileModule(controllerSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const settle = () => new Promise(r => setTimeout(r, 0));
async function scenario(name, body, expectedErrors = 0, fullView = false) {
  if (process.env.VOICE_CASE && !name.startsWith(process.env.VOICE_CASE)) return;
  const fixture = { completion, tools, transcript, engine: 'auto', calls: [], views: [], drafts: [], sends: [], errors: [], canceled: 0, interrupted: 0, talking: [], plays: [], words: null, local: { listen: true, speak: true, natural: true } };
  const config = () => ({ engine: fixture.engine, enabled: false, openai_key: false, openrouter_key: !!fixture.routerKey, keep_audio: false, language: 'en', server: { state: 'ready', listen: true, speak: true, live: false, ...fixture.server } });
  fixture.api = {
    getVoice: async () => fixture.configWait ? fixture.configWait.promise : config(),
    installVoice: async () => { fixture.calls.push('install'); return config(); },
    transcribe: async (...args) => { fixture.calls.push(['transcribe', ...args]); fixture.atTranscribe = fixture.released; return fixture.transcribeWait ? fixture.transcribeWait.promise : { text: 'Recognized speech' }; },
    speak: async (...args) => { fixture.calls.push(['speak', ...args]); return fixture.speakWait ? fixture.speakWait.promise : { audio: 'fake', mime: 'audio/wav' }; },
  };
  fixture.api.cancelVoice = () => {};
  fixture.support = async () => fixture.local;
  fixture.listen = async (lang, device, words, failed, signal, level) => { fixture.meter = level; if (fixture.listenError) throw new Error(fixture.listenError); if (device && fixture.deviceError) throw new Error(fixture.deviceError); fixture.inputFailed = failed; fixture.inputSignal = signal; fixture.calls.push(['listen', device]); fixture.words = words; const input = { cancel: () => fixture.canceled++, finish: () => words('Final words', true) }; if (!device) input.recorder = { level: () => 0, tailStart: () => 0, reset() {}, cut() { const clip = this.snapshot(); fixture.audio = undefined; return () => clip; }, snapshot: () => ({ audio: fixture.audio ?? 'fake', mime: 'audio/wav', ms: 1000 }), async stop() { fixture.released = true; return this.snapshot(); }, cancel() {} }; return fixture.inputWait ? fixture.inputWait.promise : input; };
  fixture.LiveListen = class {
    constructor(_rec, _language, words, failed, onset) { fixture.liveWords = words; fixture.liveFailed = failed; this.started = onset !== undefined; }
    begin() { this.started = true; }
    pump() {} close() {} async end() { return fixture.liveEnd; }
  };
  fixture.playback = () => ({
    // A real player reports its sound again when a hold ends (`resumes`, for the calls that follow the sound).
    duck(value) { if (fixture.duckRefuse) return false; (fixture.ducks ??= []).push(value); if (!value && fixture.resumes) fixture.resumeAudio?.(); return true; },
    soften(value) { (fixture.softs ??= []).push(value); },
    // What the loudspeaker plays now (root mean square), for the calls that follow the sound.
    power() { return fixture.outPower ?? 0; },
    async play(text, _audio, started) {
      const wait = defer(); fixture.playWait = wait;
      fixture.startAudio = () => { fixture.plays.push(text); started?.(); };
      fixture.resumeAudio = () => started?.();
      if (!fixture.delayAudio) fixture.startAudio();
      return wait.promise;
    },
    cancel() { fixture.audioCancels = (fixture.audioCancels ?? 0) + 1; fixture.startAudio = null; fixture.playWait?.resolve(); },
    dispose() { this.cancel(); },
  });
  globalThis.__voiceFixture = fixture;
  globalThis.document = { get visibilityState() { return fixture.hidden ? 'hidden' : 'visible'; } };
  // A fresh module captures one isolated set of fake engines; all controller code is the real file.
  const { Conversation } = await import(`data:text/javascript;base64,${Buffer.from(code + `\n// fixture ${count}`).toString('base64')}`);
  const c = new Conversation({ inFront: () => !fixture.hidden && fixture.focused !== false, view: v => fixture.views.push(v), draft: t => fixture.drafts.push(t), send: async t => { fixture.sends.push(t); await fixture.sendWait?.promise; }, interrupt: talking => { fixture.interrupted++; fixture.talking.push(talking); }, error: e => fixture.errors.push(String(e)) }, fullView);
  fixture.current = () => fixture.views.at(-1)?.phase;
  try { await body(c, fixture, config); await settle(); assert.equal(fixture.errors.length, expectedErrors, fixture.errors.join('; ')); count++; console.log(`ok ${name}`); } finally { c.stop(); }
}
const assistant = (text, seq = 1) => ({ seq, kind: 'assistant', stop: 'stop', content: [{ type: 'text', text }] });
const answer = text => session(null, false, [assistant(text)]);
const session = (text, ended = false, entries = [], status = 'running') => ({ info: { id: 'test', status }, entries, running: {}, streaming: text === null ? null : { startedAt: 1, content: [{ type: 'text', text }], ended } });
for (const [label, prep, age, hidden, starts, last] of [
  ['partial download stalls after basic speech is ready', 'getting_ready', 5000, false, false, 'offline'],
  ['ready at 5 seconds', 'getting_ready', 5000, false, true],
  ['ready at 90 seconds', 'getting_ready', 90000],
  ['hidden chat', 'getting_ready', 5000, true],
  ['waiting for free space', 'low_disk', 5000],
  ['waiting for an unmetered connection', 'metered', 5000],
  ['waiting for a connection', 'offline', 5000],
]) await scenario(`first tap: ${label}`, async (c, f, config) => {
  f.engine = 'server';
  const now = Date.now, tapped = now(), timer = globalThis.setTimeout;
  let poll;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => ms === 1000 ? (poll = fn) : timer(fn, ms, ...args);
    f.api.getVoice = async () => ({ ...config(), server: { state: 'missing', preparation: prep } });
    const pending = c.start(true);
    await settle();
    assert.equal(f.calls.length, 0);
    if (prep !== 'getting_ready') {
      assert.equal(f.current(), 'idle');
      assert.ok(f.views.at(-1).note.includes(label));
    }
    Date.now = () => tapped + age;
    f.hidden = hidden;
    f.api.getVoice = async () => { const next = config(); next.server.preparation = last; return next; };
    poll(); await pending; await settle();
    assert.equal(f.calls.length, starts ? 1 : 0);
    assert.equal(f.current(), starts ? 'listening' : 'idle');
    if (!starts) assert.equal(f.views.at(-1).note, 'Voice is ready. Tap the mic to start.');
  } finally { Date.now = now; globalThis.setTimeout = timer; }
});
await scenario('first tap: permission grant starts voice before focus returns', async (c, f) => {
  f.inputWait = defer();
  const now = Date.now, tapped = now();
  try {
    const pending = c.start(true);
    await settle();
    assert.deepEqual(f.calls, [['listen', true]]);
    assert.equal(f.current(), 'starting');
    // The fake permission prompt takes focus, then answers before focus returns.
    f.focused = false;
    Date.now = () => tapped + 5000;
    f.inputWait.resolve({ cancel: () => f.canceled++ });
    await pending;
    assert.equal(f.current(), 'listening');
    assert.equal(f.views.at(-1).mic, true);
    assert.equal(f.inputSignal.aborted, false);
    assert.equal(f.canceled, 0);
  } finally { Date.now = now; }
});
await scenario('a hidden page releases a fresh microphone grant', async (c, f) => {
  f.inputWait = defer();
  const pending = c.start(true);
  await settle();
  assert.equal(f.current(), 'starting');
  f.hidden = true;
  f.inputWait.resolve({ cancel: () => f.canceled++ });
  await pending;
  assert.equal(f.current(), 'idle');
  assert.equal(f.canceled, 1);
  assert.ok(f.inputSignal.aborted);
  assert.equal(f.sends.length, 0);
});
await scenario('a late microphone grant is released without listening', async (c, f) => {
  f.inputWait = defer();
  const now = Date.now, tapped = now();
  try {
    const pending = c.start(true);
    await settle();
    Date.now = () => tapped + 90000;
    f.inputWait.resolve({ cancel: () => f.canceled++ });
    await pending;
    assert.equal(f.canceled, 1);
    assert.equal(f.current(), 'idle');
    assert.ok(f.inputSignal.aborted);
    assert.equal(f.sends.length, 0);
  } finally { Date.now = now; }
});
await scenario('offline default uses no server speech', async (c, f) => { await c.start(true); assert.deepEqual(f.calls, [['listen', true]]); f.words('Hello', true); await settle(); assert.deepEqual(f.sends, ['Hello']); assert.equal(f.current(), 'waiting'); });
await scenario('dictation interim words never send', async (c, f) => { await c.start(false, undefined, 'Prefix ', ' suffix'); f.words('live words', false); assert.equal(f.drafts.at(-1), 'Prefix live words suffix'); assert.equal(f.sends.length, 0); c.finish(); assert.equal(f.current(), 'idle'); assert.equal(f.sends.length, 0); });
await scenario('hold to send uses final words', async (c, f) => { await c.start(false); c.finish(true); await settle(); assert.deepEqual(f.sends, ['Final words']); });
await scenario('start canceled before microphone never opens', async (c, f, cfg) => { f.configWait = defer(); const pending = c.start(true); c.stop(); f.configWait.resolve(cfg()); await pending; assert.equal(f.calls.length, 0); assert.equal(f.current(), 'idle'); });
await scenario('a cancelled start cannot change where the current conversation sends audio', async (c, f, config) => {
  const old = f.configWait = defer(), cancelled = c.start(true);
  f.configWait = undefined; f.engine = 'server';
  await c.start(true);
  old.resolve({ ...config(), engine: 'openrouter', openrouter_key: true }); await cancelled;
  c.update(answer('Read this line.')); await settle();
  assert.equal(f.calls.find(x => x[0] === 'speak')[2], 'server');
  c.transcribe(c.generation); await settle();
  assert.equal(f.calls.find(x => x[0] === 'transcribe')[3], 'server');
});
await scenario('late microphone is canceled', async (c, f) => { f.inputWait = defer(); const pending = c.start(true); await settle(); c.stop(); assert.equal(f.inputSignal.aborted, true); f.inputWait.resolve({ cancel: () => f.canceled++ }); await pending; assert.equal(f.canceled, 1); assert.equal(f.current(), 'idle'); });
await scenario('existing streamed answer never replays on voice start', async (c, f) => { const existing = session('An earlier answer.', true, [], 'idle'); await c.start(true, existing); c.update(existing); assert.equal(f.plays.length, 0); f.words('New question', true); await settle(); c.update(existing); assert.equal(f.plays.length, 0); });
await scenario('a complete sentence plays before the plain answer ends', async (c, f) => {
  const old = assistant('Old history.');
  await c.start(true, session(null, false, [old], 'idle'));
  const live = session('First answer. More', false, [old]);
  c.update(live); await settle(); assert.deepEqual(f.plays, ['First answer.']);
  live.streaming.ended = true; c.update(live); assert.deepEqual(f.plays, ['First answer.']);
  c.update(session(null, false, [old, assistant('First answer. More', 2)], 'idle'));
  f.playWait.resolve(); await settle(); assert.deepEqual(f.plays, ['First answer.', 'More']);
  f.playWait.resolve(); await settle(); assert.equal(f.current(), 'listening');
});
await scenario('speaks a retained answer before its sign-off, once', async (c, f) => {
  const { entries, answer } = turnAnswers.find(x => x.name === 'bookkeeping');
  await c.start(true);
  c.update(session(null, false, entries)); await settle();
  assert.deepEqual(f.plays, []);
  const done = session(null, false, entries, 'idle');
  c.update(done); c.update(done); await settle();
  for (let i = 0; i < 3; i++) { f.playWait.resolve(); await settle(); }
  assert.equal(f.plays.join(' '), answer.join(' '));
});
await scenario('a short answer with a tool speaks before a later streamed closing line', async (c, f) => {
  const { entries, answer } = turnAnswers.find(x => x.name === 'judge-3');
  await c.start(true);
  c.update(session(null, false, entries.slice(0, -1))); await settle();
  c.update(session(answer[1], false, entries.slice(0, -1))); await settle();
  assert.deepEqual(f.plays, []);
  c.update(session(null, false, entries, 'idle')); await settle();
  assert.deepEqual(f.plays, answer.slice(0, 1));
  f.playWait.resolve(); await settle();
  assert.deepEqual(f.plays, answer);
});
await scenario('a deliberate answer held for tools is spoken before the check result', async (c, f) => {
  const { entries, answer } = turnAnswers.find(x => x.name === 'voice-held-deliberate-answer');
  await c.start(true);
  c.update(session(null, false, entries)); await settle();
  assert.deepEqual(f.plays, []);
  const done = session(null, false, entries, 'idle');
  c.update(done); c.update(done); await settle();
  for (let i = 0; i < 5; i++) { f.playWait.resolve(); await settle(); }
  assert.equal(f.plays.join(' '), answer.join(' '));
});
await scenario('barge-in holds the reply on words and ends the turn only when they are sent', async (c, f) => {
  await c.start(true); c.update(answer('An answer.')); await settle();
  f.words('Wait I have another question', false);
  assert.equal(f.current(), 'paused'); assert.equal(f.interrupted, 0, 'not yet sent');
  f.words('Wait I have another question', true); await settle();
  assert.equal(f.interrupted, 1); assert.deepEqual(f.talking, [true]); assert.deepEqual(f.sends, ['Wait I have another question']);
  c.update(session('An answer. Stale tail.', true)); await settle(); assert.deepEqual(f.plays, ['An answer.']);
});
// Only talking over the spoken answer asks for its turn to stop. Words said while the agent works
// quietly are an aside: the host steers them in and stops nothing (a Stop there ended helpers).
await scenario('words over quiet work are an aside, not a stop', async (c, f) => {
  await c.start(true); c.update(session(null, false, [], 'running')); await settle();
  f.words('Also check the logs', false); assert.deepEqual(f.talking, [], 'nothing is decided while the words are still being spoken');
  f.words('Also check the logs', true); await settle();
  assert.deepEqual(f.talking, [false]); assert.deepEqual(f.sends, ['Also check the logs']); assert.equal(f.plays.length, 0);
});
await scenario('late server TTS is never played after End', async (c, f) => { f.local = { listen: true, speak: false }; f.speakWait = defer(); await c.start(true); c.update(answer('An answer.')); await settle(); c.stop(); f.speakWait.resolve({ audio: 'fake', mime: 'audio/wav' }); await settle(); assert.equal(f.plays.length, 0); });
await scenario('late transcription never edits another chat', async (c, f) => { f.local = { listen: false, speak: false }; f.transcribeWait = defer(); await c.start(false); c.finish(); c.stop(); f.transcribeWait.resolve({ text: 'late words' }); await settle(); assert.equal(f.drafts.length, 0); assert.equal(f.sends.length, 0); });
await scenario('explicit server selection stays pinned on both requests', async (c, f) => {
  f.engine = 'server'; await c.start(true); f.engine = 'openrouter'; c.finish(); await settle();
  assert.equal(f.calls.find(x => x[0] === 'transcribe')[3], 'server');
  c.update(answer('A private answer.')); await settle(); assert.equal(f.calls.find(x => x[0] === 'speak')[2], 'server');
});
const toolCall = () => ({type: 'tool_call', id: 'fixture', name: 'list_notes', arguments: {}});
const toolStep = (live, seq = 1) => ({seq, kind: 'assistant', stop: 'tool_use', content: [...live.streaming.content]});
await scenario('a tool delta keeps the audible lead-in but drops the queued and synthesized tail', async (c, f) => {
  f.local.speak = false;
  await c.start(true);
  const live = session('Let me check.'); c.update(live); await settle();
  assert.deepEqual(f.plays, ['Let me check.']);
  const oldAudio = f.playWait;
  f.speakWait = defer();
  live.streaming.content[0].text += ' Queued sentence. Extra sentence.';
  c.update(live); await settle();
  const synthesis = f.calls.filter(x => x[0] === 'speak');
  assert.equal(synthesis.length, 2);
  live.streaming.content.push(toolCall()); c.update(live);
  assert.equal(synthesis[1].at(-1).aborted, true);
  assert.equal(f.audioCancels, undefined);
  assert.equal(f.playWait, oldAudio);
  live.streaming.content.push({type: 'text', text: 'After the call.'}); c.update(live);
  const tool = toolStep(live);
  c.update(session(null, false, [tool]));
  const later = session('Another unfinished note', false, [tool]); c.update(later);
  later.streaming.content.push(toolCall(), {type: 'text', text: 'Later notes.'}); c.update(later);
  const steps = [tool, toolStep(later, 2)];
  c.update(session(null, false, steps));
  f.speakWait.resolve({ audio: 'late', mime: 'audio/wav' }); f.speakWait = null;
  oldAudio.resolve(); await settle();
  assert.deepEqual(f.plays, ['Let me check.']);
  assert.equal(f.calls.filter(x => x[0] === 'speak').length, 2);
  c.update(session('Here is the answer.', false, steps)); await settle();
  assert.deepEqual(f.plays, ['Let me check.']);
  c.update(session(null, false, [...steps, assistant('Here is the answer.', 3)], 'idle')); await settle();
  // After commit the short answer keeps two earlier messages. Their surviving
  // words are synthesized afresh in order; the already audible lead-in is not repeated.
  const kept = ['Let me check.', 'Queued sentence.', 'Extra sentence.', 'After the call.', 'Another unfinished note Later notes.', 'Here is the answer.'];
  assert.deepEqual(f.plays, kept.slice(0, 2));
  for (let i = 3; i <= kept.length; i++) { f.playWait.resolve(); await settle(); }
  // Short sentences after the first lines join into one utterance.
  assert.equal(f.plays.join(' '), kept.join(' '), 'every surviving word once, in order');
  assert.ok(f.plays.length < kept.length, f.plays.join(' | '));
});
await scenario('a tool delta before sentence completion suppresses the entire step', async (c, f) => {
  await c.start(true);
  const live = session('I am checking'); c.update(live);
  live.streaming.content[0].text += ' the notes.';
  live.streaming.content.push(toolCall()); c.update(live);
  c.update(session(null, false, [toolStep(live)])); await settle();
  assert.deepEqual(f.plays, []);
});
await scenario('a final-only tool call cancels unresolved synthesis without blocking the next step', async (c, f) => {
  f.local.speak = false; f.speakWait = defer(); await c.start(true);
  const live = session('Let me check.'); c.update(live);
  live.streaming.ended = true; c.update(live);
  const tool = toolStep(live); tool.content.push(toolCall());
  c.update(session(null, false, [tool]));
  assert.equal(f.calls.find(x => x[0] === 'speak').at(-1).aborted, true);
  const late = f.speakWait; f.speakWait = null;
  c.update(session('The answer is ready.', false, [tool])); await settle();
  late.resolve({ audio: 'late', mime: 'audio/wav' }); await settle();
  assert.deepEqual(f.plays, ['The answer is ready.']);
});
await scenario('full voice captions start with playback and get cleared by Interrupt', async (c, f) => {
  f.delayAudio = true; await c.start(true);
  c.update(answer('First sentence. Second sentence.')); await settle();
  assert.equal(f.views.at(-1).caption, undefined);
  f.startAudio(); assert.equal(f.views.at(-1).caption, 'First sentence.');
  f.playWait.resolve(); await settle();
  assert.equal(f.views.at(-1).caption, undefined);
  f.startAudio(); assert.equal(f.views.at(-1).caption, 'Second sentence.');
  c.interrupt(); assert.equal(f.views.at(-1).caption, undefined);
}, 0, true);
await scenario('a board already open at startup waits to listen and respects a manual mute', async (c, f) => {
  await c.boardOpen(true);
  await c.start(true);
  assert.equal(f.views.at(-1).mic, false);
  assert.deepEqual(f.calls, []);
  await c.boardOpen(false);
  assert.equal(f.views.at(-1).mic, true);
  await c.toggleMute();
  await c.boardOpen(true); await c.boardOpen(false);
  assert.equal(f.views.at(-1).mic, false);
}, 0, true);
await scenario('a board pauses only input and discards late words across a quick reopen', async (c, f) => {
  await c.start(true);
  c.update(answer('First sentence.')); await settle();
  const old = f.words;
  await c.boardOpen(true);
  assert.equal(f.inputSignal.aborted, true);
  assert.equal(f.current(), 'speaking');
  assert.ok(!f.audioCancels);
  f.inputWait = defer();
  const opening = c.boardOpen(false);
  await c.boardOpen(true);
  assert.equal(f.inputSignal.aborted, true);
  f.inputWait.resolve({ cancel() {} }); await opening;
  assert.equal(f.views.at(-1).mic, false);
  f.inputWait = null;
  await c.boardOpen(false);
  assert.equal(f.views.at(-1).mic, true);
  old('Late words', true); await settle();
  assert.deepEqual(f.sends, []);
  assert.ok(!f.audioCancels);
});
await scenario('mute cancels a pending transcript and ignores its late result after unmute', async (c, f) => {
  f.local.listen = false; f.transcribeWait = defer(); await c.start(true);
  c.finish(); await settle(); const signal = f.inputSignal;
  await c.toggleMute(); assert.equal(signal.aborted, true);
  assert.equal(f.views.at(-1).mic, false);
  await c.toggleMute(); assert.equal(f.views.at(-1).mic, true);
  f.transcribeWait.resolve({ text: 'Old words' }); await settle();
  assert.deepEqual(f.sends, []); assert.notEqual(f.views.at(-1).heard, 'Old words');
}, 0, true);
await scenario('a tool delta cancels audio still waiting for playback onset', async (c, f) => {
  f.delayAudio = true; await c.start(true);
  const live = session('Let me check.'); c.update(live);
  assert.ok(f.startAudio); assert.deepEqual(f.plays, []);
  live.streaming.content.push(toolCall()); c.update(live); await settle();
  assert.equal(f.audioCancels, 1); assert.equal(f.startAudio, null); assert.deepEqual(f.plays, []);
});
await scenario('Automatic records privately when device unsupported', async (c, f) => { f.local = { listen: false, speak: false }; await c.start(false); c.finish(); await settle(); assert.equal(f.calls[0][1], false); assert.equal(f.calls[1][0], 'transcribe'); assert.equal(f.calls[1][3], 'server'); });
await scenario('final entry adds tail without repeating streamed sentences', async (c, f) => { await c.start(true); c.update(session('First answer. Partial')); await settle(); assert.deepEqual(f.plays, ['First answer.']); const entry = assistant('First answer. Partial tail.'); c.update(session(null, false, [entry], 'idle')); c.update(session(null, false, [entry], 'idle')); f.playWait.resolve(); await settle(); assert.deepEqual(f.plays, ['First answer.', 'Partial tail.']); });
await scenario('Off never opens a microphone', async (c, f) => { f.engine = 'off'; await c.start(true); assert.equal(f.current(), 'idle'); assert.equal(f.calls.length, 0); assert.ok(f.errors[0].includes('Voice is off')); }, 1);
await scenario('device-only does not silently fall back to a server', async (c, f) => { f.engine = 'device'; f.local = { listen: false, speak: false }; await c.start(true); assert.equal(f.current(), 'idle'); assert.equal(f.calls.length, 0); assert.ok(f.errors[0].includes('no private speech engine')); }, 1);
await scenario('missing OpenAI key does not fall back or start capture', async (c, f) => { f.engine = 'openai'; await c.start(true); assert.equal(f.current(), 'idle'); assert.equal(f.calls.length, 0); assert.ok(f.errors[0].includes('API key')); }, 1);
await scenario('blocked microphone is an actionable error not stuck listening', async (c, f) => { f.listenError = 'Microphone access was blocked'; await c.start(true); assert.equal(f.current(), 'idle'); assert.ok(f.errors[0].includes('Microphone access was blocked')); }, 1);
await scenario('dictation releases capture before pending transcription', async (c, f) => { f.local = { listen: false, speak: false }; f.transcribeWait = defer(); await c.start(false); c.finish(); await settle(); assert.equal(f.current(), 'sending'); assert.equal(f.atTranscribe, true); assert.equal(f.released, true); f.transcribeWait.resolve({ text: 'words' }); });
for (const [prefix, suffix] of [['abc', 'def'], ['abc ', ' def'], ['', 'suffix'], ['prefix', ''], ['before\n', '\nafter']]) {
  check(`shared composition ${JSON.stringify([prefix,suffix])}`, () => assert.equal(compose(prefix, 'words', suffix), `${prefix}${prefix && !/\s$/.test(prefix) ? ' ' : ''}words${suffix && !/^\s/.test(suffix) ? ' ' : ''}${suffix}`));
  await scenario(`native display/send identical ${JSON.stringify([prefix,suffix])}`, async (c, f) => { await c.start(false, undefined, prefix, suffix); c.finish(true); await settle(); assert.equal(f.sends[0], f.drafts.at(-1)); assert.equal(f.sends[0], compose(prefix, 'Final words', suffix)); });
  await scenario(`server display/send identical ${JSON.stringify([prefix,suffix])}`, async (c, f) => { f.local = { listen: false, speak: false }; await c.start(false, undefined, prefix, suffix); c.finish(true); await settle(); assert.equal(f.sends[0], f.drafts.at(-1)); assert.equal(f.sends[0], compose(prefix, 'Recognized speech', suffix)); });
}
await scenario('no final result leaves draft but does not send', async (c, f) => { await c.start(false, undefined, 'before ', ' after'); f.words('heard words', false); c.input.finish = () => {}; c.finish(true); await new Promise(r => setTimeout(r, 1250)); assert.deepEqual(f.sends, []); assert.equal(f.drafts.at(-1), 'before heard words after'); });
await scenario('hold release sends earlier confirmed device words once, not the interim tail', async (c, f) => {
  await c.start(false, undefined, 'before ', ' after');
  f.words('confirmed words', true); f.words('unconfirmed tail', false); c.input.finish = () => {};
  c.finish(true); await new Promise(r => setTimeout(r, 1250)); f.words('late duplicate', true);
  assert.deepEqual(f.sends, ['before confirmed words after']); assert.equal(f.current(), 'idle');
});
await scenario('conversation display/send shares insertion only on the first turn', async (c, f) => { await c.start(true, undefined, 'before', 'after'); f.words('first words', true); await settle(); assert.equal(f.sends[0], 'before first words after'); f.words('second words', true); await settle(); assert.equal(f.sends[1], 'second words'); });
await scenario('Stop aborts final server transcription signal', async (c, f) => { f.local = { listen: false, speak: false }; f.transcribeWait = defer(); await c.start(false); c.finish(); await settle(); const request = f.calls.find(x => x[0] === 'transcribe'); const signal = request[5]; assert.equal(request[6], 'en'); assert.equal(signal.aborted, false); c.stop(); assert.equal(signal.aborted, true); f.transcribeWait.resolve({ text: 'late' }); });
await scenario('barge-in aborts server TTS signal', async (c, f) => { f.local = { listen: true, speak: false }; f.speakWait = defer(); await c.start(true); c.update(answer('An answer.')); await settle(); const signal = f.calls.find(x => x[0] === 'speak').at(-1); assert.equal(signal.aborted, false); f.words('A new question', false); assert.equal(signal.aborted, true); f.speakWait.resolve({ audio: 'fake', mime: 'audio/wav' }); });
await scenario('missing OpenRouter key never opens capture', async (c, f) => { f.engine = 'openrouter'; await c.start(true); assert.equal(f.calls.length, 0); assert.ok(f.errors[0].includes('OpenRouter API key')); }, 1);
await scenario('OpenRouter explicitly uses cloud input and speech instead of device engines', async (c, f) => { f.engine = 'openrouter'; f.routerKey = true; await c.start(true); assert.deepEqual(f.calls, [['listen', false]]); c.update(answer('First sentence.')); await settle(); assert.deepEqual(f.plays, ['First sentence.']); assert.equal(f.calls.filter(x => x[0] === 'speak').length, 1); });
await scenario('cloud speech prepares only one sentence ahead and cancels both on barge-in', async (c, f) => { f.local = { listen: true, speak: false }; await c.start(true); c.update(answer('First sentence. Second sentence. Third sentence.')); await settle(); const calls = f.calls.filter(x => x[0] === 'speak'); assert.equal(calls.length, 2); assert.deepEqual(f.plays, ['First sentence.']); f.words('Actually another question', false); assert.deepEqual(f.ducks, [true]); assert.ok(!calls.some(x => x.at(-1).aborted), 'held, not dropped, until the words are sent'); f.words('Actually another question', true, undefined, .91); await settle(); assert.ok(calls.every(x => x.at(-1).aborted)); await settle(); assert.deepEqual(f.plays, ['First sentence.']); });
await scenario('lookahead plays without a second synthesis request', async (c, f) => { f.local = { listen: true, speak: false }; await c.start(true); c.update(answer('First sentence. Second sentence.')); await settle(); assert.equal(f.calls.filter(x => x[0] === 'speak').length, 2); f.playWait.resolve(); await settle(); assert.deepEqual(f.plays, ['First sentence.', 'Second sentence.']); assert.equal(f.calls.filter(x => x[0] === 'speak').length, 2); });
// The server's voice decides once per reply which voice speaks (`speak.reply`): every sentence of one
// answer names the same reply, however its steps are spread out; the next question's answer another.
await scenario('every sentence of one answer names one reply to the server voice, the next answer another', async (c, f) => {
  f.local = { listen: true, speak: false }; await c.start(true);
  const asked = seq => ({ seq, kind: 'user', content: [{ type: 'text', text: 'A question.' }] });
  const first = [asked(1), assistant('Let me look.', 2)];
  c.update(session(null, false, first)); await settle(); f.playWait.resolve(); await settle();
  const later = [...first, assistant('Here is what I found.', 3)];
  c.update(session(null, false, later)); await settle(); f.playWait.resolve(); await settle();
  c.update(session(null, false, [...later, asked(4), assistant('The next answer.', 5)])); await settle();
  assert.deepEqual(f.plays, ['Let me look.', 'Here is what I found.', 'The next answer.']);
  const replies = f.calls.filter(x => x[0] === 'speak').map(x => x[3]);
  assert.equal(replies.length, 3);
  assert.ok(replies.every(r => typeof r === 'string' && r.length > 0 && r.length <= 128), String(replies));
  assert.equal(replies[0], replies[1]);
  assert.notEqual(replies[2], replies[0]);
});
await scenario('playback-only noise never creates a cloud transcript', async (c, f) => { f.engine = 'openrouter'; f.routerKey = true; await c.start(true); c.update(answer('A spoken answer.')); await settle(); const now = Date.now; let clock = 1000; Date.now = () => clock; try { c.spokenAt = 1000; c.input.recorder.level = () => .3; c.tick(c.generation); clock = 1080; c.input.recorder.level = () => 0; c.tick(c.generation); clock = 1900; c.tick(c.generation); assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 0); assert.equal(f.interrupted, 0); } finally { Date.now = now; } });

async function asyncCheck(name, test) { if (process.env.VOICE_CASE && !name.startsWith(process.env.VOICE_CASE)) return; await test(); count++; console.log(`ok ${name}`); }
function captureFixture(permission, resume = Promise.resolve()) {
  let stopped = 0, closed = 0, processor;
  const track = { stop: () => stopped++, addEventListener() {}, removeEventListener() {} };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });
  class Context { sampleRate = 16000; destination = {}; createMediaStreamSource() { return node(); } createScriptProcessor() { return processor = node(); } createGain() { return node(); } resume() { return resume; } async close() { closed++; } }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => permission ?? Promise.resolve(stream) }, userAgent: 'Android', language: 'en-US' } });
  globalThis.window = { AudioContext: Context, isSecureContext: true };
  return { stream, stopped: () => stopped, closed: () => closed, frame: (count, value, playbackTime = 0) => processor.onaudioprocess({ playbackTime, inputBuffer: { getChannelData: () => Float32Array.from({ length: count }, typeof value === 'function' ? (_, i) => value(i) : () => value) } }) };
}
await asyncCheck('microphone distinguishes low murmur from faster changes at the same level', async () => {
  const f = captureFixture(), recorder = await startRecording();
  for (const hz of [220, 900]) f.frame(640, i => .2 * Math.sin(i * 2 * Math.PI * hz / 16000));
  assert.deepEqual(recorder.frames().map(x => x.speech), [false, true]);
  recorder.cancel();
});
await asyncCheck('starved page: the recorder drains each audio timestamp only once, including a lost interval', async () => {
  const f = captureFixture(), recorder = await startRecording();
  f.frame(640, .15, 1); f.frame(640, .15, 1.04); f.frame(640, .15, 1.84);
  const frames = recorder.frames();
  assert.deepEqual(frames.map(x => [x.at - frames[0].at, x.ms]), [[0, 40], [40, 40], [840, 40]]);
  assert.deepEqual(recorder.frames(), []);
  recorder.cancel();
});
await asyncCheck('permission grant after Stop immediately stops late tracks', async () => {
  const permission = defer(), f = captureFixture(permission.promise), abort = new AbortController();
  const pending = startRecording(abort.signal); const rejected = assert.rejects(pending, { name: 'AbortError' });
  abort.abort(); await rejected; permission.resolve(f.stream); await settle(); assert.equal(f.stopped(), 1);
});
await asyncCheck('Stop releases stream and AudioContext while resume is still pending', async () => {
  const resume = defer(), f = captureFixture(undefined, resume.promise), abort = new AbortController();
  const pending = startRecording(abort.signal); const rejected = assert.rejects(pending, { name: 'AbortError' });
  await settle(); abort.abort(); await rejected; assert.equal(f.stopped(), 1); assert.equal(f.closed(), 1); resume.resolve();
});
const voiceCode = ts.transpileModule(fs.readFileSync(new URL('../src/lib/voice.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const voiceUrl = `data:text/javascript;base64,${Buffer.from(voiceCode).toString('base64')}`;

await asyncCheck('starting a live chunk after interruption keeps the start of the speech', async () => {
  const f = captureFixture(), recorder = await startRecording();
  f.frame(3200, 0); f.frame(800, .04); f.frame(1600, .11);
  recorder.reset(200);
  const first = recorder.pcm(undefined, 100, false), data = Buffer.from(first.audio, 'base64');
  assert.equal(data.length, 6400);
  assert.equal(data.readInt16LE(0), 0);
  assert.equal(data.readInt16LE(1800), Math.round(.04 * 32767));
  assert.equal(data.readInt16LE(4000), Math.round(.11 * 32767));
  f.frame(200, .15);
  assert.equal(recorder.pcm(first.next, 100, false), undefined);
  assert.equal(Buffer.from(recorder.pcm(first.next, 100, true).audio, 'base64').readInt16LE(0), Math.round(.15 * 32767));
  recorder.cancel();
});
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64')}`;
// Mount the pane's eager facade with a delayed host. Observe the same
// signal as a board in the conversation, not just the microphone calls.
const solid = await import('solid-js/dist/solid.js');
const routeHost = fs.readFileSync(new URL('../src/lib/voice/host.ts', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
for (const which of ['grace timer', 'settle timer', 'late enumeration']) await asyncCheck(`voice route resets on stop during ${which}`, async () => {
  const timers = new Map(), devices = new EventTarget(), old = defer();
  let now = 0, next = 0;
  const step = () => {
    const [key, { fn, ms }] = timers.entries().next().value;
    timers.delete(key); now += ms; return fn();
  };
  const output = { kind: 'audiooutput', deviceId: 'speaker' };
  devices.enumerateDevices = () => old.promise;
  globalThis.__routeTest = { solid, devices, performance: { now: () => now },
    setTimeout(fn, ms) { timers.set(++next, { fn, ms }); return next; }, clearTimeout(id) { timers.delete(id); } };
  const { createVoiceHost } = await import(moduleUrl(`
    const { solid, devices, performance, setTimeout, clearTimeout } = globalThis.__routeTest;
    const { createSignal, createMemo, createEffect, onCleanup } = solid;
    const window = new EventTarget(), document = window, navigator = { mediaDevices: devices };
    const workspace = { panes: {} }, connectionGeneration = () => 1, draftIdentity = () => 'draft', getDraft = () => '';
    const voiceRouteTick = () => 0, state = { ready: true, server: { voice_engine: 'auto' } };
    const backend = { onStatus: () => () => {} }, voices = new Set(), boardOpen = () => false, conversation = () => {}, toastError = () => {};
    class Conversation {
      constructor(cb) { this.cb = cb; } start() { this.cb.view({ phase: 'listening', conversation: true }); }
      boardOpen() {} update() {} stop() {}
    }
    const onDemand = () => ({ get: () => ({ Conversation }) });
    ${fs.readFileSync(new URL('../src/lib/voice/route.ts', import.meta.url), 'utf8')}
    ${routeHost}\n// ${which}`));
  await solid.createRoot(async dispose => {
    const host = createVoiceHost('tile', () => undefined, () => {}, () => true);
    try {
      await host.start(true);
      if (which !== 'grace timer') step();
      if (which !== 'late enumeration') {
        host.stop(); assert.equal(timers.size, 0); return;
      }
      const pending = step();
      host.stop(); await host.start(true);
      devices.enumerateDevices = async () => [output];
      step(); await step();
      old.resolve([]); await pending;
      assert.equal(host.view().phase, 'listening', 'old device list cannot stop the new call');
      devices.enumerateDevices = async () => [];
      devices.dispatchEvent(new Event('devicechange')); await step();
      assert.equal(host.view().phase, 'idle', 'losing the current output still stops voice');
    } finally { dispose(); }
  });
});
const facade = fs.readFileSync(new URL('../src/lib/voice-host.ts', import.meta.url), 'utf8')
  .replace('from "solid-js";', `from ${JSON.stringify(import.meta.resolve('solid-js/dist/solid.js'))};`)
  .replace(/^import .* from "\.\/(onDemand|workspace|connectionGeneration)";$/gm, '');
for (const how of ['Escape before the host has loaded', 'Stop while loading', 'pane closed', 'failed start', 'rejected load']) {
  await asyncCheck(`voice pane returns to idle after ${how}`, async () => {
    const load = Promise.withResolvers(), page = new EventTarget();
    globalThis.__paneTest = { page, load };
    const { createVoiceHost } = await import(moduleUrl(`
      const { page: window, load } = globalThis.__paneTest, document = window;
      const workspace = { panes: {} }, connectionGeneration = () => 1, draftIdentity = () => 'draft';
      const onDemand = () => ({ get: () => null, error: () => null, load: () => load.promise });
      ${facade}\n// ${how}`));
    let close;
    const states = [];
    const host = solid.createRoot(dispose => {
      close = dispose;
      const pane = createVoiceHost('a', () => undefined, () => true);
      solid.createEffect(() => states.push(pane.view().conversation && pane.view().phase !== 'idle'));
      return pane;
    });
    const pending = host.start(true);
    assert.equal(states.at(-1), true);
    const escape = () => page.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
    if (how.startsWith('Escape')) assert.equal(escape(), false);
    else if (how.startsWith('Stop')) host.stop();
    else if (how === 'pane closed') close();
    else {
      if (how === 'failed start') load.resolve(null);
      else load.reject(new Error('Voice unavailable'));
      await pending.catch(() => {});
    }
    const idle = () => { assert.equal(host.view().phase, 'idle'); assert.equal(host.view().conversation, false); };
    idle();
    if (how !== 'pane closed') assert.equal(states.at(-1), false);
    assert.equal(escape(), true, 'a finished attempt no longer consumes Escape');
    load.resolve({ createVoiceHost: () => assert.fail('late host opened') });
    if (how === 'rejected load') await pending.catch(() => {});
    else await pending;
    idle();
    close(); delete globalThis.__paneTest;
  });
}
const streamedUrl = moduleUrl(fs.readFileSync(new URL('../src/lib/voice/streamed.ts', import.meta.url), 'utf8'));
const speechUrl = moduleUrl(fs.readFileSync(new URL('../src/lib/voice/speech.ts', import.meta.url), 'utf8')
  .replace('import { backend } from "../backend";', 'const backend = { call: (...a) => globalThis.__testBackend.call(...a), onEvent: (...a) => globalThis.__testBackend.onEvent(...a) };')
  .replace('import { connectionGeneration } from "../connectionGeneration";', 'const connectionGeneration = () => 1;')
  .replace('from "./flow";', `from ${JSON.stringify(flowUrl)};`)
  .replace('from "./streamed";', `from ${JSON.stringify(streamedUrl)};`));
let engines = fs.readFileSync(new URL('../src/lib/voice/engines.ts', import.meta.url), 'utf8').replace('from "./streamed";', `from ${JSON.stringify(streamedUrl)};`).replace('from "./speech";', `from ${JSON.stringify(speechUrl)};`).replace('import { isTauri } from "../util";', 'const isTauri = true;').replace('from "../voice";', `from ${JSON.stringify(voiceUrl)};`).replace('from "./flow";', `from ${JSON.stringify(flowUrl)};`).replaceAll('await import("@tauri-apps/api/core")', 'await globalThis.__nativeModule()');
const engineCode = ts.transpileModule(engines, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const nativeEngines = await import(`data:text/javascript;base64,${Buffer.from(engineCode).toString('base64')}`);
await asyncCheck('Stop during native import never invokes microphone start', async () => {
  captureFixture(); const loading = defer(), calls = [], abort = new AbortController(); globalThis.__nativeModule = () => loading.promise;
  const pending = nativeEngines.listen('en', true, () => {}, () => {}, abort.signal); const rejected = assert.rejects(pending, { name: 'AbortError' });
  abort.abort(); loading.resolve({ Channel: class {}, invoke: async command => calls.push(command) }); await rejected;
  assert.deepEqual(calls, []);
});
await asyncCheck('old caller generation cannot cancel a replacement native microphone', async () => {
  captureFixture(); const calls = [], operations = []; globalThis.__nativeModule = async () => ({ Channel: class {}, invoke: async (command, args) => { calls.push(command); operations.push(args?.operation); } });
  const first = new AbortController(), second = new AbortController();
  await nativeEngines.listen('en', true, () => {}, () => {}, first.signal); const current = await nativeEngines.listen('en', true, () => {}, () => {}, second.signal);
  first.abort(); assert.deepEqual(calls, ['voice_listen', 'voice_listen']); current.cancel(); assert.equal(calls.at(-1), 'voice_cancel');
  assert.notEqual(operations[0], operations[1]); assert.equal(operations[1], operations[2]);
});
await asyncCheck('Android bridge forwards every partial and real meter sample', async () => {
  captureFixture(); const seen = [], levels = []; let channel;
  globalThis.__nativeModule = async () => ({ Channel: class { constructor() { channel = this; } }, invoke: async () => {} });
  const input = await nativeEngines.listen('en', true, (text, final) => seen.push([text, final]), assert.fail, undefined, value => levels.push(value));
  for (const text of ['I', 'I am', 'I am here']) channel.onmessage({ text, final: text.endsWith('here') });
  channel.onmessage({ level: .5 }); channel.onmessage({ level: NaN }); input.cancel(); channel.onmessage({ text: 'late' });
  assert.deepEqual(seen, [['I', false], ['I am', false], ['I am here', true]]); assert.deepEqual(levels, [.5]);
});
await asyncCheck('Stop during native speech import never invokes speech', async () => {
  captureFixture(); const loading = defer(), calls = []; globalThis.__nativeModule = () => loading.promise;
  const output = nativeEngines.playback('en', true), pending = output.play('words'); const rejected = assert.rejects(pending, { name: 'AbortError' });
  output.cancel(); loading.resolve({ invoke: async command => calls.push(command) }); await rejected; assert.deepEqual(calls, []);
});
for (const action of ['cancel', 'resume']) await asyncCheck(`whole file clears the fade timer on ${action}`, async () => {
  const { Audio, HTMLMediaElement, setTimeout, clearTimeout } = globalThis;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  globalThis.clearTimeout = fn => timers.delete(fn);
  globalThis.HTMLMediaElement = globalThis.Audio = class {
    currentTime = 0; async play() {} pause() {} removeAttribute() {} load() {}
  };
  const node = () => ({ context, connect() {}, disconnect() {}, gain: { setTargetAtTime() {} } });
  const context = { state: 'running', currentTime: 0, createAnalyser: node, createMediaElementSource: node, createGain: node };
  const output = nativeEngines.playback('en', false, context);
  try {
    const done = output.play('A short line.', { audio: btoa('RIFF fixture'), mime: 'audio/wav' });
    output.duck(true); assert.deepEqual([...timers.values()], [70]);
    if (action === 'resume') output.duck(false);
    else output.cancel();
    assert.ok(![...timers.values()].includes(70), 'no pending pause after the hold ends');
    output.dispose(); await done; assert.equal(timers.size, 0);
  } finally { output.dispose(); Object.assign(globalThis, { Audio, HTMLMediaElement, setTimeout, clearTimeout }); }
});
await asyncCheck('a reply held while the person talks never runs out its playback time', async () => {
  captureFixture();
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, Audio: globalThis.Audio };
  let time = 0, next = 1; const timers = new Map();
  globalThis.setTimeout = (fn, ms) => { timers.set(next, { fn, at: time + ms }); return next++; };
  globalThis.clearTimeout = id => { timers.delete(id); };
  Date.now = () => time;
  const advance = ms => { time += ms; for (const [id, t] of [...timers]) if (t.at <= time) { timers.delete(id); t.fn(); } };
  const flush = () => new Promise(r => real.setTimeout(r, 0));
  const played = [];
  globalThis.Audio = class { currentTime = 0; play() { played.push(this.currentTime); this.currentTime = .75; this.onplaying?.(); return Promise.resolve(); } pause() { played.push('pause'); } removeAttribute() {} load() {} };
  try {
    const output = nativeEngines.playback('en', false);
    let failed;
    const work = output.play('A short line.', { audio: btoa('RIFF fixture'), mime: 'audio/wav' }).catch(e => { failed = e; });
    advance(1000);
    assert.equal(output.duck(true), true);
    advance(60_000); await flush();
    assert.equal(failed, undefined, 'a minute held is not a stalled player');
    output.duck(false);
    advance(13_000); await flush();
    assert.equal(failed, undefined, 'the time left before the hold carries on');
    advance(1_500); await work;
    assert.match(String(failed), /stopped responding/, 'a player that really stalls still ends');
    assert.deepEqual(played, [0, 'pause', .75, 'pause'], 'a file without a meter carries on at the hold');
  } finally { Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, Audio: real.Audio }); Date.now = real.now; }
});
await asyncCheck('cap cuts the frame at exactly 120 seconds and preserves the remainder', async () => {
  const f = captureFixture(), recorder = await startRecording();
  for (let i = 0; i < 937; i++) f.frame(2048, .02);
  f.frame(2048, .25);
  const limit = recorder.snapshot();
  assert.equal(Buffer.from(limit.audio, 'base64').length, 44 + 120 * 32000);
  const frozen = recorder.cut();
  assert.equal(frozen().audio, limit.audio);
  f.frame(1600, .4);
  const next = Buffer.from(recorder.snapshot().audio, 'base64');
  assert.equal(next.length, 44 + (1024 + 1600) * 2);
  assert.equal(next.readInt16LE(44), 8192);
  assert.equal(next.readInt16LE(44 + 1024 * 2), 13107);
  recorder.cancel();
});
async function loadLive() {
  const original = fs.readFileSync(process.env.VOICE_BASE_LIVE || new URL('../src/lib/voice/live.ts', import.meta.url), 'utf8');
  const source = original.replace('import { backend } from "../backend";', 'const backend = globalThis.__testBackend;').replace('import { connectionGeneration } from "../connectionGeneration";', 'const connectionGeneration = () => 1;');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return (await import(`data:text/javascript;base64,${Buffer.from(js + `\n// live fixture ${count}`).toString('base64')}`)).LiveListen;
}
await asyncCheck('a capped flush never accepts a truncated live final', async () => {
  const methods = [];
  globalThis.__testBackend = { onEvent: () => () => {}, call: async request => {
    methods.push(request.method);
    if (request.method === 'listen_start') return { sample_rate: 16000, chunk_ms: 100 };
    if (request.method === 'listen_end') return { text: 'before the last word', engine: 'server' };
  } };
  const LiveListen = await loadLive();
  const recorder = { position: 6, tailStart: () => 0, pcm: at => (at ?? 0) < 6 ? { audio: 'aa==', next: (at ?? 0) + 1 } : undefined };
  const live = new LiveListen(recorder, 'en', () => {}, () => {}, 0);
  assert.equal(await live.end(), undefined);
  assert.ok(methods.includes('cancel_voice') && !methods.includes('listen_end'));
});
await asyncCheck('slow link: 230 ms per reply keeps live audio in order', async () => {
  const methods = [], sent = [], waits = [];
  let failed = 0, live;
  const f = captureFixture(), recorder = await startRecording();
  globalThis.__testBackend = { onEvent: () => () => {}, call: async ({method, params}) => {
    methods.push(method);
    if (method === 'listen_start') return { sample_rate: 16000, chunk_ms: 100 };
    if (method === 'listen_audio') {
      assert.equal(params.seq, sent.length);
      sent.push(Buffer.from(params.audio, 'base64')); const wait = defer(); waits.push(wait); await wait.promise;
    }
    if (method === 'listen_end') return { text: 'all my words', engine: 'server' };
  } };
  const LiveListen = await loadLive();
  try {
    f.frame(3200, .125); live = new LiveListen(recorder, 'en', assert.fail, () => failed++, 0); await settle();
    assert.equal(sent[0].length, 3200, 'first audio is a 100 ms chunk');
    for (let tick = 1; tick <= 12 && waits.length; tick++) {
      f.frame(3680, .125); waits.shift().resolve(); await settle();
    }
    assert.equal(failed, 0, 'bounded backlog does not fail streaming');
    assert.ok(sent.some(frame => frame.length > 3200) && sent.every(frame => frame.length <= 12800));
    const end = live.end();
    while (!methods.includes('listen_end') && waits.length) { waits.shift().resolve(); await settle(); }
    assert.equal((await end)?.text, 'all my words');
    assert.equal(Buffer.concat(sent).length / 2, recorder.position, 'final contains every captured sample');
  } finally { live?.close(); recorder.cancel(); }
});
await asyncCheck('yielded prewarm reopens for speech without dropping the onset', async () => {
  const f = captureFixture(), recorder = await startRecording(), sent = [];
  const busy = () => { throw Object.assign(new Error('All slots are occupied'), {code:'busy'}); };
  const starts = [];
  globalThis.__testBackend = { onEvent: () => () => {}, call: async ({method, params}) => {
    if (method === 'listen_start') {
      starts.push(!!params.prewarm);
      if (starts.length === 2) busy();
      return {sample_rate:16000, chunk_ms:100};
    }
    if (method === 'listen_audio') {
      sent.push(params);
      if (sent.length === 1) throw Object.assign(new Error('Decoder yielded'), {code:'not_found'});
    }
    if (method === 'listen_end') return {text:'retained onset', engine:'server'};
  } };
  const LiveListen = await loadLive();
  const live = new LiveListen(recorder, 'en', assert.fail, assert.fail);
  try {
    await settle(); f.frame(3200, .25); live.begin(0);
    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(starts, [true, false, false]);
    assert.equal(sent[0].seq, 0); assert.deepEqual(sent[0], sent[1]);
    assert.equal((await live.end())?.text, 'retained onset');
  } finally { live.close(); recorder.cancel(); }
});
await asyncCheck('Android speech starts only on its real callback', async () => {
  captureFixture(); const pending = defer(); let accept, started = 0;
  globalThis.__nativeModule = async () => ({ Channel: class {}, invoke: async (_, args) => { accept = args.events; return pending.promise; } });
  const work = nativeEngines.playback('en', true).play('words', undefined, () => started++);
  await settle(); assert.equal(started, 0);
  accept.onmessage({ started: true }); assert.equal(started, 1);
  pending.resolve(); await work;
});
await scenario('device finals keep their order during send', async (c, f) => {
  await c.start(true); f.sendWait = defer();
  f.words('First phrase', true); f.words('Second phrase', true);
  assert.deepEqual(f.sends, ['First phrase']); f.sendWait.resolve(); await settle();
  assert.deepEqual(f.sends, ['First phrase', 'Second phrase']);
});
await scenario('clips are frozen and later speech becomes the next clip', async (c, f) => {
  f.local.listen = false; f.transcribeWait = defer(); await c.start(true);
  f.audio = 'first'; c.finish(); f.audio = 'second'; c.finish();
  f.transcribeWait.resolve({text: 'words'}); await settle();
  assert.deepEqual(f.calls.filter(x => x[0] === 'transcribe').map(x => x[1]), ['first', 'second']);
});
await scenario('a cough or an uncorroborated guess never touches the reply', async (c, f) => {
  f.local.listen = false; f.server = { stream: true, stream_languages: ['en'] }; await c.start(true);
  c.update(answer('A spoken answer.')); await settle();
  const now = Date.now; let time = 1000; Date.now = () => time;
  try {
    let level = .6; c.input.recorder.level = () => level;
    for (; time <= 1180; time += 40) c.tick(c.generation);
    f.transcribeWait = defer();
    level = 0; for (; time <= 2400; time += 40) c.tick(c.generation);
    f.transcribeWait.resolve({ text: '' }); await settle(); await settle(); f.transcribeWait = null;
    assert.equal(f.ducks, undefined, 'sound alone never pauses'); assert.equal(f.interrupted, 0); assert.equal(f.audioCancels, undefined); assert.deepEqual(f.sends, []);
    level = .6; for (let i = 0; i < 4; i++, time += 40) c.tick(c.generation);
    f.liveWords({text:'yes', stable:0}); assert.equal(f.ducks, undefined, 'one word must hold for 250 ms');
    for (const end = time + 280; time <= end; time += 40) c.tick(c.generation);
    assert.equal(f.ducks, undefined); assert.equal(f.current(), 'speaking'); assert.equal(f.interrupted, 0);
    level = 0; for (const end = time + 1500; time <= end; time += 40) c.tick(c.generation);
    await settle(); await settle();
    assert.equal(f.interrupted, 0); assert.deepEqual(f.sends, []); assert.equal(f.audioCancels, undefined);
  } finally { Date.now = now; }
});
await scenario('approval is announced once and speech cannot send until resolved', async (c, f) => {
  await c.start(true); const waiting = { ...session(null), approvals: [{}] };
  c.update(waiting); c.update(waiting); await settle();
  assert.equal(f.current(), 'approval'); assert.deepEqual(f.plays, ['Please respond in the chat.']);
  f.words('yes', true); await settle(); assert.deepEqual(f.sends, []);
  f.playWait.resolve(); c.update({ ...waiting, approvals: [] }); await settle();
  f.words('New question', false); f.words('New question', true, undefined, .91); await settle(); assert.deepEqual(f.sends, ['New question']);
});
await scenario('retained answer does not repeat an already audible opening clause', async (c, f) => {
  await c.start(true);
  const text = 'The moon keeps the same face toward us, which you can see tonight.';
  const live = session(text.slice(0, -1)); c.update(live); await settle();
  live.streaming.content[0].text = text; live.streaming.content.push(toolCall()); c.update(live);
  const entries = [toolStep(live)]; c.update(session(null, false, entries, 'idle'));
  f.playWait.resolve(); await settle();
  assert.deepEqual(f.plays, ['The moon keeps the same face toward us,', 'which you can see tonight.']);
});
await scenario('empty partial retracts editable words', async (c, f) => {
  await c.start(false, undefined, 'Before'); f.words('temporary', false); f.words('', false);
  assert.equal(f.drafts.at(-1), 'Before');
});
await scenario('silence between compact playback pieces is waiting', async (c, f) => {
  f.delayAudio = true; await c.start(true); c.update(answer('First sentence. Second sentence.')); await settle();
  f.startAudio(); assert.equal(f.current(), 'speaking');
  f.playWait.resolve(); await settle(); assert.equal(f.current(), 'waiting');
});
await scenario('device dictation expires and cancels while silent', async (c, f) => {
  const now = Date.now; let time = 1000; Date.now = () => time;
  try { await c.start(false); c.input.finish = () => {}; time += 120001; c.tick(c.generation);
    assert.equal(f.inputSignal.aborted, true); assert.equal(f.current(), 'idle');
  } finally { Date.now = now; }
});
await scenario('unavailable streaming language uses the clip route', async (c, f) => {
  f.local.listen = false; f.server = { stream: true, stream_languages: ['es'] }; await c.start(true);
  const now = Date.now; let time = 1000; Date.now = () => time;
  try { c.input.recorder.level = () => .5; for (; time <= 1360; time += 40) c.tick(c.generation); assert.equal(f.liveWords, undefined); }
  finally { Date.now = now; }
});

check('the chat Markdown grammar distinguishes bare tables and indented code', () => {
  const table = 'Time | Result.\n--- | ---\nNoon | Clear.\n\nNext.';
  const code = '    command. argument.\n    second command.\n\nNext.';
  assert.equal(sentence(table, false)?.text, 'The table is in the chat.');
  assert.equal(sentence(code, false)?.text, 'The code is in the chat.');
  assert.equal(sentence('Time | Result.', false), null);
});
check('boundary: no cut inside a spoken number or lower-case title', () => {
  for (const text of ['This used to sell for exactly one hundred and twenty four dollars ', 'I really enjoyed reading the whole of war and peace again ']) {
    assert.equal(sentence(text, false, true), null, text);
    assert.equal(sentence(text.trimEnd() + '.', true, true)?.used, text.length);
  }
});
check('pause: short finished uncertainty is quick and an open list is not', () => {
  for (const [text, hold] of [["i don't know", 720], ['i dont know', 720], ['put on my shopping list some bread', 1360], ['i would like to know', 1360]]) {
    const p = new Pauses(); for (let t = 1000; t <= 1480; t += 80) p.tick(.5, t);
    assert.equal(p.tick(0, 1480 + hold - 1, false, text).finish, false, text);
    assert.equal(p.tick(0, 1480 + hold, false, text).finish, true, text);
  }
});
await scenario('noise: steady loud echo with its own words never pauses the reply', async (c, f) => {
  f.local.listen = false; f.server = { stream: true }; await c.start(true);
  c.update(answer('A spoken answer about the moon tonight.')); await settle();
  const now = Date.now; let time = 1000; Date.now = () => time;
  try {
    c.input.recorder.level = () => .6;
    for (; time <= 1120; time += 40) c.tick(c.generation);
    f.liveWords({text:'a spoken answer about the', stable:0});
    for (; time <= 5000; time += 40) c.tick(c.generation);
    assert.equal(f.ducks, undefined); assert.equal(f.interrupted, 0); assert.equal(f.current(), 'speaking');
    f.liveWords({text:'stop please I need something else', stable:0});
    assert.equal(f.current(), 'speaking', 'without extra sound even a novel guess leaves it playing');
    f.outPower = .1; c.input.recorder.level = () => 0;
    for (; time < 6500; time += 40) c.tick(c.generation);
    c.input.recorder.level = () => .95;
    for (; time < 7500; time += 40) c.tick(c.generation);
    assert.equal(f.current(), 'speaking', 'a steady level is not talking');
    f.liveWords({text:'stop please I need something else', stable:0});
    assert.equal(f.current(), 'paused', 'new words over extra sound can hold');
  } finally { Date.now = now; }
});
await scenario('clip wording: say from the start when live words are unavailable', async (c, f) => {
  f.local.listen = false; f.server = { stream: true, stream_languages: ['es'] };
  await c.start(true); assert.equal(f.views.at(-1).note, 'Words appear after you pause');
});
await asyncCheck('system voice: never paused, only stopped', async () => {
  captureFixture(); Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Desktop' } });
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  let utterance, starts = 0;
  const calls = [];
  globalThis.speechSynthesis = {
    paused: false, getVoices: () => [{name: 'Piper Amy', localService: true, lang: 'en-US'}],
    speak(value) { utterance = value; value.onstart?.(); },
    pause() { calls.push('pause'); }, resume() { calls.push('resume'); },
    cancel() { calls.push('cancel'); utterance = undefined; },
  };
  const output = nativeEngines.playback('en-US', true);
  const work = output.play('First sentence.', undefined, () => starts++);
  assert.equal(output.duck(true), false, 'a system voice cannot be held cleanly');
  output.cancel(); await work;
  assert.deepEqual(calls, ['cancel']);
  const next = output.play('Next sentence.', undefined, () => starts++);
  assert.equal(starts, 2); utterance.onend(); await next;
});
// ---- how a voice conversation sounds ----
const clock = start => { const now = Date.now; let time = start; Date.now = () => time; return { set: t => { time = t; }, get: () => time, step: ms => { time += ms; return time; }, restore: () => { Date.now = now; } }; };
await scenario('loudspeaker: the reply never pauses and resumes over its own sound', async (c, f) => {
  f.local.listen = false; f.server = { stream: true }; await c.start(true);
  c.update(answer('The moon looks bright because it reflects sunlight from a very clean sky tonight.')); await settle();
  const t = clock(1000);
  try {
    // Echo arrives in bursts with the syllables: loud, quiet, loud, quiet.
    for (let i = 0; i < 150; i++) { c.input.recorder.level = () => (i % 10 < 4 ? .55 : .05); c.tick(c.generation); t.step(40); }
    assert.equal(f.ducks, undefined, 'no pause and resume cycle'); assert.equal(f.audioCancels, undefined);
    assert.equal(f.interrupted, 0); assert.equal(f.current(), 'speaking');
  } finally { t.restore(); }
});
await scenario('a cough over a device-heard reply: a filler word changes nothing', async (c, f) => {
  await c.start(true); c.update(answer('Here is a long answer about the planets and their moons.')); await settle();
  const t = clock(1000);
  try {
    f.words('the', false); f.words('huh', false);
    for (let i = 0; i < 20; i++) { c.tick(c.generation); t.step(40); }
    f.words('the', true); await settle();
    assert.equal(f.ducks, undefined); assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.sends, []);
    assert.equal(f.current(), 'speaking');
  } finally { t.restore(); }
});
await scenario('echo of the reply, slightly misheard, is neither shown nor sent', async (c, f) => {
  await c.start(true); c.update(answer('The moon keeps the same face toward us because it spins once per orbit.')); await settle();
  f.words('the moon keep the same face towards us', false);
  // Only words already played can come back: the first piece ends before "because".
  f.words('the moon keep the same face to word us', true); await settle();
  assert.equal(f.ducks, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.sends, []); assert.equal(f.current(), 'speaking');
});
await scenario('a real interruption holds the reply within 250 ms of the first word', async (c, f) => {
  await c.start(true); c.update(answer('Here is a long answer about the planets and their moons.')); await settle();
  const t = clock(1000);
  try {
    f.words('wait', false); t.set(1240); c.tick(c.generation);
    assert.equal(f.ducks, undefined);
    t.set(1250); c.tick(c.generation);
    assert.deepEqual(f.ducks, [true]); assert.equal(f.current(), 'paused'); assert.equal(f.interrupted, 0, 'the turn goes on until words are sent');
    f.words('wait what about', false); f.words('wait what about Saturn', true); await settle();
    assert.equal(f.interrupted, 1); assert.deepEqual(f.sends, ['wait what about Saturn']); assert.equal(f.audioCancels, 1);
  } finally { t.restore(); }
});
for (const repeated of [false, true]) await scenario(`one tentative word cannot hold forever (${repeated ? 'repeated' : 'ticks only'})`, async (c, f) => {
  const t = clock(100_000);
  try {
    f.resumes = true;
    await c.start(true); c.update(answer('The window faces west.')); await settle();
    f.words('wait', false); t.step(260); c.tick(c.generation);
    assert.deepEqual(f.ducks, [true]);
    for (let i = 0; i < 60; i++) {
      t.step(40);
      if (repeated) f.words('wait', false);
      c.tick(c.generation);
    }
    assert.deepEqual(f.ducks, [true, false]); assert.equal(f.current(), 'speaking');
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
  } finally { t.restore(); }
});
await scenario('two new words hold at once', async (c, f) => {
  await c.start(true); c.update(answer('Here is a long answer about the planets.')); await settle();
  f.words('hold on', false); assert.deepEqual(f.ducks, [true]);
});
await scenario('a false alarm carries on and the next hold needs more words', async (c, f) => {
  await c.start(true); c.update(answer('Here is a long answer about the planets and their moons.')); await settle();
  const t = clock(1000);
  try {
    f.words('banana bread', false); assert.deepEqual(f.ducks, [true]);
    f.words('', false);
    for (; t.get() < 2600; t.step(40)) c.tick(c.generation);
    assert.deepEqual(f.ducks, [true, false], 'resumed after quiet'); assert.equal(f.interrupted, 0);
    f.words('apple', false); for (let i = 0; i < 10; i++) { t.step(40); c.tick(c.generation); }
    f.words('apple pie', false);
    assert.deepEqual(f.ducks, [true, false], 'one or two words no longer enough'); assert.notEqual(f.current(), 'paused');
    f.words('apple pie for dinner', false); assert.equal(f.current(), 'paused');
  } finally { t.restore(); }
});
await scenario('a device voice held mid-line says that line again after a false alarm', async (c, f) => {
  await c.start(true); c.update(answer('Here is a long answer about the planets and their moons.')); await settle();
  const t = clock(1000);
  try {
    f.duckRefuse = true;
    f.words('banana bread', false);
    assert.equal(f.audioCancels, 1); assert.equal(f.current(), 'paused');
    f.words('', false);
    for (; t.get() < 2600; t.step(40)) c.tick(c.generation);
    await settle();
    assert.deepEqual(f.plays, ['Here is a long answer about the planets and their moons.', 'Here is a long answer about the planets and their moons.']);
    assert.equal(f.interrupted, 0);
  } finally { t.restore(); }
});
await scenario('a device voice held late in a long line goes on from the sentence it was in', async (c, f) => {
  await c.start(true);
  // A short first line, then three sentences joined into one line.
  c.update(answer('Sure. The moon keeps one face toward us. It spins once per orbit. Its far side gets as much sunlight as ours.')); await settle();
  const t = clock(Date.now());
  try {
    f.playWait.resolve(); await settle();
    assert.equal(f.plays.at(-1), 'The moon keeps one face toward us. It spins once per orbit.');
    f.duckRefuse = true;
    // Six seconds in. A cautious reading of how far it got (four seconds at
    // eleven characters) is inside the second sentence, which starts at 35.
    t.step(6000); f.words('banana bread', false); assert.equal(f.current(), 'paused');
    f.words('', false);
    for (const end = t.get() + 1600; t.get() < end; t.step(40)) c.tick(c.generation);
    await settle();
    assert.equal(f.plays.at(-1), 'It spins once per orbit.', 'from the sentence it was in, never past it');
    // Held again right at its start, it goes on from its own beginning.
    t.step(3000); f.words('banana bread pudding', false); f.words('', false);
    for (const end = t.get() + 1600; t.get() < end; t.step(40)) c.tick(c.generation);
    await settle();
    assert.equal(f.plays.at(-1), 'It spins once per orbit.');
    assert.equal(f.interrupted, 0);
  } finally { t.restore(); }
});
await scenario('a device line held again before it is heard again starts from its beginning', async (c, f) => {
  await c.start(true);
  c.update(answer('Sure. The moon keeps one face toward us. It spins once per orbit.')); await settle();
  const t = clock(Date.now());
  try {
    f.playWait.resolve(); await settle();
    f.duckRefuse = true;
    // Held at once: said again from its start, but that is slow to begin.
    t.step(500); f.words('banana bread', false); f.words('', false);
    f.delayAudio = true;
    for (const end = t.get() + 1600; t.get() < end; t.step(40)) c.tick(c.generation);
    await settle();
    // Held again long after the first start, before any sound of the repeat.
    t.step(8000); f.words('banana bread pudding', false); f.words('', false);
    f.delayAudio = false;
    for (const end = t.get() + 1600; t.get() < end; t.step(40)) c.tick(c.generation);
    await settle();
    assert.equal(f.plays.at(-1), 'The moon keeps one face toward us. It spins once per orbit.', 'nothing skipped that was never said again');
  } finally { t.restore(); }
});
await scenario('talking while the agent works does not end the turn until the words are sent', async (c, f) => {
  await c.start(true); c.update(session(null, false, [], 'running')); await settle();
  f.words('actually make it shorter', false);
  assert.equal(f.interrupted, 0);
  c.update(session('A reply that arrives while they talk.')); await settle();
  assert.deepEqual(f.plays, [], 'nothing starts over the person');
  f.words('actually make it shorter', true); await settle();
  assert.equal(f.interrupted, 1); assert.deepEqual(f.sends, ['actually make it shorter']);
});
await scenario('short sentences join into one utterance after a small first one', async (c, f) => {
  await c.start(true); c.update(answer('Sure. It is ten degrees. Bring a coat. Rain is likely later.')); await settle();
  assert.deepEqual(f.plays, ['Sure.']);
  f.playWait.resolve(); await settle();
  assert.deepEqual(f.plays, ['Sure.', 'It is ten degrees. Bring a coat. Rain is likely later.']);
});
await scenario('Automatic leaves a robotic device voice for the server voice', async (c, f) => {
  f.local = { listen: true, speak: true, natural: false }; await c.start(true);
  c.update(answer('An answer.')); await settle();
  assert.equal(f.calls.filter(x => x[0] === 'speak').length, 1);
});
await scenario('Automatic still speaks with a robotic voice when the server has none', async (c, f, config) => {
  f.local = { listen: true, speak: true, natural: false }; f.api.getVoice = async () => ({ ...config(), server: { state: 'unsupported', listen: false, speak: false } });
  await c.start(true); c.update(answer('An answer.')); await settle();
  assert.equal(f.calls.filter(x => x[0] === 'speak').length, 0); assert.deepEqual(f.plays, ['An answer.']);
});
await scenario('words repeating an earlier reply are not echo while nothing plays', async (c, f) => {
  await c.start(true); c.update(answer('The moon keeps the same face toward us.')); await settle();
  f.playWait.resolve(); await settle();
  c.update(session(null, false, [assistant('The moon keeps the same face toward us.')], 'running')); await settle();
  const t = clock(Date.now() + 1000);
  try {
    f.words('why does the moon keep the same face', false);
    f.words('why does the moon keep the same face', true); await settle();
    assert.deepEqual(f.sends, ['why does the moon keep the same face']);
  } finally { t.restore(); }
});
// A recogniser gives its final some time after the sound it heard: the end of
// the reply's echo arrives after the reply has ended.
for (const status of ['idle', 'running']) await scenario(`a late final of the reply's own echo is not sent (${status})`, async (c, f) => {
  await c.start(true); c.update(answer('The moon keeps the same face toward us.')); await settle();
  f.words('the moon keeps the', false);
  f.playWait.resolve(); c.update(session(null, false, [assistant('The moon keeps the same face toward us.')], status)); await settle();
  const t = clock(Date.now() + 900);
  try {
    f.words('the moon keeps the same face toward us', true); await settle();
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
    // The next phrase is the person's own again.
    t.step(2000); f.words('tell me more', true); await settle();
    assert.deepEqual(f.sends, ['tell me more']);
  } finally { t.restore(); }
});
await scenario('a badly misheard echo is neither sent nor allowed to end the turn', async (c, f) => {
  await c.start(true); c.update(answer('The moon keeps the same face toward us because it spins once per orbit.')); await settle();
  f.words('them who n keeps a sane faith towards us', false);
  f.words('them who n keeps a sane faith towards us', true); await settle();
  assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
});
await scenario('words over the reply that share a few of its words still interrupt', async (c, f) => {
  await c.start(true); c.update(answer('The moon keeps the same face toward us because it spins once per orbit.')); await settle();
  f.words('how long does one orbit', false); f.words('how long does one orbit take', true); await settle();
  assert.deepEqual(f.sends, ['how long does one orbit take']); assert.equal(f.interrupted, 1);
});
await scenario('a misheard echo in a recorded clip is not sent', async (c, f) => {
  f.local.listen = false; await c.start(true);
  c.update(answer('The moon keeps the same face toward us because it spins once per orbit.')); await settle();
  const t = clock(1000);
  try {
    f.transcribeWait = defer();
    c.input.recorder.level = () => .6; for (let i = 0; i < 30; i++) { c.tick(c.generation); t.step(40); }
    c.input.recorder.level = () => 0; for (let i = 0; i < 40; i++) { c.tick(c.generation); t.step(40); }
    await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    f.transcribeWait.resolve({ text: 'them who n keeps a sane faith towards us' }); await settle(); await settle();
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
  } finally { t.restore(); }
});
await scenario('the echo of a short last line, first heard just after it ends, is not sent', async (c, f) => {
  await c.start(true); c.update(answer('Sure.')); await settle();
  f.playWait.resolve(); c.update(session(null, false, [assistant('Sure.')], 'idle')); await settle();
  const t = clock(Date.now() + 600);
  try {
    f.words('sure', false); t.step(300); f.words('sure', true); await settle();
    assert.deepEqual(f.sends, []);
  } finally { t.restore(); }
});
check('a clock that steps back mid-phrase still ends the phrase', () => {
  const p = new Pauses();
  p.tick(0, 1_700_000_000_000);
  for (let t = 1000; t <= 1480; t += 40) p.tick(.5, t);
  assert.equal(p.hasSpeech, true, 'voice is still counted');
  assert.equal(p.tick(0, 1480 + 1000).finish, true);
});
check('sentence cuts: decimals, abbreviations, initials, ellipses, quotes', () => {
  assert.equal(sentence('It costs 3.', false), null, 'a price split across deltas');
  assert.equal(sentence('It costs 3.50 today. Next', false).text, 'It costs 3.50 today. ');
  assert.equal(sentence('Ask Dr.', false), null);
  assert.equal(sentence('Ask Dr. ', false), null);
  assert.equal(sentence('Ask Dr. Zindle about it. Next', false).text, 'Ask Dr. Zindle about it. ');
  assert.equal(sentence('Use fruit, e.g. apples or pears. Next', false).text, 'Use fruit, e.g. apples or pears. ');
  assert.equal(sentence('Q. B. N. Zindle wrote it. Next', false).text, 'Q. B. N. Zindle wrote it. ');
  assert.equal(sentence('Well... maybe not. Next', false).text, 'Well... maybe not. ');
  assert.equal(sentence('Wait...', false), null);
  assert.equal(sentence('He said "Stop." Then he left.', false).text, 'He said "Stop." ');
  assert.equal(sentence('It came in No. 5 of the series. Next', false).text, 'It came in No. 5 of the series. ');
  assert.equal(sentence('Let me check.', false).text, 'Let me check.', 'a plain sentence at the end of a delta starts at once');
  assert.equal(sentence('今日は晴れです。明日', false).text, '今日は晴れです。');
});
check('sentence cuts: list items, headings, numbered lists and soft line breaks', () => {
  assert.equal(sentence('- milk\n- bread\n', false).text, '- milk\n');
  assert.equal(sentence('- bread\n', false).text, '- bread\n');
  assert.equal(sentence('## Steps\nFirst do this.', false).text, '## Steps\n');
  assert.equal(sentence('1. Open the app\n2. Tap voice', false).text, '1. Open the app\n');
  assert.equal(sentence('Here are the steps:\n- one', false).text, 'Here are the steps:\n');
  assert.equal(sentence('This line wraps\nhere and ends. Next', false).text, 'This line wraps\nhere and ends. ');
});
check('a very long run without a stop is cut at a clause, not mid-phrase', () => {
  const text = 'word '.repeat(60) + 'then a clause, ' + 'more '.repeat(80);
  const part = sentence(text, false);
  assert.ok(part.text.endsWith('clause, '), part.text.slice(-20));
});
check('spoken text: marks, emphasis, html, footnotes, task lists', () => {
  assert.equal(spoken('**bold** *it* _under_ ~~gone~~ snake_case'), 'bold it under gone snake case');
  assert.equal(spoken('line<br>next'), 'line next');
  assert.equal(spoken('> quoted text'), 'quoted text');
  assert.equal(spoken('True[^1].'), 'True.');
  assert.equal(spoken('- [x] Done'), 'Done.');
  assert.equal(spoken('- milk\n- bread\n'), 'milk. bread.');
  assert.equal(spoken('## Steps'), 'Steps.');
  assert.equal(spoken('---'), '');
});
check('spoken text: emoji, arrows, bullets and slashes', () => {
  assert.equal(spoken('Great job 🎉👍🏽 see you ❤️'), 'Great job see you');
  assert.equal(spoken('Open Settings → Voice'), 'Open Settings, Voice');
  assert.equal(spoken('A -> B'), 'A, B');
  assert.equal(spoken('Fast · Private'), 'Fast, Private');
  assert.equal(spoken('and/or on 12/14'), 'and or on 12/14');
});
check('spoken text: symbols get English words only in English', () => {
  assert.equal(spoken('50% of A & B at 20°C, ~3 km'), '50 percent of A and B at 20 degrees Celsius, about 3 km');
  assert.equal(spoken('50% de A & B à 20°C', 'fr-FR'), '50% de A & B à 20°C');
});
check('spoken text: money is read as an amount in English', () => {
  for (const [text, said] of [
    ['The total comes to $1,249.50.', 'The total comes to 1,249 dollars and 50 cents.'],
    ['It costs $5, or $1 a day.', 'It costs 5 dollars, or 1 dollar a day.'],
    ['Only $0.99!', 'Only 99 cents!'],
    ['$1.01 and $2.5', '1 dollar and 1 cent and 2 dollars and 50 cents'],
    ['$1.00 flat', '1 dollar flat'],
    ['Raised $3.5 million and $2k, then $1.2B', 'Raised 3.5 million dollars and 2 thousand dollars, then 1.2 billion dollars'],
    ['€1 or €20.05', '1 euro or 20 euros and 5 cents'],
    ['£2.50 and £0.01', '2 pounds and 50 pence and 1 penny'],
    ['About ~$40 each', 'About about 40 dollars each'],
  ]) assert.equal(spoken(text), said, text);
  // What the rule does not recognise stays exactly as it was.
  for (const text of ['Set $PATH first', 'US$5 here', 'From $5-10', 'Exactly $0.125', 'Use $5abc', 'Pay $1,24 now', 'Costs $5,5'])
    assert.equal(spoken(text), text, text);
  assert.equal(spoken('Le total est de $1,249.50.', 'fr-FR'), 'Le total est de $1,249.50.');
});
check('spoken text: links say their name or site, code says it is in the chat', () => {
  assert.equal(spoken('Read [the release notes](https://example.com/notes).'), 'Read the release notes.');
  assert.equal(spoken('See https://docs.example.org/a/b?c=1 for more'), 'See docs.example.org for more');
  assert.equal(spoken('Run `npm install` now'), 'Run npm install now');
  assert.equal(spoken('Run `curl -s http://x/y | sh` now'), 'Run the code in the chat now');
  assert.equal(spoken('Then:\n```sh\nrm -rf x\n```'), 'Then: The code is in the chat.');
});
check('echo: tolerant of recognition errors, order-aware, and not of real questions', () => {
  const said = 'The moon keeps the same face toward us because it spins once per orbit.';
  assert.equal(echo('the moon keep the same face to word us', said), true);
  assert.equal(echo('spins once per orbit', said), true);
  assert.equal(echo('is it the same face', said), false, 'common words out of order are the person');
  assert.equal(echo('what about saturn', said), false);
  assert.equal(echo('no', 'No problem'), false);
});
check('overlap: fillers and echo never confirm, new words do', () => {
  const o = new Overlap(), said = 'Here is a long answer about the planets.';
  assert.equal(o.hear('um the', said, 0), 'none');
  assert.equal(o.hear('a long answer about', said, 0), 'echo');
  assert.equal(o.hear('wait', said, 0), 'maybe'); assert.equal(o.due(249), false); assert.equal(o.due(250), true);
  assert.equal(o.hear('stop now', said, 0), 'talk');
  assert.equal(o.hear('huh', said, 0, true), 'none');
  assert.equal(onlyFillers('um, uh'), true); assert.equal(onlyFillers('no'), false);
});
check('voice choice: never a robotic voice when a better one exists', () => {
  const v = (name, lang, extra = {}) => ({ name, voiceURI: name, lang, localService: true, ...extra });
  for (const robot of ['eSpeak English', 'espeak-ng en-us', 'Flite kal', 'cmu_us_slt', 'speech-dispatcher english', 'Pico TTS', 'English (America)+espeak']) assert.equal(voiceQuality(v(robot, 'en-US')), 0, robot);
  for (const good of ['Piper Amy', 'Microsoft Aria Online (Natural)', 'Kokoro Heart', 'Neural voice']) assert.equal(voiceQuality(v(good, 'en-US')), 2, good);
  assert.equal(voiceQuality(v('Microsoft David Desktop', 'en-US')), 1);
  const voices = [v('eSpeak English', 'en-US', { default: true }), v('Cloud Voice', 'en-US', { localService: false }), v('Piper Alan', 'en-GB'), v('Piper Amy', 'en-US')];
  assert.equal(pickVoice(voices, 'en-US').name, 'Piper Amy');
  assert.equal(pickVoice([v('eSpeak English', 'en-US'), v('Microsoft David Desktop', 'en-US')], 'en-US').name, 'Microsoft David Desktop');
  assert.equal(pickVoice([v('A', 'en_GB'), v('B', 'en-US', { default: true })], 'en-GB').name, 'A', 'exact locale before default');
  assert.equal(pickVoice(voices, 'fr-FR'), undefined);
});
check('voice choice: Automatic speaks on the device only with a natural voice or no server voice', () => {
  assert.equal(deviceSpeaks('auto', { speak: true, natural: false }, true), false);
  assert.equal(deviceSpeaks('auto', { speak: true, natural: false }, false), true);
  assert.equal(deviceSpeaks('auto', { speak: true, natural: true }, true), true);
  assert.equal(deviceSpeaks('device', { speak: true, natural: false }, true), true);
  assert.equal(deviceSpeaks('auto', { speak: false, natural: false }, false), false);
  assert.equal(serverMaySpeak({ speak: true, state: 'ready' }), true);
  assert.equal(serverMaySpeak({ speak: false, state: 'missing', preparation: 'getting_ready' }), true);
  for (const off of [{ state: 'unsupported' }, { state: 'missing', preparation: 'off' }, { state: 'failed' }, { state: 'ready' }]) assert.equal(serverMaySpeak({ speak: false, ...off }), false, JSON.stringify(off));
  assert.equal(serverMaySpeak(undefined), false);
});
await asyncCheck('voice choice: support() reports natural only for a good device voice', async () => {
  captureFixture(); Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Linux Desktop' } });
  const set = voices => { globalThis.speechSynthesis = { getVoices: () => voices, addEventListener() {}, removeEventListener() {} }; };
  set([{ name: 'English (America)+espeak', lang: 'en-US', localService: true }]);
  assert.deepEqual(await nativeEngines.support('en-US'), { listen: false, speak: true, natural: false, voice: 'English (America)+espeak' });
  set([{ name: 'English (America)+espeak', lang: 'en-US', localService: true }, { name: 'Piper Amy', lang: 'en-US', localService: true }]);
  assert.deepEqual(await nativeEngines.support('en-US'), { listen: false, speak: true, natural: true, voice: 'Piper Amy' });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Android' } });
  for (const [engine, natural] of [['com.google.android.tts', true], ['com.samsung.SMT', true], ['com.svox.pico', false], ['com.reecedunn.espeak', false]]) {
    globalThis.__nativeModule = async () => ({ invoke: async () => ({ listen: true, speak: true, voice: 'en-us-x-voice', engine }) });
    assert.equal((await nativeEngines.support('en-US')).natural, natural, engine);
  }
});
await asyncCheck('voice choice: the device player uses the best voice, not the first', async () => {
  captureFixture(); Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Desktop' } });
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  let spokenWith;
  globalThis.speechSynthesis = { getVoices: () => [{ name: 'eSpeak English', lang: 'en-US', localService: true }, { name: 'Piper Amy', lang: 'en-US', localService: true }], speak(u) { spokenWith = u.voice.name; u.onend(); }, cancel() {} };
  await nativeEngines.playback('en-US', true).play('Hello.');
  assert.equal(spokenWith, 'Piper Amy');
});

// ---- The reply's own echo (Atlas speaking over the loudspeaker) ----
// A loudspeaker next to the microphone: the server's recognizer hears the
// reply and reports its words 1.7 to 1.9 s after the sound. They must never
// hold the reply, and never be sent as the person's message.
const { Played, stripEcho, personWords } = await import(flowUrl);
const moon = ['The moon keeps the same face toward us', 'because it rotates once each time it completes an orbit around the Earth.', 'Its far side gets just as much sunlight as the side we can see.'];
const moonReply = moon.join(' ');
check('echo: the record of what was played answers by time, not by a timer that runs out between pieces', () => {
  const played = new Played();
  assert.equal(played.since(0), '');
  played.start(moon[0], 1000);
  assert.equal(played.since(5000), moon[0], 'a line that still sounds was heard at any later time');
  played.stop(3500);
  // 313 ms after it ended, with the next piece not yet sounding (recorded call echo 3).
  assert.equal(played.since(3813 - 3000), moon[0]);
  assert.equal(played.since(3600), '', 'a phrase that began after it went quiet heard none of it');
  played.start(moon[1], 4200); played.stop(8300); played.start(moon[2], 8400);
  assert.equal(played.since(1500), moonReply, 'a phrase heard over the whole reply is compared with all of it');
  assert.equal(played.since(8350), moon[2]);
  // A hold and going on is the same line, not a second one.
  played.stop(9000); played.start(moon[2], 12000);
  assert.equal(played.since(9500), moon[2]);
  played.clear(); assert.equal(played.since(0), '');
});
check('echo: the words of the reply are taken out of what was heard, and what remains is the person', () => {
  // Recorded: the recognizer's own mistakes inside the reply ("faced", "in orbit", "some as").
  assert.equal(personWords('the moon keeps the same face towards', moon[0]), '');
  assert.equal(personWords('the moon keeps the same faced', moon[0]), '');
  assert.equal(personWords("the moon keeps the same face toward us because it rotates once each time it completes in orbit around the earth it's far side gets just as much some as the side we can see", moonReply), '');
  assert.equal(personWords("because it rotates once each time it completes in orbit around the earth it's far side gets just as much some i this the", moon.slice(1).join(' ')), '');
  assert.equal(personWords('the', moon[0]), ''); assert.equal(personWords('the moon', moon[0]), '');
  // Recorded in two cough calls: one misheard word of the echo that was not corrected for a third of a second.
  assert.equal(personWords('the men', moon[0]), ''); assert.equal(personWords('the main', moon[0]), '');
  // Recorded in two noise calls: three wrong words in the middle of the reply, taken back 190 ms later.
  assert.equal(personWords('the moon keeps the same face toward us because it rotates once each time it completes and are better', moonReply), '');
  assert.equal(personWords('the moon keeps the same face toward us because rotate once each time at least in', moonReply), '');
  // A finished phrase needs fewer new words than one still being heard.
  assert.equal(personWords('the moon keeps the same face toward us wait stop please', moonReply), '');
  assert.equal(personWords('the moon keeps the same face toward us wait stop please', moonReply, 3), 'wait stop please');
  assert.equal(personWords('yes', moon[0]), 'yes'); assert.equal(personWords('the door is open', moon[0]), 'the door is open');
  // Recorded interruption ("Actually stop and tell me about Saturn instead", as the recognizer heard it over the reply).
  assert.equal(personWords('the moon keeps the same face toward us least i and tell me about on ladder and instead', moonReply), 'least i and tell me about on ladder and instead');
  assert.equal(personWords('the moon keeps the same face toward us echoes least i can tell me about', moonReply), 'echoes least i can tell me about');
  // Late in a long reply the heard text is nearly all echo: the person still gets through.
  assert.equal(personWords("because it rotates once each time it completes an orbit around the earth its far side gets just as much sunlight as the side actually stop and tell me about saturn instead", moonReply), 'actually stop and tell me about saturn instead');
  // The person's words before, between and without the reply's.
  assert.equal(personWords('stop please I need something else', moonReply), 'stop please I need something else');
  assert.equal(personWords('wait what about mars the moon keeps the same face', moonReply), 'wait what about mars');
  assert.equal(personWords('why does the moon keep the same face', ''), 'why does the moon keep the same face');
  assert.equal(stripEcho('tell me about saturn', moonReply), 'tell me about saturn');
});
// One recorded call played back through the real conversation: the reply's
// lines sound and end at the recorded times, the microphone carries their
// echo, and the server's words arrive when they did.
async function recorded(c, f, body) {
  f.local.listen = false; f.server = { stream: true }; await c.start(true);
  const t = clock(100_000);
  try {
    let level = 0; c.input.recorder.level = () => level;
    const to = ms => { for (; t.get() < 100_000 + ms; t.step(40)) c.tick(c.generation); };
    await body({ to, at: () => t.get() - 100_000, level: v => { level = v; }, words: text => f.liveWords({ text, stable: 0 }) });
  } finally { t.restore(); }
}
await scenario('recorded call echo 3: the reply\'s own words 313 ms after a piece ended do not stop the next piece', async (c, f) => {
  await recorded(c, f, async r => {
    c.update(answer(moonReply)); await settle();
    assert.deepEqual(f.plays, [moon[0]]);
    r.level(.6); r.to(1459); r.words('the'); r.to(1587); r.words('the moon'); r.to(1848); r.words('the moon keeps');
    r.to(1883); r.words('the moon keeps the'); r.to(2166); r.words('the moon keeps the same'); r.to(2562); r.words('the moon keeps the same face');
    // The first piece ends; the second is not sounding yet.
    r.to(2830); f.delayAudio = true; f.playWait.resolve(); await settle(); r.level(0);
    r.to(3143); r.words('the moon keeps the same face towards');
    r.to(3600);
    assert.equal(f.ducks, undefined); assert.equal(f.audioCancels, undefined, 'the waiting piece was not thrown away');
    assert.notEqual(f.current(), 'paused');
    f.startAudio(); await settle();
    assert.deepEqual(f.plays, [moon[0], moon[1]]); assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
  });
});
await scenario('recorded call echo noise 2: a misheard word that is corrected into the reply\'s own does not hold it', async (c, f) => {
  await recorded(c, f, async r => {
    c.update(answer(moonReply)); await settle();
    r.level(.6); r.to(2009); r.words('the'); r.to(2354); r.words('the main');
    r.to(2438); r.words('the moon'); r.to(2565); r.words('the moon keeps the');
    // 255 ms after "the main": the old guess would have come due here.
    r.to(3000);
    assert.equal(f.ducks, undefined); assert.equal(f.current(), 'speaking'); assert.equal(f.interrupted, 0);
    // A word that stays is still the person's.
    r.words('the moon keeps the same face toward us hello'); r.to(3100); assert.equal(f.ducks, undefined, 'one leftover word next to the echo is not enough');
    // Recorded in two noise calls: three wrong words the recognizer took back a moment later.
    r.words('the moon keeps the same face toward us and are better'); r.to(3400); assert.equal(f.ducks, undefined);
    r.words('the moon keeps the same face toward us hello can you stop now');
    assert.equal(f.ducks, undefined, 'no evidence of extra sound, even now');
  });
});
await scenario('recorded call echo cough 1: one misheard word of the echo that stays uncorrected for 440 ms does not hold the reply', async (c, f) => {
  await recorded(c, f, async r => {
    c.update(answer(moonReply)); await settle();
    r.level(.6); r.to(2578); r.words('the'); r.to(2956); r.words('the men');
    // The recorded hold came 265 ms later; the next words 444 ms later.
    r.to(3400); assert.equal(f.ducks, undefined); assert.equal(f.current(), 'speaking');
    r.words('the men keeps the'); r.to(3507); r.words('the men keeps the same'); r.to(4000);
    assert.equal(f.ducks, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.sends, []);
  });
});
await scenario('recorded call echo 1: the whole reply heard back is not sent as the next message', async (c, f) => {
  await recorded(c, f, async r => {
    c.update(answer(moonReply)); await settle();
    r.level(.6); r.to(2400); r.words('the moon keeps the same faced');
    r.to(3168); f.playWait.resolve(); await settle();
    r.to(3407); r.words('the moon keeps the same face towards');
    r.to(6000); r.words('the moon keeps the same face toward us because it rotates once each');
    r.to(8538); f.playWait.resolve(); await settle();
    r.to(10000); r.words("the moon keeps the same face toward us because it rotates once each time it completes in orbit around the earth it's far side gets just as");
    assert.deepEqual(f.plays, moon); assert.equal(f.ducks, undefined); assert.equal(f.audioCancels, undefined);
    r.to(12507); f.playWait.resolve(); await settle();
    // The reply is over and the room is quiet: the phrase the microphone heard is transcribed.
    f.transcribeWait = defer(); r.level(0); r.to(14500); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    f.transcribeWait.resolve({ text: "the moon keeps the same face toward us because it rotates once each time it completes in orbit around the earth it's far side gets just as much some as the side we can see" });
    await settle(); await settle();
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
  });
});
await scenario('recorded call echo interrupt 2: a real interruption holds the reply and only the person\'s words are sent', async (c, f) => {
  await recorded(c, f, async r => {
    c.update(answer(moonReply)); await settle();
    r.level(.6); r.to(2901); r.words('the moon keeps the same face');
    r.to(3127); f.playWait.resolve(); await settle();
    f.outPower = .1; r.level(.24);
    r.to(4624); r.words('the moon keeps the same face toward us');
    r.to(6120); r.level(1);
    r.to(6151); r.words('the moon keeps the same face toward us economy'); assert.equal(f.ducks, undefined);
    r.to(6451); r.words('the moon keeps the same face toward us economy die and');
    r.to(6635); r.words('the moon keeps the same face toward us echoes least i');
    r.to(6900); r.words('the moon keeps the same face toward us least i and tell me about');
    assert.deepEqual(f.ducks, [true], 'the reply is held once the person\'s words are clear');
    f.transcribeWait = defer(); r.to(7800); r.level(0); r.to(9600); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    f.transcribeWait.resolve({ refined: true, text: 'the moon keeps the same face toward us least i and tell me about on ladder and instead' });
    await settle(); await settle();
    assert.deepEqual(f.sends, ['least i and tell me about on ladder and instead']);
  });
});

// ---- Lowering the reply while someone may be talking over it ----
const { Duck, duckBack, duckLongest, wordsNeeded, pauseLongest } = await import(flowUrl);
// A reply through a loudspeaker: its sound rises and falls like speech with a
// short pause every 2.5 s; the microphone hears `share` of it `delay` ms
// later, plus whatever else sounds in the room (`extra(ms)`, root mean
// square). A lowered reply plays at a third, and so does its echo.
function listening({ share = .6, delay = 40, extra = () => 0, until = 20_000 }) {
  const duck = new Duck(), history = [], spans = [], talks = [];
  let soft = false, level = 1;
  for (let ms = 0; ms < until; ms += 40) {
    level += ((soft ? .33 : 1) - level) * .55;
    const said = .12 * (.55 + .45 * Math.sin(ms / 53)) * (ms % 2500 < 2300 ? 1 : 0) * level;
    history.push(said);
    const echo = share * (history[history.length - 1 - Math.round(delay / 40)] ?? 0), other = extra(ms);
    const next = duck.tick(Math.sqrt(echo * echo + other * other), said, ms);
    if (next && !soft) spans.push([ms]); if (!next && soft) spans.at(-1).push(ms);
    // When the extra sound has gone on like a voice (the reply would pause there).
    if (duck.talking) talks.push(ms);
    soft = next;
  }
  return { spans, talks, duck };
}
const room = options => listening(options).spans;
// Someone talking from `from` to `to`: syllables about four a second, a short gap between words.
const talker = (from, to, loud) => ms => ms < from || ms >= to ? 0 : (ms - from) % 900 >= 780 ? loud * .03 : loud * (.12 + .88 * Math.abs(Math.sin(Math.PI * (ms - from) / 230)));
check('two syllables from a loudspeaker cannot consume the one sound pause before a person speaks', () => {
  const duck = new Duck();
  let now = 1000;
  for (; now < 4000; now += 40) duck.tick(.058, .1, now);
  // From a recorded call. The second peak on the microphone is the loud word
  // measured on the speaker a few frames before, not a second voice.
  for (const [mic, out] of [[54,189],[48,225],[76,178],[82,147],[168,97],[118,23],[105,2],
    [64,136],[49,301],[20,296],[3,187],[106,187],[212,80],[204,60]]) {
    duck.tick(mic / 1000, out / 1000, now); now += 40;
    assert.equal(duck.talking, false);
  }
});
check('a fading echo cannot spend the dip before a cough arrives', () => {
  const duck = new Duck();
  let now = 1000;
  for (; now < 4000; now += 40) duck.tick(.06, .1, now);
  // The output meter was sampled only twice in a batch. The first
  // microphone peak was the reply, half a second before the cough.
  for (const [mic, out] of [[40,52],[33,52],[3,52],[1,52],[53,52],[161,50],[139,13],[74,15],
    [32,15],[31,11],[1,10],[10,20],[7,19],[5,16],[8,9],[15,19],[16,12],[103,3],[214,2],[256,3]]) {
    duck.tick(mic / 1000, out / 1000, now); now += 40;
    assert.equal(duck.talking, false);
    if (now < 4680) assert.equal(duck.soft, false);
  }
});
check('a stale quiet speaker reading during calibration cannot hide the next voice', () => {
  const duck = new Duck();
  let t = 1000;
  const frame = (mic, out) => { duck.tick(mic, out, t); t += 40; };
  frame(0, .12);
  for (const mic of [0, 0, 0, 0, 0, 0, 0, .12, .11, .14, .15, .16, .11, .09, .05]) frame(mic, .01);
  for (; t < 3600;) frame(.06, .1);
  for (; t < 4200;) frame(talker(3600, 4200, .24)(t), .1);
  assert.equal(duck.soft, true);
});
check('an echo peak followed by a cough can lower but never hold the reply', () => {
  const duck = new Duck();
  let now = 1000;
  for (; now < 4000; now += 40) duck.tick(.06, .1, now);
  // The first peak follows two loud frames on the speaker (recorded).
  for (const [mic, out] of [[19,293],[2,292],[63,145],[196,57],[192,11],[127,59],[35,59],[58,75],[16,75],[6,96],[25,165],[46,202],[82,47],[216,47],[290,65],[240,10],[150,10],[20,10],[10,10]]) {
    duck.tick(mic / 1000, out / 1000, now); now += 40;
    assert.equal(duck.talking, false);
  }
  assert.equal(duck.soft, true);
});
check('the first loud vowel lowers before the next speaker peak can hide it', () => {
  const duck = new Duck();
  for (let now = 1000; now <= 4000; now += 40) duck.tick(.065, .1, now);
  duck.tick(.08, .10, 4040);
  assert.equal(duck.tick(.23, .16, 4080), true);
  assert.equal(duck.talking, false);
});
check('a short loud onset beyond the loudest recent echo lowers before the vowel ends but cannot hold', () => {
  const duck = new Duck();
  for (let now = 1000; now <= 4000; now += 40) duck.tick(.056, .1, now);
  // The beginning of a word, followed by a closure. Waiting for the
  // average to rise over 200 ms misses this entire syllable.
  duck.tick(.18, .12, 4040);
  assert.equal(duck.tick(.19, .14, 4080), true);
  assert.equal(duck.talking, false);
});
check('starved page: a delayed loud frame cannot lower the reply or promote a cough to speech', () => {
  const duck = new Duck();
  for (let now = 1000; now <= 4000; now += 40) duck.tick(.03, .12, now);
  duck.tick(.4, .12, 4040);
  assert.equal(duck.tick(.4, .12, 4840), false);
  assert.equal(duck.talking, false);
});
check('duck: the reply\'s own echo never lowers it, near or far, loud or late', () => {
  for (const share of [0, .2, .6, 1]) for (const delay of [0, 40, 120, 240]) assert.deepEqual(room({ share, delay }), [], `share ${share}, delay ${delay} ms`);
});
check('duck: a voice over the reply lowers it within about a third of a second, and it comes back after the voice', () => {
  // Someone talks from 8 s to 10.5 s: quietly with headphones, louder next to a loudspeaker.
  for (const [share, voice] of [[0, .04], [.3, .09], [.6, .15]]) {
    const spans = room({ share, extra: talker(8000, 10_500, voice) });
    assert.equal(spans.length, 1, `share ${share}: ${JSON.stringify(spans)}`);
    const [from, to] = spans[0];
    assert.ok(from - 8000 <= 360, `share ${share}: lowered ${from - 8000} ms after the voice began`);
    assert.ok(to >= 10_500 + duckBack - 200 && to <= 10_500 + duckBack + 900, `share ${share}: back at ${to}`);
  }
});
check('duck: a voice no louder than a loud echo cannot be told from it by sound, so nothing is lowered (words still stop the reply)', () => {
  assert.deepEqual(room({ share: .6, extra: ms => ms >= 8000 && ms < 10_500 ? .06 : 0 }), []);
});
check('duck: after a hold the next reply starts at full volume (recorded: it was lowered for 1.5 s by the voice that had stopped the one before)', () => {
  const duck = new Duck(); let ms = 0;
  const sound = (mic, out, until) => { let soft = false; for (; ms < until; ms += 40) soft = duck.tick(mic, out, ms); return soft; };
  sound(.06, .1, 3000);
  // A voice over the reply: lowered. Confirmed words hold the reply, and the conversation tells the duck to rest.
  assert.equal(sound(.25, .1, 3400), true);
  duck.rest(); assert.equal(duck.soft, false);
  // Three seconds later the next reply is asked for and nothing sounds yet, then it plays.
  ms += 3000;
  assert.equal(sound(0, 0, ms + 600), false, 'nothing sounds: nothing to lower');
  assert.equal(sound(.06, .1, ms + 3000), false, 'the next reply and its echo alone');
  assert.ok(duck.share > .3 && duck.share < 1, 'how much of the reply the microphone hears is kept');
});
check('duck: a click is at most one short dip, a cough is one soft dip, and a noise that stays stops counting', () => {
  // A loud click (a door, a clap): nothing, or one short dip. A quiet one: nothing.
  const click = room({ extra: ms => ms >= 8000 && ms < 8120 ? .2 : 0 });
  assert.ok(click.length <= 1 && (!click.length || click[0][1] - click[0][0] <= duckBack + 400), JSON.stringify(click));
  assert.deepEqual(room({ extra: ms => ms >= 8000 && ms < 8120 ? .04 : 0 }), []);
  const cough = room({ extra: ms => ms >= 8000 && ms < 8500 ? .15 : 0 });
  assert.equal(cough.length, 1); assert.ok(cough[0][1] - cough[0][0] <= 500 + duckBack + 900, JSON.stringify(cough));
  // A fan switched on at 8 s and left on: lowered once, for no longer than the limit, then the room's new level.
  const fan = room({ share: .2, extra: ms => ms >= 8000 ? .06 : 0, until: 40_000 });
  assert.equal(fan.length, 1, JSON.stringify(fan)); assert.ok(fan[0][1] - fan[0][0] <= duckLongest + 100, JSON.stringify(fan));
});

check('pause on a voice: someone talking over the reply is noticed as talking within about two thirds of a second, with headphones or next to a loudspeaker', () => {
  for (const [share, loud] of [[0, .05], [.3, .12], [.6, .25]]) {
    const { talks, spans } = listening({ share, extra: talker(8000, 10_500, loud) });
    assert.ok(talks.length, `share ${share}: never noticed`);
    assert.ok(talks[0] - 8000 >= 600 && talks[0] - 8000 <= 900, `share ${share}: noticed ${talks[0] - 8000} ms after the voice began`);
    assert.ok(spans[0][0] <= talks[0], 'the reply is lowered first');
  }
});
check('pause on a voice: the reply\'s own echo, a click, a cough and a quiet room noise are never taken for talking', () => {
  for (const share of [0, .2, .6, 1]) for (const delay of [0, 40, 120, 240]) assert.deepEqual(listening({ share, delay }).talks, [], `echo alone, share ${share}, delay ${delay} ms`);
  const sounds = {
    'a loud click': ms => ms >= 8000 && ms < 8120 ? .3 : 0,
    'a cough': ms => ms >= 8000 && ms < 8180 ? .3 * Math.sin(Math.PI * (ms - 8000) / 180) ** .65 : 0,
    'a long cough': ms => ms >= 8000 && ms < 8500 ? .15 : 0,
  };
  for (const [name, extra] of Object.entries(sounds)) for (const share of [.2, .6]) assert.deepEqual(listening({ share, extra }).talks, [], `${name}, share ${share}`);
  // A room's noise that stays below the reply's echo (a loudspeaker next to the microphone).
  assert.deepEqual(listening({ share: .6, extra: ms => ms >= 8000 && ms < 12_000 ? .03 * (1 + .5 * Math.sin(ms / 61)) : 0 }).talks, [], 'a quiet room noise under the echo');
});
check('pause on a voice: a clatter over a low room sound cannot hold the reply on the quiet tail', () => {
  // Microphone levels up to two unwanted pauses on the loudspeaker rig.
  for (const levels of [
    [4, 5, 5, 8, 4, 3, 4, 15, 19, 14, 4, 6, 4, 4, 4, 3, 3, 3],
    [8, 4, 4, 4, 6, 6, 4, 5, 3, 5, 4, 4, 4, 4, 3, 3, 4, 5],
  ]) {
    const duck = new Duck();
    for (let t = 1000; t < 4000; t += 40) duck.tick(.006, .01, t);
    for (const [i, rms] of levels.entries()) duck.tick(rms / 100, .01, 4000 + i * 40);
    assert.equal(duck.talking, false);
  }
});
check('a steady noise gets one brief dip at most and never a hold', () => {
  for (const share of [0, .2, .6]) for (const level of [.06, .2]) {
    const { talks, spans } = listening({ share, extra: ms => ms >= 8000 ? level : 0 });
    assert.equal(talks.length, 0, `first hold at ${talks[0]}`);
    assert.ok(spans.length <= 1 && spans.every(([a, b]) => b - a <= 600), JSON.stringify(spans));
  }
});
check('a loudspeaker peak before a fan starts is not a first syllable', () => {
  for (const share of [.6, 1]) for (const delay of [0, 120, 240]) for (const level of [.09, .12, .15]) {
    const { talks, spans } = listening({ share, delay, extra: ms => ms >= 7320 ? level : 0 });
    assert.equal(talks.length, 0, `first hold at ${talks[0]}`);
    assert.ok(spans.length <= 1 && spans.every(([a, b]) => b - a <= 600), JSON.stringify(spans));
  }
});
check('a room clatter and a noisy tail never combine to hold the reply', () => {
  const duck = new Duck();
  let now = 1000;
  for (; now < 4000; now += 40) duck.tick(.06, .1, now);
  // A high peak and then the fan under the lowered speaker on the rig.
  for (const mic of [123, 232, 88, 52, 77, 61, 37, 32, 49, 42, 35, 35, 36, 41, 43, 43, 40, 31, 34, 43, 41, 25, 55]) {
    duck.tick(mic / 1000, duck.soft ? .012 : .1, now); now += 40;
    assert.equal(duck.talking, false);
  }
  assert.equal(duck.soft, false);
});
check('noise gate: only sound clearly beyond the echo counts as something heard, and only for a while', () => {
  // The echo alone, and a quiet room noise under it: nothing was heard besides the reply.
  assert.equal(listening({ until: 12_000 }).duck.extraSince(0), false);
  assert.equal(listening({ extra: ms => ms >= 8000 ? .03 * (1 + .5 * Math.sin(ms / 61)) : 0, until: 12_000 }).duck.extraSince(0), false);
  // Someone talked from 8 s to 10.5 s.
  const { duck } = listening({ extra: talker(8000, 10_500, .25), until: 14_000 });
  assert.equal(duck.judging, true);
  assert.equal(duck.extraSince(8000), true); assert.equal(duck.extraSince(10_000), true);
  assert.equal(duck.extraSince(11_500), false, 'not after the voice had ended');
  assert.equal(new Duck().judging, false, 'nothing learned yet: the sound says nothing either way');
});
check('noise gate: by what the microphone carried, a person\'s words can be anywhere in the phrase, only outside the reply\'s own words, or nowhere', () => {
  assert.deepEqual([wordsNeeded(false), wordsNeeded(true)], [4, 2]);
  // Recorded in noise calls: four and five wrong words in a row for "it completes an orbit around".
  const four = 'the moon keeps the same face toward us because it rotates once each time and fleet and or';
  const five = "the moon keeps the same face toward us because it rotates once each time and leads and or that around the earth it's far side gets just as much so my this the side we can see";
  assert.equal(personWords(four, moonReply, wordsNeeded(false)), 'and fleet and or', 'with a voice over the reply these would count');
  assert.equal(personWords(five, moonReply, wordsNeeded(true)), 'and leads and or that');
  // Nothing but the echo reached the microphone: the echo misheard, however many words.
  assert.equal(personWords(four, moonReply, wordsNeeded(false), 'nowhere'), '');
  assert.equal(personWords(five, moonReply, wordsNeeded(true), 'nowhere'), '');
  assert.equal(personWords('hello can you please stop talking for now', moonReply, 4, 'nowhere'), '');
  // A voice was heard only while nothing sounded: a remark after the reply or before it counts, words among the reply's do not.
  assert.equal(personWords(five, moonReply, wordsNeeded(true), 'outside'), '');
  assert.equal(personWords(`${five} what about mars then`, moonReply, wordsNeeded(true), 'outside'), 'what about mars then');
  assert.equal(personWords(`and also check tomorrow ${five}`, moonReply, wordsNeeded(true), 'outside'), 'and also check tomorrow');
  assert.equal(personWords('the been keeping', moon[0], wordsNeeded(false), 'outside'), '', 'two new words are too few there');
  // No acoustic evidence stays a veto even if the text has expired.
  assert.equal(personWords('why does the moon keep the same face', '', 4, 'nowhere'), '');
  assert.equal(personWords('why does the moon keep the same face', ''), 'why does the moon keep the same face');
  assert.equal(stripEcho(`wait ${five} stop`, moonReply, true), 'wait stop');
});

// A call through the real conversation with sound: the reply plays, the
// microphone hears `share` of it (nothing while it is held, a third while
// lowered) plus whatever else `extra(ms)` puts in the room.
async function sounded(c, f, extra, body, share = .6) {
  f.local.listen = false; f.server = { stream: true }; f.resumes = true; await c.start(true);
  const t = clock(100_000);
  try {
    let mic = 0;
    c.input.recorder.power = () => mic; c.input.recorder.level = () => Math.min(1, mic * 8);
    const to = ms => {
      for (; t.get() < 100_000 + ms; t.step(40)) {
        const at = t.get() - 100_000, held = f.ducks?.at(-1) === true || f.current() !== 'speaking';
        f.outPower = held ? 0 : .12 * (.55 + .45 * Math.sin(at / 53)) * (f.softs?.at(-1) ? .33 : 1);
        mic = Math.hypot(share * f.outPower, extra(at));
        c.tick(c.generation);
      }
    };
    await body({ to, words: text => f.liveWords({ text, stable: 0 }) });
  } finally { t.restore(); f.outPower = 0; }
}
for (const error of [false, true]) await scenario(`an earlier ${error ? 'failed' : 'empty'} final cannot release the next phrase`, async (c, f) => {
  await sounded(c, f, talker(3000, 4700, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(2000);
    f.transcribeWait = defer(); c.transcribe(c.generation); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    f.transcribeWait.resolve(error ? Promise.reject(new Error('Not heard')) : { text: '', refined: true });
    await settle(); await settle();
    assert.deepEqual(f.ducks, [true]); assert.equal(f.current(), 'paused');
    r.to(7000); await settle();
    assert.deepEqual(f.ducks, [true, false]); assert.deepEqual(f.sends, []);
  });
});
for (const lag of [0, 1500]) await scenario(`a stalled recorder cannot strand a sound hold (${lag} ms clock lag)`, async (c, f) => {
  await sounded(c, f, talker(3000, 4100, .25), async r => {
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now() - lag, ms: 40, power: rec.power(), speech: false }];
    c.update(answer(moonReply)); await settle();
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    rec.frames = () => [];
    r.to(4040); assert.deepEqual(f.ducks, [true], 'a missing frame is not a long pause');
    r.to(5200);
    assert.deepEqual(f.ducks, [true, false]); assert.equal(f.current(), 'speaking');
    assert.deepEqual(f.plays, [moon[0]]); assert.deepEqual(f.sends, []);
    assert.ok(!f.calls.some(x => x[0] === 'transcribe'), 'no invented silence to cut the phrase');
  });
});
// A hold must never upgrade the evidence for the phrase that caused it.
const instruction = 'please tell me about Saturn instead';
for (const [label, live, final, refined = true] of [
  ['long live guess returned as final', instruction, instruction, false],
  ['older server with no final source', instruction, instruction, null],
  ['murmur with no final words', 'the room no', '', false],
  ['live guess returned as final', 'the minimum and nothing', 'the minimum and nothing', false],
  ['one new word after the echo', 'please tell me about Saturn', `${moon[0]} Saturn`],
  ['one word', 'please tell me about Saturn', 'Saturn'],
  ['empty final', 'please tell me about Saturn', ''],
  ['echo final', 'please tell me about Saturn', moon[0]],
]) await scenario(`guarded final: ${label} resumes from the held spot without stopping or sending`, async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.to(4900); r.words(live);
    f.liveEnd = { text: final, engine: 'server', ...(refined === null ? {} : { refined }) };
    r.to(7400); await settle(); await settle();
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
    assert.deepEqual(f.ducks, [true, false]); assert.equal(f.audioCancels, undefined);
    assert.deepEqual(f.plays, [moon[0]]); assert.equal(f.current(), 'speaking');
  });
});
for (const [early, complete, final, sent] of [
  ['please tell me', 'please tell me about Venus instead', instruction, instruction],
  ['please', 'please tell me about Saturn instead', instruction, instruction],
  ['', '', `${moon[0]} Stop please.`, 'Stop please.'],
  ['actually stop', 'actually stop and tell me about sadder and instead', 'Actually stop and tell me about Saturn instead.', 'Actually stop and tell me about Saturn instead.'],
]) await scenario(`guarded final after live “${complete}” sends only “${sent}”`, async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(4900); r.words(early);
    f.liveEnd = { text: final, live: complete, engine: 'server', refined: true };
    r.to(7400); await settle(); await settle();
    assert.deepEqual(f.sends, [sent]); assert.equal(f.interrupted, 1);
    assert.deepEqual(f.ducks, [true]);
  });
});
for (const clear of [false, true]) await scenario(`after sound alone the reply ${clear ? 'waits for clear speech even without live words' : 'returns before a slow final hearing of a murmur'}`, async (c, f) => {
  await sounded(c, f, talker(3000, 4300, .25), async r => {
    c.update(answer(moonReply)); await settle();
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now(), ms: 40, power: rec.power(), speech: clear && rec.power() > .02 }];
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.to(4800); assert.deepEqual(f.ducks, clear ? [true] : [true, false]);
    assert.deepEqual(f.sends, []);
    if (clear) {
      f.liveEnd = { text: 'Stop please.', engine: 'server', refined: true };
      r.to(6000); await settle(); await settle();
      assert.deepEqual(f.sends, ['Stop please.']); assert.deepEqual(f.ducks, [true]);
    }
  });
});
for (const ms of [40, 160, 240]) await scenario(`guarded mixed murmur with ${ms} ms of speech-band sound`, async (c, f) => {
  await sounded(c, f, talker(3000, 4500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now(), ms: 40, power: rec.power(), speech: Date.now() >= 103800 && Date.now() < 103800 + ms }];
    r.to(4300); r.words('point the moon');
    f.liveEnd = { text: 'Complete an orange for me', engine: 'server', refined: true };
    r.to(6700); await settle(); await settle();
    assert.equal(f.sends.length, ms >= 200 ? 1 : 0);
    assert.deepEqual(f.ducks, ms >= 200 ? [true] : [true, false]);
  });
});
await scenario('an interruption does not feed seconds of earlier echo to either hearing', async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    let lead;
    c.input.recorder.tailStart = ms => { lead = ms; return 0; };
    r.to(2800); assert.ok(!c.live?.started, 'the reply is not the beginning of the person’s phrase');
    r.to(3520); assert.ok(c.live?.started, 'start with the sound that lowered the reply');
    assert.ok(lead >= 520 && lead <= 720, `keep the first vowel even on a late dip, got ${lead} ms`);
    r.to(4900); r.words(instruction);
    f.liveEnd = { text: instruction, engine: 'server', refined: true };
    r.to(7400); await settle(); await settle();
    assert.deepEqual(f.sends, [instruction]);
  });
});
await scenario('guarded final: two agreeing hearings need no third pass for a short interruption', async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(4900); r.words('talk about Saturn');
    f.liveEnd = { text: 'Talk about Saturn.', engine: 'server', refined: true };
    r.to(7400); await settle(); await settle();
    assert.deepEqual(f.sends, ['Talk about Saturn.']);
    assert.equal(f.calls.some(x => x[0] === 'transcribe'), false);
  });
});
await scenario('guarded final: a decoder failure after a sound pause resumes playback', async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(4900); assert.deepEqual(f.ducks, [true]); r.words('please tell me about Saturn');
    f.liveFailed(); f.api.transcribe = async () => { throw Error('Hearing failed'); };
    r.to(7400); await settle(); await settle();
    assert.deepEqual(f.ducks, [true, false]); assert.equal(f.audioCancels, undefined);
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0); assert.equal(f.current(), 'speaking');
  });
});
await scenario('guarded final: a device guess alone never counts as measured extra sound', async (c, f) => {
  await c.start(true); c.update(answer(moonReply)); await settle();
  assert.notEqual(c.beside(Date.now()), 'anywhere');
  f.words('the minimum and nothing', true); await settle();
  assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0); assert.equal(f.current(), 'speaking');
});
await scenario('guarded final: low device confidence vetoes even matching words', async (c, f) => {
  await c.start(true); c.update(answer(moonReply)); await settle();
  f.words('please tell me about Saturn', false); assert.equal(f.current(), 'paused');
  f.words('please tell me about Saturn', true, undefined, .18); await settle();
  assert.deepEqual(f.ducks, [true, false]); assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
});
await scenario('guarded final: missing reply text never erases the acoustic verdict', async () => {
  assert.equal(personWords('the minimum and nothing', '', 3, 'nowhere'), '');
});
await scenario('pause on a voice: the reply is lowered, then stops at its spot within a second; nothing was said, so it goes on once from the same spot at full volume', async (c, f) => {
  await sounded(c, f, talker(3000, 4300, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(3000); assert.equal(f.softs, undefined); assert.equal(f.ducks, undefined);
    r.to(3520); assert.deepEqual(f.softs, [true], 'lowered within about half a second'); assert.equal(f.ducks, undefined, 'not stopped yet: it could be a cough');
    r.to(3960); assert.deepEqual(f.ducks, [true], 'stopped within a second of the voice'); assert.equal(f.current(), 'paused');
    assert.deepEqual(f.softs, [true, false], 'back at full volume for when it goes on');
    assert.equal(f.audioCancels, undefined, 'held at its spot, not thrown away'); assert.equal(f.interrupted, 0, 'the turn goes on until words are sent');
    // The voice ends at 4.3 s; the phrase is heard out and comes to nothing.
    f.transcribeWait = defer(); r.to(5600); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1); assert.deepEqual(f.ducks, [true], 'still held while the words are being heard');
    f.transcribeWait.resolve({ text: '' }); await settle(); await settle();
    assert.deepEqual(f.ducks, [true, false], 'the reply goes on'); assert.deepEqual(f.plays, [moon[0]], 'from the same spot: nothing is said again');
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0); assert.equal(f.audioCancels, undefined);
  });
});
await scenario('pause on a voice: a second sound in the same reply lowers it but never pauses it again without words; words still hold it', async (c, f) => {
  const first = talker(3000, 4300, .25), second = talker(8000, 10_000, .25);
  await sounded(c, f, ms => first(ms) + second(ms), async r => {
    c.update(answer(moonReply)); await settle();
    f.transcribeWait = defer(); r.to(5600); await settle(); f.transcribeWait.resolve({ text: '' }); await settle(); await settle();
    assert.deepEqual(f.ducks, [true, false]);
    f.transcribeWait = defer(); r.to(10_000);
    assert.deepEqual(f.ducks, [true, false], 'one calm pause in a reply, never a second one on sound alone');
    assert.equal(f.softs.filter(Boolean).length, 2, 'it is lowered again');
    r.words('hello can you stop now please'); assert.deepEqual(f.ducks, [true, false, true], 'recognised words hold it as before');
  });
});
await scenario('pause on a voice: the person\'s words confirm it, the reply ends and only their words are sent', async (c, f) => {
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.to(4900); r.words('the moon keeps the same face toward us actually stop and tell me about');
    f.transcribeWait = defer(); r.to(7200); await settle();
    assert.deepEqual(f.ducks, [true], 'held until the words are in'); assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    f.transcribeWait.resolve({ refined: true, text: 'the moon keeps the same face toward us actually stop and tell me about saturn instead' }); await settle(); await settle();
    assert.deepEqual(f.sends, ['actually stop and tell me about saturn instead']); assert.equal(f.interrupted, 1);
    assert.deepEqual(f.plays, [moon[0]], 'the old reply never comes back');
  });
});
await scenario('a hold without words ends within a second even when the noise continues', async (c, f) => {
  const start = talker(3000, 3900, .25);
  await sounded(c, f, ms => ms >= 3900 ? .19 : start(ms), async r => {
    c.update(answer(moonReply)); await settle();
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now(), ms: 40, power: rec.power(), speech: true }];
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.to(5000); assert.deepEqual(f.ducks, [true, false]);
    r.to(12_000); assert.deepEqual(f.ducks, [true, false]); assert.deepEqual(f.sends, []);
    assert.equal(f.softs.at(-1), false);
  });
});
await scenario('only changing words can extend a hold over a steady sound', async (c, f) => {
  const start = talker(3000, 3900, .25);
  await sounded(c, f, ms => ms >= 3900 ? .19 : start(ms), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.words('please'); r.to(4620); r.words('please wait');
    r.to(5340); assert.deepEqual(f.ducks, [true], 'still forming words');
    r.words('please wait'); r.to(5740);
    assert.deepEqual(f.ducks, [true, false], 'a repeated guess is not progress');
    assert.deepEqual(f.sends, []);
  });
});
await scenario('pause on a voice: a sound that goes on with no word of any kind is one pause at most', async (c, f) => {
  await sounded(c, f, talker(3000, 60_000, .25), async r => {
    c.update(answer(moonReply)); await settle();
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now(), ms: 40, power: rec.power(), speech: false }];
    r.to(3960); assert.deepEqual(f.ducks, [true]);
    r.to(3960 + pauseLongest - 400); assert.deepEqual(f.ducks, [true]);
    r.to(3960 + pauseLongest + 200); assert.deepEqual(f.ducks, [true, false], 'the reply goes on');
    r.to(20_000); assert.deepEqual(f.ducks, [true, false], 'and is not paused again'); assert.deepEqual(f.sends, []); assert.equal(f.audioCancels, undefined);
  });
});
await scenario('pause on a voice: a cough and a click never pause the reply; a loud noise that stays is background', async (c, f) => {
  const cough = ms => ms >= 3000 && ms < 3180 ? .3 * Math.sin(Math.PI * (ms - 3000) / 180) ** .65 : 0, click = ms => ms >= 6000 && ms < 6080 ? .3 : 0, fan = ms => ms >= 9000 ? .2 : 0;
  await sounded(c, f, ms => cough(ms) + click(ms) + fan(ms), async r => {
    c.update(answer(moonReply)); await settle();
    f.transcribeWait = defer(); r.to(9000);
    assert.equal(f.ducks, undefined, 'the cough and the click'); assert.equal(f.audioCancels, undefined);
    r.to(10_000); assert.equal(f.ducks, undefined);
    r.to(30_000); assert.equal(f.ducks, undefined);
    assert.equal(f.softs.at(-1), false, 'a noise that stays becomes the room\'s level: the reply is back at full volume');
    assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.sends, []);
  });
});
await scenario('pause on a voice: in a room with music two replies are paused once each, later ones are only lowered, until the person talks over a reply', async (c, f) => {
  // Music from 2 s on, for the whole call: it rises and falls like a voice and never becomes words.
  // At 48.6 s the person talks over it for a while, louder than the music.
  const music = talker(2000, 600_000, .25), person = talker(48_600, 51_000, .7);
  await sounded(c, f, ms => Math.hypot(music(ms), person(ms)), async r => {
    const rec = c.input.recorder;
    rec.frames = () => [{ at: Date.now(), ms: 40, power: rec.power(), speech: Date.now() >= 148600 }];
    const pauses = () => f.ducks?.filter(Boolean).length ?? 0;
    const reply = async (seq, until) => {
      c.update(session(null, false, [{ seq: seq - 1, kind: 'user', content: [{ type: 'text', text: 'And then?' }] }, assistant('The moon keeps the same face toward us.', seq)], 'idle')); await settle();
      r.to(until); f.playWait.resolve(); await settle(); await settle();
    };
    await reply(2, 12_000); assert.equal(pauses(), 1, 'the first reply: one pause, which ends by itself');
    assert.deepEqual(f.ducks, [true, false]);
    await reply(4, 24_000); assert.equal(pauses(), 2, 'the second reply: one more');
    await reply(6, 36_000); assert.equal(pauses(), 2, 'the third reply is not paused: this room\'s sound is not a person');
    await reply(8, 48_000); assert.equal(pauses(), 2);
    assert.ok(f.softs.filter(Boolean).length >= 3, 'replies are still lowered while it sounds');
    assert.equal(f.audioCancels, undefined); assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
    // The person talks over a reply and their words are sent: sound may pause the next reply again.
    c.update(session(null, false, [{ seq: 9, kind: 'user', content: [{ type: 'text', text: 'And then?' }] }, assistant(moonReply, 10)], 'running')); await settle();
    assert.equal(c.idlePauses, 2);
    r.to(50_000); r.words('hello can you stop now please'); assert.equal(pauses(), 3, 'recognised words hold it');
    f.transcribeWait = defer(); c.transcribe(c.generation); f.transcribeWait.resolve({ refined: true, text: 'hello can you stop now please' }); await settle(); await settle();
    assert.deepEqual(f.sends, ['hello can you stop now please']);
    assert.equal(c.idlePauses, 0, 'and the count of pauses that came to nothing starts again');
  });
});
await scenario('pause on a voice: a system voice cannot stop at its spot, so sound alone never stops it (words do, as before)', async (c, f) => {
  f.duckRefuse = true;
  await sounded(c, f, talker(3000, 5500, .25), async r => {
    c.update(answer(moonReply)); await settle();
    r.to(4500);
    assert.equal(f.audioCancels, undefined, 'not cancelled to be said again'); assert.deepEqual(f.plays, [moon[0]]); assert.notEqual(f.current(), 'paused');
  });
});

await scenario('after the reply: a short remark right after it ended is sent when a voice was heard after the reply went quiet, and not when only the echo was', async (c, f) => {
  // A loudspeaker: the reply's echo keeps one phrase open into what follows it.
  const reply = 'The moon keeps the same face toward us.', heard = 'the moon keeps the same face toward us what about mars';
  // First nobody speaks: the recognizer's three wrong words at the end are the echo misheard.
  let voice = () => 0;
  await sounded(c, f, ms => voice(ms), async r => {
    c.update(session(null, false, [assistant(reply)], 'idle')); await settle();
    r.to(3000); f.playWait.resolve(); await settle(); await settle();
    f.transcribeWait = defer(); r.to(5200); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1, 'the phrase the microphone heard is transcribed');
    f.transcribeWait.resolve({ refined: true, text: heard }); await settle(); await settle();
    assert.deepEqual(f.sends, [], 'only the echo reached the microphone');
    // The same again, and this time someone speaks for a second right after the reply.
    c.update(session(null, false, [{ seq: 2, kind: 'user', content: [{ type: 'text', text: 'Again?' }] }, assistant(reply, 3)], 'idle')); await settle();
    voice = talker(9300, 10_300, .25);
    r.to(9000); f.playWait.resolve(); await settle(); await settle();
    r.to(10_300); r.words(heard);
    f.transcribeWait = defer(); r.to(12_400); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 2);
    f.transcribeWait.resolve({ refined: true, text: heard }); await settle(); await settle();
    assert.deepEqual(f.sends, ['what about mars'], 'the person\'s words, without the reply\'s');
  });
});

await scenario('before the reply: a short remark finished just as the reply begins to sound is still the person\'s', async (c, f) => {
  // A loudspeaker again. The first reply teaches how much of it the microphone hears.
  const voice = talker(4000, 4900, .25), reply = 'The moon keeps the same face toward us.';
  await sounded(c, f, ms => voice(ms), async r => {
    c.update(session(null, false, [assistant(reply)], 'idle')); await settle();
    f.transcribeWait = defer(); r.to(3000); f.playWait.resolve(); await settle(); await settle();
    // The person adds something while nothing sounds; the next reply starts as they finish, and its echo keeps the phrase open.
    r.to(4200); await settle(); r.to(4950); r.words('and also check tomorrow');
    c.update(session(null, false, [{ seq: 2, kind: 'user', content: [{ type: 'text', text: 'And?' }] }, assistant(reply, 3)], 'running')); await settle();
    r.to(8000); f.playWait.resolve(); await settle(); await settle();
    r.to(10_500); await settle();
    const heard = f.calls.filter(x => x[0] === 'transcribe').length;
    assert.ok(heard >= 1, 'the phrase is transcribed');
    f.transcribeWait.resolve({ refined: true, text: 'and also check tomorrow the moon keeps the same face toward us' }); await settle(); await settle();
    assert.deepEqual(f.sends, ['and also check tomorrow'], 'four words said while nothing sounded, sent without the reply\'s');
  });
});

// ---- Recorded loudspeaker calls (the real-call rig), replayed through the conversation ----
// Every look the app took while the reply played (about 25 a second: the
// microphone and the reply as it measured them), when each line sounded, and
// the server's live words at the moments they arrived.
const rigCalls = JSON.parse(fs.readFileSync(new URL('./fixtures/voice-rig-calls.json', import.meta.url), 'utf8'));
const rigCall = name => rigCalls.find(call => call.name === name);
check('duck: in every recorded call each line\'s first second plays at full volume unless a second sound was there', () => {
  for (const call of rigCalls) {
    // The recorded looks are the ones the app took while the reply played, in order.
    const duck = new Duck(), marks = [];
    for (const [at, mic, out] of call.looks) {
      const soft = duck.tick(mic, out, 100_000 + at);
      if (soft || duck.talking) marks.push(at);
    }
    for (const [from] of call.lines) {
      // A second sound (a cough, a voice, a noise) that began before this line's first second was over.
      const other = call.second && call.second[0] < from + 1000 && call.second[1] > from;
      if (other) continue;
      const early = marks.filter(at => at >= from && at < from + 1000);
      assert.deepEqual(early, [], `${call.name}: lowered or paused ${early.map(at => at - from)} ms into the line that began at ${from} ms`);
    }
  }
});
async function replayed(c, f, call, body) {
  f.local.listen = false; f.server = { stream: true }; f.resumes = true; await c.start(true);
  const t = clock(100_000);
  try {
    let mic = 0;
    c.input.recorder.power = () => mic; c.input.recorder.level = () => Math.min(1, mic * 8);
    // A phrase that ends is heard as the recording's own final hearing at that time said.
    f.api.transcribe = async (...args) => {
      f.calls.push(['transcribe', ...args]);
      if (f.transcribeWait) return f.transcribeWait.promise;
      const at = t.get() - 100_000, final = [...call.finals].sort((a, b) => Math.abs(a[0] - at) - Math.abs(b[0] - at))[0];
      return { text: final?.[1] ?? '' };
    };
    c.update(answer(moonReply)); await settle();
    const events = [...call.looks.map(look => ({ at: look[0], look })), ...call.words.map(w => ({ at: w[0], words: w[1] })),
      ...call.lines.filter(line => line[1] != null).map(line => ({ at: line[1], ended: true }))].sort((a, b) => a.at - b.at);
    const seen = { lowered: undefined, held: undefined };
    const held = () => f.ducks?.at(-1) === true;
    for (const e of events) {
      t.set(100_000 + e.at);
      if (e.look) {
        // Held, the reply is silent and only the room reaches the microphone.
        mic = e.look[1]; f.outPower = held() ? 0 : e.look[2];
        c.tick(c.generation);
      } else if (e.words) f.liveWords({ text: e.words, stable: 0 });
      else if (!held()) { f.playWait.resolve(); await settle(); }
      if (seen.lowered === undefined && f.softs?.at(-1)) seen.lowered = e.at;
      if (seen.held === undefined && held()) seen.held = e.at;
    }
    // After the recording: the room as the test sets it, one look every 40 ms.
    const to = (ms, level = 0) => { mic = level; f.outPower = 0; for (; t.get() < 100_000 + ms; t.step(40)) c.tick(c.generation); };
    await body({ seen, to, last: events.at(-1).at });
  } finally { t.restore(); f.outPower = 0; }
}
await scenario('recorded call, noise: four wrong words in a row under a room\'s noise no longer hold the reply (nothing but its echo reached the microphone)', async (c, f) => {
  const call = rigCall('noise-held');
  // A rule of four new words beside the echo held the reply on these for 1.7 s.
  const wrong = call.words.find(w => w[1].endsWith('and fleet and or'))[1];
  assert.equal(personWords(wrong, moonReply, wordsNeeded(false)), 'and fleet and or');
  await replayed(c, f, call, async r => {
    assert.equal(f.ducks, undefined, 'never held or paused'); assert.equal(f.softs, undefined, 'never lowered: the noise is no louder than the echo');
    assert.equal(c.duck.judging, true, 'the sound could tell: it was heard all along');
    assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.plays, moon);
    // The reply is over; what the microphone heard of it is not sent.
    f.transcribeWait = defer(); r.to(r.last + 3000); await settle();
    f.transcribeWait.resolve({ refined: true, text: call.finals.at(-1)[1] }); await settle(); await settle();
    assert.deepEqual(f.sends, []);
  });
});
await scenario('recorded call, noise: five wrong words in a row are not sent as a message when the reply is over (they were, in this call)', async (c, f) => {
  const call = rigCall('noise-sent');
  assert.deepEqual(call.sent, ['and leads and or that'], 'what the recorded call sent');
  await replayed(c, f, call, async r => {
    assert.equal(f.ducks, undefined); assert.equal(f.softs, undefined); assert.equal(f.audioCancels, undefined); assert.deepEqual(f.plays, moon);
    // The reply is over; the phrase's final hearing comes back with the wrong words in it.
    f.transcribeWait = defer(); r.to(r.last + 3000); await settle();
    f.transcribeWait.resolve({ refined: true, text: call.finals.at(-1)[1] }); await settle(); await settle();
    assert.deepEqual(f.sends, [], 'nothing but the reply\'s echo reached the microphone'); assert.equal(f.interrupted, 0);
  });
});
await scenario('recorded call, noise: other wrong words under the noise ("as i get paid one", "and complete and are") change nothing either', async (c, f) => {
  await replayed(c, f, rigCall('noise'), async r => {
    assert.equal(f.ducks, undefined); assert.equal(f.softs, undefined); assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.plays, moon);
  });
});
await scenario('recorded call, interruption: the reply is lowered, stops within a second of the first word and only the person\'s words are sent', async (c, f) => {
  const call = rigCall('interrupt'), [from, until] = call.second;
  await replayed(c, f, call, async r => {
    assert.ok(r.seen.lowered !== undefined && r.seen.lowered - from <= 600, `lowered ${r.seen.lowered - from} ms after the interruption began`);
    assert.ok(r.seen.held !== undefined && r.seen.held - from >= 500 && r.seen.held - from <= 1000, `stopped ${r.seen.held - from} ms after the interruption began`);
    assert.deepEqual(f.ducks, [true]); assert.equal(f.current(), 'paused'); assert.equal(f.audioCancels, undefined);
    // The person finishes, the phrase is heard out, and the recognizer's final has the reply's start in it.
    f.transcribeWait = defer(); r.to(until + 2600); await settle();
    assert.equal(f.calls.filter(x => x[0] === 'transcribe').length, 1);
    f.transcribeWait.resolve({ refined: true, text: call.finals.at(-1)[1] }); await settle(); await settle();
    assert.deepEqual(f.sends, call.sent); assert.deepEqual(f.sends, ['actually stop and tell me about sadder and instead']);
    assert.equal(f.interrupted, 1); assert.deepEqual(f.plays.slice(0, 2), moon.slice(0, 2)); assert.equal(f.plays.length, 2, 'the old reply never comes back');
  });
});
await scenario('recorded call, interruption hidden under a loud stretch of the reply: still stopped within a second', async (c, f) => {
  const call = rigCall('interrupt-hidden'), [from] = call.second;
  await replayed(c, f, call, async r => {
    assert.ok(r.seen.held !== undefined && r.seen.held - from <= 1000, `stopped ${r.seen.held - from} ms after the interruption began (3452 ms when it was recorded)`);
    assert.ok(r.seen.lowered <= r.seen.held);
    assert.equal(f.ducks.filter(Boolean).length, 1, 'one stop'); assert.equal(f.audioCancels, undefined);
  });
});
await scenario('recorded call, interruption with a gap inside its first word: one stretch of sound, stopped within a second', async (c, f) => {
  const call = rigCall('interrupt-split'), [from] = call.second;
  await replayed(c, f, call, async r => {
    assert.ok(r.seen.lowered - from <= 600, `lowered ${r.seen.lowered - from} ms after the interruption began`);
    assert.ok(r.seen.held !== undefined && r.seen.held - from >= 500 && r.seen.held - from <= 1000, `stopped ${r.seen.held - from} ms after the interruption began (1173 ms when it was recorded)`);
    assert.equal(f.ducks.filter(Boolean).length, 1, 'one stop'); assert.equal(f.audioCancels, undefined);
  });
});
await scenario('recorded call, the reply\'s first words misheard as two new ones ("the been keeping"): nothing but its echo was heard, so they do not hold it', async (c, f) => {
  const call = rigCall('misheard-start'), [from] = call.second;
  const wrong = call.words.find(w => w[1] === 'the been keeping');
  assert.ok(wrong && wrong[0] < from, 'the words came before the person spoke');
  // With a voice in the room these would be a person's (two new words); with only the echo they are not.
  assert.equal(personWords(wrong[1], moon[0], wordsNeeded(false)), 'the been keeping');
  assert.equal(personWords(wrong[1], moon[0], wordsNeeded(false), 'nowhere'), '');
  await replayed(c, f, call, async r => {
    // The recording ends with the person's own words (no looks were noted by then): those hold the reply, long after.
    assert.ok(r.seen.held === undefined || r.seen.held > from + 1500, `not held before the person spoke (it was, 0.8 s before, when this was recorded): ${r.seen.held} against ${from}`);
    assert.equal(f.softs, undefined); assert.equal(f.audioCancels, undefined);
  });
});
await scenario('recorded call, cough: one cough over the reply never stops it', async (c, f) => {
  await replayed(c, f, rigCall('cough'), async r => {
    assert.equal(f.ducks, undefined); assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.plays, moon);
    assert.ok((f.softs?.filter(Boolean).length ?? 0) <= 1, 'at most one soft dip');
  });
});
await scenario('recorded call, echo: the reply heard back through a loudspeaker is never lowered or stopped', async (c, f) => {
  await replayed(c, f, rigCall('echo'), async r => {
    assert.equal(f.ducks, undefined); assert.equal(f.softs, undefined); assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.plays, moon);
  });
});
// The two recordings that sounded broken (the first words clipped;
// a hole inside 'rotates'). The app's own looks are replayed: it neither
// lowered, paused nor held the reply, so the reply played at full volume
// from its first sound. The faults were the recorder's (see voice-real-observe.mjs).
for (const name of ['echo-clipped', 'noise-rotates']) {
  await scenario(`recorded call ${name}: the reply plays through at full volume, never lowered, paused or held`, async (c, f) => {
    await replayed(c, f, rigCall(name), async r => {
      assert.equal(f.softs, undefined, 'never lowered'); assert.equal(f.ducks, undefined, 'never held or paused');
      assert.equal(f.audioCancels, undefined); assert.equal(f.interrupted, 0); assert.deepEqual(f.plays, moon);
    });
  });
}

// ---- Streamed speech: the pieces of a sentence and when each is played ----
const { Pieces, Player, startBuffer, low } = await import(streamedUrl);
const { Speech } = await import(speechUrl);
const pcm = (seconds, value = 3000, rate = 24000) => { const b = Buffer.alloc(Math.round(seconds * rate) * 2); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i); return b.toString('base64'); };
// A sound card that only keeps time: what was asked to play, and when.
function card() {
  const c = { time: 10, plays: [], stops: 0, fades: [], now: () => c.time };
  c.play = (piece, when, offset) => { const entry = { piece, when, offset, stopped: false }; c.plays.push(entry); return () => { entry.stopped = true; c.stops++; }; };
  c.fade = (up, gently) => { c.fades.push(up); if (up) c.gentle = !!gently; };
  // The stretches of sound really heard: [start, end] on the card's clock.
  c.heard = () => c.plays.filter(p => !p.stopped).map(p => [p.when, p.when + p.piece.seconds - p.offset]);
  return c;
}
function playing(pieces) {
  const c = card(), events = [];
  const player = new Player(pieces, c, { started: () => events.push('started'), done: error => events.push(error ? `failed ${error.message}` : 'done') });
  const step = (seconds, by = .02) => { for (let t = 0; t < seconds - 1e-9; t += by) { c.time += by; player.tick(); } };
  return { c, events, player, step };
}
const contiguous = heard => heard.every((run, i) => i === 0 || Math.abs(run[0] - heard[i - 1][1]) < 1e-6);
check('streamed speech: a flood of one-sample pieces fails the sentence before another node is scheduled', () => {
  const p = new Pieces(), one = pcm(1 / 24000);
  for (let i = 0; i < 400; i++) assert.equal(p.add(i, 24000, 'pcm16', one), true);
  assert.equal(p.add(400, 24000, 'pcm16', one), false);
  assert.ok(p.failed); assert.equal(p.list.length, 400);
  for (let i = 401; i < 1000; i++) assert.equal(p.add(i, 24000, 'pcm16', one), false);
  assert.equal(p.list.length, 400);
});
check('streamed speech: pieces are taken in order and within bounds, anything else fails the sentence', () => {
  const p = new Pieces();
  assert.equal(p.add(0, 24000, 'pcm16', pcm(.5)), true);
  assert.equal(p.add(1, 24000, 'pcm16', pcm(.1), true), true);
  assert.deepEqual([p.list.length, +p.seconds.toFixed(3), p.list[1].pause, +p.list[1].at.toFixed(3)], [2, .6, true, .5]);
  assert.ok(Math.abs(p.list[0].samples[0] - 3000 / 32768) < 1e-6);
  p.end(2); assert.equal(p.ended, true);
  for (const bad of [[1, 24000, 'pcm16', pcm(.1)], [0, 24000, 'mp3', pcm(.1)], [0, 4000, 'pcm16', pcm(.1)], [0, 24000, 'pcm16', '!!'], [0, 24000, 'pcm16', 'AA=='], [0, 48000, 'pcm16', pcm(.6, 1, 48000)]]) {
    const q = new Pieces(); assert.equal(q.add(...bad), false, JSON.stringify(bad.slice(0, 3))); assert.ok(q.failed);
  }
  const short = new Pieces(); short.add(0, 24000, 'pcm16', pcm(.1)); short.end(2);
  assert.match(short.failed.message, /did not arrive/);
});
check('streamed speech: the first sound does not wait for the sentence, and pieces play back to back', () => {
  const p = new Pieces(), { c, events, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.08));
  step(.1); assert.equal(c.plays.length, 0, 'less than the start buffer in hand');
  p.add(1, 24000, 'pcm16', pcm(.4));
  assert.equal(c.plays.length, 2); assert.deepEqual(events, ['started']); assert.equal(p.ended, false);
  const began = c.plays[0].when;
  for (let i = 2; i < 6; i++) { step(.2); p.add(i, 24000, 'pcm16', pcm(.4)); }
  p.end(6); step(2.2);
  assert.deepEqual(events, ['started', 'done']);
  assert.ok(contiguous(c.heard()), JSON.stringify(c.heard()));
  assert.ok(Math.abs(c.heard().at(-1)[1] - began - 2.08) < 1e-6);
  assert.deepEqual(player.trace.waits, []);
  assert.equal(c.stops, 0);
});
check('streamed speech: a soft consonant across two pieces never rewinds a word', () => {
  const p = new Pieces(), { c, player, step } = playing(p);
  for (let i = 0; i < 4; i++) p.add(i, 24000, 'pcm16', pcm(.4), i === 0 || i === 3);
  // Two earlier words, then a gap across the packet edge. A short dip
  // inside the last word and a gap still to come are not restart points.
  p.list[1].samples.fill(0, 2400, 3600);
  p.list[1].samples.fill(.002, 9600 - 360);
  p.list[2].samples.fill(.002, 0, 360).fill(0, 2400, 2520).fill(0, 4800, 6000);
  p.end(4); step(1);
  player.hold(true); step(.5); player.hold(false);
  const from = player.trace.runs[1][1];
  assert.equal(from, player.trace.waits[0].at);
  assert.ok(Math.abs(from - .97) < 1e-6);
  const resumed = c.plays.filter(x => x.when >= c.now() && !x.stopped);
  assert.ok(Math.abs(resumed[0].piece.at + resumed[0].offset - from) < 1e-6);
  assert.equal(resumed.at(-1).piece, p.list[3]);
  assert.ok(contiguous(resumed.map(x => [x.when, x.when + x.piece.seconds - x.offset])));
});
check('streamed speech: a gap older than 700 ms is ignored even at a phrase mark', () => {
  const p = new Pieces(), { c, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.2)); p.add(1, 24000, 'pcm16', pcm(.06, 0), true);
  p.add(2, 24000, 'pcm16', pcm(.5)); p.add(3, 24000, 'pcm16', pcm(.5)); p.end(4);
  step(1);
  const spot = player.played();
  assert.ok(spot - .26 > .7);
  player.hold(true); step(.5); player.hold(false);
  assert.equal(player.trace.runs[1][1], spot);
  assert.equal(c.plays.at(-1).offset, spot - p.list[3].at);
});
check('streamed speech: without a gap the sound comes back where the fade began', () => {
  const p = new Pieces(), { c, events, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.5)); p.add(1, 24000, 'pcm16', pcm(.5)); p.end(2);
  step(.34);
  const spot = player.played();
  assert.ok(spot > .25 && spot < .35, String(spot));
  player.hold(true);
  assert.ok(c.plays.every(play => play.stopped)); assert.equal(c.fades.at(-1), false);
  step(1.5); assert.equal(player.played(), spot); assert.deepEqual(events, ['started']);
  assert.equal(c.gentle, false, 'a sentence starts at once');
  player.hold(false);
  assert.equal(c.gentle, true, 'after a hold the sound comes up gently');
  const resumed = c.plays.filter(play => !play.stopped);
  assert.deepEqual(resumed.map(x => x.offset), [spot, 0]);
  assert.ok(Math.abs(resumed[1].when - (resumed[0].when + .5 - spot)) < 1e-9);
  assert.deepEqual(player.trace.waits.map(w => [w.held, +w.at.toFixed(3)]), [[true, +spot.toFixed(3)]]);
  step(1.1); assert.deepEqual(events, ['started', 'started', 'done']);
});
check('streamed speech: running dry, the phrase is finished and the wait is at the pause, once, for the whole rest', () => {
  const p = new Pieces(), { c, events, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.5)); p.add(1, 24000, 'pcm16', pcm(.3), true); p.add(2, 24000, 'pcm16', pcm(.2));
  // 1 s in hand, nothing more comes: the last 0.2 s (the start of the next phrase) is taken back.
  step(.8);
  assert.equal(c.plays[2].stopped, true); assert.equal(c.plays[0].stopped || c.plays[1].stopped, false);
  step(.4); assert.ok(Math.abs(player.played() - .8) < 1e-9);
  // More dribbles in: still waiting, so the wait happens once.
  p.add(3, 24000, 'pcm16', pcm(.3)); step(.3); p.add(4, 24000, 'pcm16', pcm(.3)); step(.3);
  assert.equal(c.plays.filter(play => !play.stopped).length, 2);
  p.add(5, 24000, 'pcm16', pcm(.4)); p.end(6);
  const rest = c.plays.filter(play => !play.stopped).slice(2);
  assert.deepEqual(rest.map(play => +play.piece.at.toFixed(2)), [.8, 1, 1.3, 1.6]);
  assert.ok(contiguous(c.heard().slice(2)));
  assert.equal(player.trace.waits.length, 1);
  assert.deepEqual([player.trace.waits[0].pause, +player.trace.waits[0].at.toFixed(2), player.trace.waits[0].ms > 900], [true, .8, true]);
  step(1.4); assert.deepEqual(events, ['started', 'started', 'done']);
});
check('streamed speech: dry inside a phrase is one wait, never a stutter, and a rest that arrives in time is no wait', () => {
  const p = new Pieces(), { c, events, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.5));
  step(.7);
  // Small arrivals do not restart the sound: only the whole rest does.
  for (let i = 1; i < 4; i++) { p.add(i, 24000, 'pcm16', pcm(.1)); step(.2); }
  assert.equal(c.plays.length, 1);
  p.add(4, 24000, 'pcm16', pcm(.5)); p.end(5);
  assert.ok(contiguous(c.heard().slice(1))); assert.equal(c.plays.length, 5);
  assert.deepEqual(player.trace.waits.map(w => [w.pause, +w.at.toFixed(2)]), [[false, .5]]);
  step(1.2); assert.deepEqual(events, ['started', 'started', 'done']);
  // The rest arrives before the wait began: nothing is heard of it.
  const q = new Pieces(), other = playing(q);
  q.add(0, 24000, 'pcm16', pcm(.5)); q.add(1, 24000, 'pcm16', pcm(.3), true); q.add(2, 24000, 'pcm16', pcm(.2));
  other.step(.8); assert.equal(other.c.plays[2].stopped, true);
  q.add(3, 24000, 'pcm16', pcm(.5)); q.end(4); other.step(1.2);
  assert.ok(contiguous(other.c.heard()), JSON.stringify(other.c.heard()));
  assert.deepEqual(other.player.trace.waits, []); assert.deepEqual(other.events, ['started', 'done']);
});
check('streamed speech: a stream that fails ends the player with its error, and a stopped player stays silent', () => {
  const p = new Pieces(), { c, events, player, step } = playing(p);
  p.add(0, 24000, 'pcm16', pcm(.5)); step(.2);
  p.fail(new Error('The natural voice stopped.'));
  assert.deepEqual(events, ['started', 'failed The natural voice stopped.']); assert.ok(c.plays.every(play => play.stopped));
  const q = new Pieces(), other = playing(q);
  q.add(0, 24000, 'pcm16', pcm(.5)); other.player.stop(); q.add(1, 24000, 'pcm16', pcm(.5)); q.end(2); other.step(.5);
  assert.deepEqual(other.events, ['started']); assert.equal(other.c.plays.length, 1);
  assert.ok(startBuffer >= .1 && startBuffer <= .2 && low > startBuffer);
});
// A sound graph that only keeps time: every gain's automation as the Web
// Audio rules play it, and when each piece's source starts and stops.
function graph() {
  const g = { currentTime: 5, destination: {}, params: [], sources: [] };
  const param = () => {
    const p = { initial: 1, events: [] };
    Object.defineProperty(p, 'value', { get: () => p.initial, set: v => { p.initial = v; } });
    p.cancelScheduledValues = t => { p.events = p.events.filter(e => e.t < t); };
    p.setTargetAtTime = (v, t, tau) => { p.events.push({ kind: 'target', v, t, tau, at: g.currentTime }); };
    p.setValueAtTime = (v, t) => { p.events.push({ kind: 'set', v, t, at: g.currentTime }); };
    // The value at time `when`: each event takes over from the value the one before reached.
    p.read = when => {
      let v = p.initial, target;
      const follow = t => target ? target.v + (target.from - target.v) * Math.exp(-(t - target.t) / target.tau) : v;
      for (const e of [...p.events].sort((a, b) => a.t - b.t)) {
        if (e.t > when) break;
        v = follow(e.t);
        if (e.kind === 'set') { v = e.v; target = undefined; } else target = { ...e, from: v };
      }
      return follow(when);
    };
    g.params.push(p);
    return p;
  };
  const node = extra => ({ connect() {}, disconnect() {}, ...extra });
  g.createGain = () => node({ gain: param() });
  g.createAnalyser = () => node({ fftSize: 0 });
  g.createBuffer = (channels, length, rate) => ({ duration: length / rate, getChannelData: () => new Float32Array(length) });
  g.createBufferSource = () => {
    const source = node({ buffer: null, start(when, offset = 0) { source.when = when; source.offset = offset; }, stop(t) { source.stopped ??= t; } });
    g.sources.push(source);
    return source;
  };
  // The stretches the sources sound: [from, to] on the graph's clock.
  g.sounding = () => g.sources.map(s => [s.when, Math.min(s.stopped ?? Infinity, s.when + s.buffer.duration - s.offset)]);
  return g;
}
const { webOutput } = await import(speechUrl);
const { duckLevel } = await import(flowUrl);
function graphPlaying(pieces, lowered = false) {
  const g = graph(), output = webOutput(g, () => {}), events = [];
  // As engines.ts does for a sentence that begins while the reply is lowered.
  if (lowered) output.soften(true);
  const player = new Player(pieces, output, { started: () => events.push('started'), done: () => events.push('done') });
  const [gain, level] = g.params;
  const step = (seconds, by = .02) => { for (let t = 0; t < seconds - 1e-9; t += by) { g.currentTime += by; player.tick(); } };
  return { g, output, player, gain, level, step, events };
}
check('streamed speech: a sentence sounds at full, steady volume from its first sample (the gain only rises before the sound)', () => {
  const p = new Pieces(), { g, gain, level, step, events } = graphPlaying(p);
  p.add(0, 24000, 'pcm16', pcm(.5)); p.add(1, 24000, 'pcm16', pcm(.5)); p.add(2, 24000, 'pcm16', pcm(.5), true); p.end(3);
  step(2);
  assert.deepEqual(events, ['started', 'done']);
  const runs = g.sounding(), first = runs[0][0];
  assert.ok(contiguous(runs), JSON.stringify(runs));
  for (let t = first; t < runs.at(-1)[1] - 1e-9; t += .005) {
    assert.ok(gain.read(t) > .999 && Math.abs(level.read(t) - 1) < 1e-9, `gain ${gain.read(t).toFixed(3)}, level ${level.read(t).toFixed(3)} at ${Math.round((t - first) * 1000)} ms`);
  }
  // Nothing moved the gain while a piece sounded: the one rise came before the first sample.
  const inside = e => runs.some(([from, to]) => e.t > from + 1e-9 && e.t < to - 1e-9);
  assert.deepEqual(gain.events.filter(e => e.v > 0 && inside(e)), []);
  assert.deepEqual(level.events, []);
});
check('streamed speech: a sentence that begins while the reply is lowered starts at the lowered level, with no slide into its first word', () => {
  const p = new Pieces(), { g, gain, level, step } = graphPlaying(p, true);
  p.add(0, 24000, 'pcm16', pcm(.5)); p.add(1, 24000, 'pcm16', pcm(.5)); p.end(2);
  step(.2);
  const first = g.sounding()[0][0];
  for (let t = first; t < first + .5; t += .005) {
    assert.ok(Math.abs(level.read(t) - duckLevel) < .01, `level ${level.read(t).toFixed(3)} at ${Math.round((t - first) * 1000)} ms into the sentence`);
    assert.ok(gain.read(t) > .999);
  }
});
check('a lowered reply leaves at least 12 dB of room for the person', () => {
  assert.ok(20 * Math.log10(duckLevel) <= -12, `gain ${duckLevel}`);
});
check('streamed speech: a fade-in only after a hold, and smooth, prompt lowering', () => {
  const p = new Pieces(), { g, output, player, gain, level, step } = graphPlaying(p);
  p.add(0, 24000, 'pcm16', pcm(.5)); p.add(1, 24000, 'pcm16', pcm(.5)); p.end(2);
  step(.2);
  // Lowered while it plays: no step, down 12 dB in one look, then back gently.
  const lowered = g.currentTime;
  output.soften(true);
  assert.ok(level.read(lowered + .01) > .5 && level.read(lowered + .04) < .25 && Math.abs(level.read(lowered + .1) - duckLevel) < .01, 'lowered smoothly');
  step(.1); output.soften(false);
  const back = g.currentTime;
  assert.ok(level.read(back + .05) < .85 && level.read(back + .25) > .98);
  const held = g.currentTime;
  player.hold(true); step(.5);
  const stop = g.sounding()[0][1];
  assert.ok(stop - held >= .04 && stop - held <= .08, 'the audio thread has time to fade before the cut');
  assert.ok(gain.read(held + .02) > .1 && gain.read(held + .02) < .8 && gain.read(stop) < .01, 'no abrupt drop or click');
  const resumed = g.currentTime; player.hold(false);
  const again = g.sounding().filter(([from]) => from >= resumed)[0][0];
  assert.ok(gain.read(again) < .7 && gain.read(again + .1) > .9, 'comes up over about a tenth of a second');
  // No other rise: one at the start, one after the hold.
  assert.equal(gain.events.filter(e => e.v > 0).length, 2);
});
function speechBackend(reply) {
  const calls = [], listeners = new Set();
  globalThis.__testBackend = {
    onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    call: (request, signal) => { calls.push(request); return request.method === 'speak' ? reply(request, signal) : Promise.resolve(null); },
  };
  return { calls, listeners, emit: event => { for (const fn of [...listeners]) fn(event); } };
}
await asyncCheck('streamed speech: the app asks for pieces, plays from the first one, and the reply ends them', async () => {
  const reply = defer(), b = speechBackend(() => reply.promise);
  const speech = new Speech('Hello there.', 'server', new AbortController().signal);
  const request = b.calls[0];
  assert.deepEqual([request.method, request.params.text, request.params.engine, request.params.stream, typeof request.params.operation], ['speak', 'Hello there.', 'server', true, 'string']);
  let ready = false; void speech.ready.then(() => { ready = true; });
  // Another sentence's piece is not this one's.
  b.emit({ type: 'speech_piece', operation: 'someone else', seq: 0, sample_rate: 24000, format: 'pcm16', audio: pcm(.2) });
  await settle(); assert.equal(ready, false);
  b.emit({ type: 'speech_piece', operation: request.params.operation, seq: 0, sample_rate: 24000, format: 'pcm16', audio: pcm(.2) });
  await settle(); assert.equal(ready, true); assert.equal(speech.pieces.ended, false); assert.equal(speech.whole, undefined);
  b.emit({ type: 'speech_piece', operation: request.params.operation, seq: 1, sample_rate: 24000, format: 'pcm16', audio: pcm(.3), pause: true });
  reply.resolve({ audio: '', mime: 'audio/pcm', ms: 500, pieces: 2 }); await settle();
  assert.equal(speech.pieces.ended, true); assert.equal(b.listeners.size, 0);
  const wav = Buffer.from((await speech.wav()).audio, 'base64');
  assert.deepEqual([wav.subarray(0, 4).toString(), wav.readUInt32LE(24), wav.length, wav.readInt16LE(44)], ['RIFF', 24000, 44 + 24000, 3000]);
});
await asyncCheck('streamed speech: a server that does not stream answers whole and is played as before', async () => {
  const b = speechBackend(async () => ({ audio: 'ZmFrZQ==', mime: 'audio/wav', ms: 900 }));
  const speech = await new Speech('Hello.', undefined, undefined).ready;
  assert.deepEqual(speech.whole, { audio: 'ZmFrZQ==', mime: 'audio/wav' });
  assert.equal(speech.pieces.list.length, 0); assert.equal('engine' in b.calls[0].params, false);
});
await asyncCheck('streamed speech: stopping tells the server, and a lost piece or a failed reply fails the sentence', async () => {
  const pending = defer(), b = speechBackend(() => pending.promise), abort = new AbortController();
  const speech = new Speech('Stop me.', 'server', abort.signal);
  b.emit({ type: 'speech_piece', operation: b.calls[0].params.operation, seq: 0, sample_rate: 24000, format: 'pcm16', audio: pcm(.2) });
  await speech.ready; abort.abort();
  assert.deepEqual(b.calls.map(c => c.method), ['speak', 'cancel_voice']); assert.equal(b.calls[1].params.operation, b.calls[0].params.operation);
  assert.equal(speech.pieces.failed.name, 'AbortError');
  await assert.rejects(speech.again(), { name: 'AbortError' });
  const gap = speechBackend(() => defer().promise), lost = new Speech('Lost.', 'server', undefined);
  gap.emit({ type: 'speech_piece', operation: gap.calls[0].params.operation, seq: 1, sample_rate: 24000, format: 'pcm16', audio: pcm(.2) });
  await assert.rejects(lost.ready, /isn't speech/);
  speechBackend(async () => { throw new Error('The natural voice stopped.'); });
  await assert.rejects(new Speech('Broken.', 'server', undefined).ready, /natural voice stopped/);
  // After a stream broke part-way the same sentence is asked for again, whole.
  const whole = speechBackend(async request => request.params.stream ? Promise.reject(new Error('The natural voice stopped.')) : { audio: 'ZmFrZQ==', mime: 'audio/wav', ms: 1 });
  const broken = new Speech('Say it again.', 'server', undefined); await broken.ready.catch(() => {});
  assert.deepEqual(await broken.again(), { audio: 'ZmFrZQ==', mime: 'audio/wav' });
  assert.deepEqual(whole.calls.map(c => [c.params.text, !!c.params.stream]), [['Say it again.', true], ['Say it again.', false]]);
});

// ---- Where the words are heard: the phone's recognizer or the person's server ----
const { listensOnDevice, lacksLanguage, streamsWords } = await import(flowUrl);
check('listening: Automatic in the Android app sends dictation to an able server and keeps conversations on the phone', () => {
  const phone = { android: true, conversation: false, server: true, connected: true };
  assert.equal(listensOnDevice('auto', true, phone), false, 'dictation: the server');
  assert.equal(listensOnDevice('auto', true, { ...phone, conversation: true }), true, 'conversation: the phone');
  assert.equal(listensOnDevice('auto', true, { ...phone, server: false }), true, 'a server that cannot show live words: the phone');
  assert.equal(listensOnDevice('auto', true, { ...phone, connected: false }), true, 'no connection: the phone');
  assert.equal(listensOnDevice('auto', false, phone), false, 'no recognizer on the phone: the server');
  // A choice made by the person is kept as made.
  assert.equal(listensOnDevice('device', true, phone), true); assert.equal(listensOnDevice('device', true, { ...phone, conversation: true }), true);
  assert.equal(listensOnDevice('server', true, phone), false); assert.equal(listensOnDevice('server', true, { ...phone, conversation: true }), false);
  assert.equal(listensOnDevice('device', false, phone), false, 'nothing to listen with');
  // A computer or a browser is as before.
  assert.equal(listensOnDevice('auto', true, { ...phone, android: false }), true);
  for (const engine of ['openai', 'openrouter', 'service', 'off']) assert.equal(listensOnDevice(engine, true, phone), false, engine);
});
check('listening: a server shows live words only for its checked languages and never while it keeps recordings', () => {
  const server = { stream: true, stream_languages: ['en', 'de'] };
  assert.equal(streamsWords({ engine: 'auto', server }, 'en-US'), true); assert.equal(streamsWords({ engine: 'server', server }, 'de'), true);
  assert.equal(streamsWords({ engine: 'auto', server }, 'fr-FR'), false); assert.equal(streamsWords({ engine: 'auto', keep_audio: true, server }, 'en'), false);
  assert.equal(streamsWords({ engine: 'device', server }, 'en'), false); assert.equal(streamsWords({ engine: 'auto', server: { stream: false } }, 'en'), false);
  assert.equal(streamsWords(undefined, 'en'), false);
});
check('listening: only Android\'s language codes mark a recognizer that lacks the language', () => {
  assert.equal(lacksLanguage(new Error('On-device recognition stopped (12). Try On my server.')), true);
  assert.equal(lacksLanguage(new Error('On-device recognition stopped (13). Try On my server.')), true);
  assert.equal(lacksLanguage(new Error('On-device recognition stopped (8). Try On my server.')), false);
  assert.equal(lacksLanguage(new Error('Could not start on-device recognition. Try On my server.')), false);
});
const listens = f => f.calls.filter(x => x[0] === 'listen').map(x => x[1]);
for (const [delay, level] of [[1600, false], [4200, true]]) await scenario(`phone first final ${delay} ms after playback cannot send the tail`, async (c, f) => {
  f.android = true;
  const t = clock(100_000);
  try {
    await c.start(true); c.update(answer('Keep the front door open.')); await settle();
    assert.deepEqual(listens(f), [true]); assert.equal(f.current(), 'speaking');
    if (level) { f.meter(.4); c.tick(c.generation); }
    t.step(40); f.playWait.resolve(); await settle();
    t.step(delay); f.words('front door open', true); await settle();
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
    t.step(3200); f.words('tell me more', true); await settle();
    assert.deepEqual(f.sends, ['tell me more']);
  } finally { t.restore(); }
});
for (const [sound, final, sent] of [
  [false, instruction, []],
  [true, 'front door open please', []],
  [true, 'front door open please wait', ['please wait']],
]) await scenario(`phone late final needs extra sound and two fresh words (${sound}, ${final})`, async (c, f) => {
  f.android = true; f.outPower = .12;
  const t = clock(100_000);
  try {
    await c.start(true); c.update(answer('Keep the front door open.')); await settle();
    for (let at = 0; at < 3000; at += 40, t.step(40)) {
      if (at % 80 === 0) f.meter(sound && at >= 2000 ? .9 : .12);
      c.tick(c.generation);
    }
    f.playWait.resolve(); await settle();
    t.step(1800); f.words(final, true); await settle();
    assert.deepEqual(f.sends, sent);
  } finally { t.restore(); }
});
for (const live of [true, false]) await scenario(`phone waits for quiet after a hold on ${live ? 'words' : 'sound'}`, async (c, f) => {
  f.android = true; f.outPower = .12; f.resumes = true;
  const t = clock(100_000);
  const levels = (ms, level) => {
    for (let i = 0; i < ms; i += 40, t.step(40)) {
      if (i % 80 === 0) f.meter(level(i));
      c.tick(c.generation);
    }
  };
  const voice = i => i % 320 < 160 ? .9 : .1;
  try {
    await c.start(true); c.update(answer(moonReply)); await settle();
    levels(2000, () => .12); levels(960, live ? () => .9 : voice);
    if (live) f.words('please wait', false);
    assert.deepEqual(f.ducks, [true]);
    levels(2560, voice);
    assert.deepEqual(f.ducks, [true], 'still speaking despite no new words');
    levels(1800, () => .08);
    assert.deepEqual(f.ducks, [true, false], 'quiet again');
    assert.deepEqual(f.sends, []); assert.equal(f.interrupted, 0);
  } finally { t.restore(); }
});
for (const [label, ms, live, final, sent, confidence] of [
  ['low confidence vetoes a final even with extra sound', 1000, instruction, instruction, undefined, .18],
  ['device final corrects the preview', 1000, 'please wait', 'Stop please.', 'Stop please.'],
  ['device final needs no preview', 1000, '', `${moon[0]} Stop please.`, 'Stop please.'],
  ['matching guesses without extra sound', 0, instruction, instruction],
  ['short sound', 180, instruction, instruction],
  ['one word after the echo', 1000, instruction, `${moon[0]} Stop.`],
  ['empty final', 1000, instruction, ''],
  ['echo only', 1000, instruction, moon[0]],
]) await scenario(`phone over a reply: ${label}`, async (c, f) => {
  f.android = true; f.server = { stream: true }; f.resumes = true; f.outPower = .12;
  const t = clock(100_000);
  try {
    await c.start(true); c.update(answer(moonReply)); await settle();
    assert.ok(f.calls.some(x => x[0] === 'speak'), 'Automatic uses app playback that can fade while Android listens');
    for (let at = 0; at < 3200; at += 40, t.step(40)) {
      if (at % 80 === 0) f.meter(at >= 2000 && at < 2000 + ms ? .9 : .12);
      c.tick(c.generation);
    }
    if (live) f.words(live, false);
    assert.deepEqual(f.sends, []);
    f.words(final, true, undefined, confidence); await settle();
    assert.deepEqual(f.sends, sent ? [sent] : []);
    assert.equal(f.interrupted, sent ? 1 : 0);
    assert.deepEqual(listens(f), [true]); assert.ok(!c.input.recorder);
    assert.equal(f.calls.some(x => x[0] === 'transcribe'), false);
    if (!sent) assert.equal(f.current(), 'speaking');
  } finally { t.restore(); }
});
await scenario('phone, Automatic: dictation opens the microphone for the server, a conversation uses the phone\'s recognizer', async (c, f) => {
  f.android = true; f.server = { stream: true };
  await c.start(false); assert.deepEqual(listens(f), [false], 'dictation is heard by the server');
  c.stop(); await c.start(true); assert.deepEqual(listens(f), [false, true], 'the conversation by the phone');
});
await scenario('phone, Automatic: a server that cannot show live words, keeps recordings or is not reachable leaves dictation on the phone', async (c, f) => {
  f.android = true; f.server = { stream: false };
  await c.start(false); assert.deepEqual(listens(f), [true]); c.stop();
  f.server = { stream: true, stream_languages: ['de'] }; await c.start(false); assert.deepEqual(listens(f), [true, true], 'no live words for this language'); c.stop();
  f.server = { stream: true, listen: false }; await c.start(false); assert.deepEqual(listens(f), [true, true, true], 'the server is not ready to listen'); c.stop();
  f.server = { stream: true }; c.cb.online = () => false; await c.start(false); assert.deepEqual(listens(f), [true, true, true, true], 'no connection');
});
await scenario('phone: "On this device" and "On my server" are used as chosen, for dictation and conversation', async (c, f) => {
  f.android = true; f.server = { stream: true };
  f.engine = 'device'; await c.start(false); c.stop(); await c.start(true); c.stop(); assert.deepEqual(listens(f), [true, true]);
  f.engine = 'server'; await c.start(false); c.stop(); await c.start(true); assert.deepEqual(listens(f), [true, true, false, false]);
});
await scenario('a computer under Automatic keeps dictating on the device as before', async (c, f) => {
  f.server = { stream: true }; await c.start(false); assert.deepEqual(listens(f), [true]);
});
await scenario('dictation recovery: a failed live stream offers the phone and keeps the draft at the cursor', async (c, f) => {
  f.android = true; f.server = { stream: true };
  await c.start(false, undefined, 'Dear Atlas,', 'Regards');
  c.input.recorder.level = () => .5; c.tick(c.generation);
  f.liveWords({ text: 'thank you', stable: 5 }); f.liveFailed();
  assert.deepEqual(listens(f), [false], 'no new capture without a tap');
  assert.equal(f.drafts.at(-1), 'Dear Atlas, thank you Regards');
  const choice = f.views.at(-1).useDevice;
  assert.equal(typeof choice, 'function'); await choice();
  assert.deepEqual(listens(f), [false, true]);
  f.words('for helping', true); c.input.finish = () => {}; c.finish(); await settle();
  assert.equal(f.drafts.at(-1), 'Dear Atlas, thank you for helping Regards');
  assert.deepEqual(f.sends, []);
});
await scenario('dictation recovery: with no live draft a failed final keeps the recording for a tap, not a send', async (c, f) => {
  f.android = true; f.server = { stream: true }; f.audio = 'recorded';
  await c.start(false, undefined, 'Dear Atlas,', 'Regards');
  const recover = f.api.transcribe;
  f.api.transcribe = async () => { throw Error('Server unavailable'); };
  c.finish(true); await settle(); await settle();
  const offer = f.views.at(-1);
  assert.equal(offer.phase, 'idle'); assert.equal(typeof offer.retry, 'function'); assert.equal(typeof offer.useDevice, 'function');
  f.api.transcribe = recover; await offer.retry();
  assert.equal(f.calls.at(-1)[1], 'recorded'); assert.equal(f.drafts.at(-1), 'Dear Atlas, Recognized speech Regards');
  await offer.useDevice(); assert.deepEqual(listens(f), [false], 'old choice expired'); assert.deepEqual(f.sends, []);
});
await scenario('dictation recovery: a changed recognizer does not inherit a missing language', async (c, f) => {
  f.android = true; f.server = { stream: false }; await c.start(false);
  f.inputFailed(new Error('On-device recognition stopped (13)')); await settle(); c.stop();
  f.android = false; await c.start(false); assert.deepEqual(listens(f), [true, false, true]);
});
await scenario('phone, Automatic: a recognizer that lacks the language hands over to the server once, quietly, and later taps go straight there', async (c, f) => {
  f.android = true; f.server = { stream: false };
  await c.start(true); assert.deepEqual(listens(f), [true]);
  f.inputFailed(new Error('On-device recognition stopped (13). Try On my server.')); await settle(); await settle();
  assert.deepEqual(listens(f), [true, false], 'the microphone opens again for the server');
  assert.deepEqual(f.errors, []); assert.equal(f.canceled, 1, 'the phone\'s recognizer is let go'); assert.equal(f.current(), 'listening'); assert.ok(c.input.recorder);
  // The server's own input failing is an error as before: there is nothing further to fall back to.
  f.inputFailed(new Error('The microphone stopped.')); await settle();
  assert.deepEqual(f.errors, ['Error: The microphone stopped.']); f.errors.length = 0;
  await c.start(true); assert.deepEqual(listens(f), [true, false, false], 'this language is not tried on the phone again');
});
await scenario('phone, Automatic: a recognizer that cannot start hands over at once; one that merely stopped is tried again at the next tap', async (c, f) => {
  f.android = true; f.server = { stream: false }; f.deviceError = 'Could not start on-device recognition. Try On my server.';
  await c.start(false); assert.deepEqual(listens(f), [false]); assert.deepEqual(f.errors, []); assert.equal(f.current(), 'listening');
  c.stop(); f.deviceError = undefined; await c.start(true); assert.deepEqual(listens(f), [false, true]);
});
await scenario('phone, Automatic: what the phone already heard of a dictation stays when the server takes over', async (c, f) => {
  f.android = true; f.server = { stream: false };
  await c.start(false, undefined, 'Dear Atlas,', ''); f.words('thank you for', true);
  assert.equal(f.drafts.at(-1), 'Dear Atlas, thank you for');
  f.inputFailed(new Error('On-device recognition stopped (8). Try On my server.')); await settle(); await settle();
  assert.deepEqual(listens(f), [true, false]); assert.deepEqual(f.errors, []);
  c.finish(false); await settle(); await settle();
  assert.equal(f.drafts.at(-1), 'Dear Atlas, thank you for Recognized speech', 'the phone\'s words, then the server\'s');
});
await scenario('phone: a chosen "On this device" never falls back, and a server that is not ready is not fallen back to', async (c, f) => {
  f.android = true; f.server = { stream: true }; f.engine = 'device';
  await c.start(true); f.inputFailed(new Error('On-device recognition stopped (13). Try On my server.')); await settle();
  assert.deepEqual(listens(f), [true]); assert.equal(f.errors.length, 1); assert.equal(f.current(), 'idle');
}, 1);
await scenario('phone, Automatic: no fallback to a server that cannot listen yet', async (c, f) => {
  f.android = true; f.server = { stream: false, listen: false };
  await c.start(true); f.inputFailed(new Error('On-device recognition stopped (13). Try On my server.')); await settle();
  assert.deepEqual(listens(f), [true]); assert.equal(f.errors.length, 1);
}, 1);
console.log(`ALL OK: ${count} voice unit tests`);
