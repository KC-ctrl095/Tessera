// A voice is heard wherever the window is. The page nobody looks at tells the shell so, and then gets its chats' news only once
// a second (tests/page-events.test.mjs): not while a voice reads, listens, or a talk is on. The real parts of both sides:
// lib/voice/host.ts, which has every voice of a chat, and lib/transport.ts, which asks for the news.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as solid from 'solid-js/dist/solid.js';

const read = (file) => fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), 'utf8');
const load = (source) => import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64')}`);

// The shell: what the page asks it, and an answer when the test has one.
const unseen = [];
let answer;
globalThis.nativeCore = { invoke: (cmd, args) => (cmd === 'page_events' ? (unseen.push(args.unseen), args.page ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ page: 1, after: 0, news: [] })) : Promise.resolve()) };
globalThis.nativeEvent = { listen: async () => {} };
const transport = await load(read('transport.ts')
  .replace(/^import .*from "\.\/util";$/m, 'const lsGet = () => null, lsSet = () => {}, uid = () => "test";')
  .replace('import("@tauri-apps/api/core")', 'Promise.resolve(globalThis.nativeCore)')
  .replace('import("@tauri-apps/api/event")', 'Promise.resolve(globalThis.nativeEvent)'));

// A window on another workspace: not hidden, but no picture is ever asked for.
let now = 5000;
globalThis.document = globalThis.window = Object.assign(new EventTarget(), { hidden: false });
globalThis.requestAnimationFrame = () => {};
Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true });
const settle = () => new Promise((r) => setTimeout(r, 5));
let after = 0;
/** News comes, and the page asks on, `ms` later: does it say that nobody sees it? */
async function asksOn(ms = 1100) { now += ms; answer({ page: 1, after: ++after, news: [] }); await settle(); return unseen.at(-1); }

class Conversation {
  constructor(cb) { this.cb = cb; globalThis.talk = this; }
  start(conversation) { this.cb.view({ phase: 'listening', conversation, level: 0, note: '' }); }
  stop() {}
  update() {}
  boardOpen() {}
}
globalThis.testSolid = solid;
globalThis.parts = {
  ...transport, workspace: { panes: { tile: { content: { type: 'chat', sessionId: 'one' } } } }, draftIdentity: () => 'one', paneReplacement: () => 0,
  connectionGeneration: () => 1, voiceRouteTick: () => 0, state: { ready: true, server: { voice_engine: 'auto' } },
  onDemand: () => ({ get: () => ({ Conversation }) }), backend: { onStatus: () => () => {} }, getDraft: () => '', setDraft() {}, toastError() {},
};
const { createVoiceHost } = await load(`const { createEffect, createMemo, createSignal, onCleanup } = globalThis.testSolid;
${read('agentFrames.ts').replace(/^import .*$/gm, '')}
const { ${Object.keys(globalThis.parts).join(', ')} } = globalThis.parts, ROUTE_GRACE_MS = 3000, ROUTE_SETTLE_MS = 1200;
${read('voice/host.ts').replace(/^import .*$/gm, '')}`);

test('while a voice is on nobody calls the page unseen, wherever its window is', async () => {
  void new transport.TauriTransport().onEvent(() => {});
  await settle();
  assert.equal(await asksOn(), false);
  assert.equal(await asksOn(), true, 'nobody looks, nothing is heard: its news can wait');
  await solid.createRoot(async (dispose) => {
    const host = createVoiceHost('tile', () => ({ info: { id: 'one' }, approvals: [] }), () => {}, () => true);
    for (const [what, conversation] of [['a talk', true], ['dictation', false]]) {
      await host.start(conversation);
      for (const phase of ['listening', 'thinking', 'speaking', 'listening']) {
        globalThis.talk.cb.view({ phase, conversation, level: 0, note: '' });
        assert.equal(await asksOn(), false, `${what}, ${phase}`);
      }
      host.stop();
      assert.equal(await asksOn(), true, `${what} is over`);
    }
    await host.start(true);
    assert.equal(await asksOn(), false);
    // It ended by itself, with a word about why.
    globalThis.talk.cb.view({ phase: 'idle', conversation: false, level: 0, note: 'Nothing was heard.' });
    assert.equal(await asksOn(), true);
    await host.start(true);
    dispose();
  });
  assert.equal(await asksOn(), true, 'its tile was closed');
});
