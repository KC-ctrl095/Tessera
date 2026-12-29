import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(process.env.VOICE_BASE_MOCK || new URL('../dev/mock-server.mjs', import.meta.url), 'utf8');
const methods = source.slice(source.indexOf('  listen_start(p, conn) {'), source.indexOf('  async transcribe(p) {'));
const dispatch = source.slice(source.indexOf('  onMessage(raw) {'), source.indexOf('  send(obj) {', source.indexOf('  onMessage(raw) {')));

const setup = () => {
  const state = { voice: { engine: 'auto', server: {stream: true, stream_languages: ['en']} }, voiceRequests: [] };
  const clients = new Set(), messages = [];
  class RpcError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const make = new Function('state', 'clients', 'RpcError', 'performance', 'need', 'badRequest', 'notFound', 'recordRequest', 'privateGuard', 'privateFilter', 'QUIET', `
    const handlers = { ${methods} };
    return { ${dispatch} };`);
  let now = 10;
  const add = () => {
    const conn = make(state, clients, RpcError, {now: () => now}, (p, key) => p[key], m => new RpcError('bad_request', m), m => new RpcError('not_found', m), () => {}, () => {}, (_method, r) => r, true);
    conn.send = msg => messages.push(msg); clients.add(conn);
    return (method, params) => { conn.onMessage(JSON.stringify({ id: ++id, method, params })); return messages.at(-1); };
  };
  let id = 0;
  return { state, messages, add, advance: ms => { now += ms; }, lastId: () => id };
};

test('mock live speech admits, acknowledges, emits, retires, and stays bounded', async () => {
  const { state, messages, add, advance, lastId } = setup(), rpc = add();
  const operation = '🌙'.repeat(32), start = () => rpc('listen_start', {operation, language: 'en-US'});
  const end = () => rpc('listen_end', {operation});
  const voiced = Buffer.alloc(12800);
  for (let i = 0; i < voiced.length; i += 2) voiced.writeInt16LE(1800, i);
  const audio = (seq, buffer = voiced) => { advance(400); return rpc('listen_audio', {operation, seq, audio: buffer.toString('base64')}); };
  assert.equal(rpc('listen_start', {operation: operation + 'a'}).error?.code, 'bad_request');
  assert.equal(end().error?.code, 'not_found');
  assert.equal(start().result?.sample_rate, 16000);
  assert.equal(start().error?.code, 'busy');
  assert.equal(audio(1).error?.code, 'bad_request');
  assert.equal(end().error?.code, 'not_found');
  start();
  for (const seq of [0, 1, 2]) {
    const buffer = seq === 2 ? Buffer.alloc(12800) : voiced;
    assert.equal(audio(seq, buffer).result, null);
    assert.equal(messages.at(-1).id, lastId());
    await Promise.resolve();
    const words = messages.at(-1).event;
    assert.equal(words.type, 'listen_words');
    assert.equal(Object.hasOwn(words, 'endpoint'), seq === 2);
    assert.doesNotMatch(words.text, /[.!?]/);
  }
  assert.equal(end().result?.text, 'Please tell me a short story about the moon');
  for (const [fixture, phase, code] of [['busy-start', 'start', 'busy'], ['busy', 'audio', 'busy'], ['busy-end', 'end', 'busy'], ['fail-end', 'end', 'provider']]) {
    state.voiceStreamCase = fixture;
    let result = start();
    if (phase === 'audio') { audio(0); result = audio(1); }
    if (phase === 'end') result = end();
    assert.equal(result.error?.code, code);
    assert.equal(audio(2).error?.code, 'not_found');
  }
  state.voiceStreamCase = 'near-limit'; start();
  assert.equal(audio(0).result, null);
  assert.equal(audio(1, Buffer.alloc(2)).error?.code, 'bad_request');
  assert.equal(end().error?.code, 'not_found');
});

test('a waiting stream yields to a speaker but not to another waiting stream', () => {
  const { add } = setup();
  const speaking = add(), waiting = add(), arriving = add();
  const start = (rpc, prewarm) => rpc('listen_start', {operation: 'phrase', prewarm});
  const audio = (rpc, seq) => rpc('listen_audio', {operation: 'phrase', seq, audio: 'AAA='});
  assert.equal(start(speaking, true).result?.sample_rate, 16000);
  assert.equal(audio(speaking, 0).result, null);
  assert.equal(start(waiting, true).result?.sample_rate, 16000);
  assert.equal(start(arriving, true).error?.code, 'busy');
  assert.equal(start(arriving, false).error?.code, 'busy');
  assert.equal(start(arriving, false).result?.sample_rate, 16000);
  assert.equal(audio(waiting, 0).error?.code, 'not_found');
  assert.equal(audio(speaking, 1).result, null);
  assert.equal(audio(arriving, 0).result, null);
});
