import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import * as solid from 'solid-js/dist/solid.js';

const source = fs.readFileSync(process.env.VOICE_BASE_HOST || new URL('../src/lib/voice/host.ts', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^\/\/ Deferred orchestration/, `const { createEffect, createMemo, createSignal, onCleanup } = globalThis.testSolid;
${fs.readFileSync(new URL('../src/lib/agentFrames.ts', import.meta.url), 'utf8').replace(/^import .*$/gm, '')}
const { workspace, draftIdentity, paneReplacement, voiceRouteTick, backend, state, onDemand, setDraft, getDraft, workspaceServer, connectionGeneration, signInGeneration, flushDrafts, sendMessage } = globalThis.voiceOwner;
const outputLost = () => false, voices = new Set(), ROUTE_GRACE_MS = 3000, ROUTE_SETTLE_MS = 1200;
// Deferred orchestration`);
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;

test('pins blank and established chats, and admits exactly its own first chat', async () => {
  const [content, setContent] = solid.createSignal({ id: null, revision: 0 });
  const pane = { get content() { return { type: 'chat', sessionId: content().id }; } };
  let captured, writes = [], stopped = [];
  class Conversation {
    constructor(cb) { this.cb = cb; captured = this; }
    start() { this.cb.view({ phase: 'listening' }); }
    stop(preserve) { stopped.push(preserve); if (preserve) this.cb.draft('same chat'); }
    update() {}
    boardOpen() {}
  }
  globalThis.document = globalThis.window = new EventTarget();
  globalThis.testSolid = solid;
  globalThis.voiceOwner = {
    workspace: { panes: { tile: pane } }, draftIdentity: () => JSON.stringify(['server', 'tile', content().id]),
    paneReplacement: () => content().revision, workspaceServer: () => 'server', connectionGeneration: () => 1,
    voiceRouteTick: () => 0, state: { ready: true, server: { voice_engine: 'auto' } },
    onDemand: () => ({ get: () => ({ Conversation }) }), backend: { onStatus: () => () => {} },
    setDraft: (...args) => writes.push(args), getDraft: () => '',
    signInGeneration: () => 0,
  };
  const { createVoiceHost } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const current = () => content().id ? { info: { id: content().id }, approvals: [] } : undefined;
  await solid.createRoot(async dispose => {
    const [visible, setVisible] = solid.createSignal(true);
    const host = createVoiceHost('tile', current, () => {}, visible);
    try {
      await host.start(true);
      setContent({ id: 'other chat', revision: 1 });
      assert.equal(host.view().phase, 'idle'); assert.deepEqual(stopped, [false]); assert.deepEqual(writes, []);
      setContent({ id: null, revision: 2 });
      await host.start(true);
      setContent({ id: null, revision: 3 });
      assert.equal(host.view().phase, 'idle'); assert.deepEqual(stopped, [false, false]);
      await host.start(true);
      host.bindSend(async (_text, _conversation, talk) => {
        talk.created('own chat');
        setContent({ id: 'own chat', revision: 4 });
      });
      await captured.cb.send('Hello', true);
      assert.equal(host.view().phase, 'listening');
      setContent({ id: 'other chat', revision: 5 });
      assert.equal(host.view().phase, 'idle'); assert.deepEqual(stopped, [false, false, false]); assert.deepEqual(writes, []);
      await host.start(true);
      const send = captured.cb.send('Still talking', true);
      setVisible(false);
      await assert.rejects(send, /Voice ended/);
      assert.equal(host.view().phase, 'idle');
      await host.start(true);
      assert.equal(host.view().phase, 'idle', 'cannot start in a hidden tile');
    } finally { dispose(); }
  });
});

test('without a composer, what was said is a message in the chat and never comes back as a draft', async () => {
  const pane = { content: { type: 'chat', sessionId: 'chat' } };
  let captured, draft = '', sent;
  class Conversation {
    constructor(cb) { captured = cb; }
    start() { captured.view({ phase: 'listening' }); }
    stop() {}
    update() {}
    boardOpen() {}
  }
  const failure = Error('Not sent'), { state } = globalThis.voiceOwner;
  Object.assign(globalThis.voiceOwner, {
    workspace: { panes: { tile: pane } }, draftIdentity: () => '["server","tile","chat"]', paneReplacement: () => 0,
    onDemand: () => ({ get: () => ({ Conversation }) }),
    setDraft: (_, value) => { draft = value; }, getDraft: () => draft,
    sendMessage: (...args) => globalThis.voiceOwner.send(...args), send: async (...args) => { sent = args; throw failure; }, flushDrafts: () => {},
  });
  const { createVoiceHost } = await import(`data:text/javascript;base64,${Buffer.from(js + '\n// unbound fixture').toString('base64')}`);
  await solid.createRoot(async dispose => {
    const host = createVoiceHost('tile', () => ({ approvals: [] }), () => {}, () => true);
    try {
      await host.start(true);
      draft = 'Please check the';
      await assert.rejects(captured.send('Please check the list', true), e => e === failure);
      const [chat, message, talk] = sent;
      assert.deepEqual([draft, chat, message], ['', 'chat', { content: [{ type: 'text', text: 'Please check the list' }], files: [], delivery: 'steer', voice: true, paneId: 'tile' }]);
      talk.guard();
      globalThis.voiceOwner.send = async (...args) => { sent = args; };
      state.ready = false;
      await captured.send('Buy milk', false);
      assert.deepEqual([sent[1].content[0].text, sent[1].voice, sent[2]], ['Buy milk', undefined, undefined], 'dictated without a network: a message like a typed one');
      state.ready = true;
      host.stop();
      assert.throws(talk.guard, /Voice ended/, 'what waits goes out only as long as the talk lasts');
    } finally { dispose(); }
  });
});
