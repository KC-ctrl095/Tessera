import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = name => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
const load = async code => import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText).toString('base64')}`);

// Only the socket and saved-server list are fake. Each socket records what it got.
test('a request waiting for an offline server cannot open a chat on a different server', async () => {
  const { WsTransport, sent } = await load(source('transport').replace('import { lsGet, lsSet, uid } from "./util";', `
    const window = new EventTarget(), document = new EventTarget();
    export const sent = [];
    const WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      constructor(url) {
        this.destination = new URL(url).hostname;
        queueMicrotask(() => { this.readyState = 1; this.onopen(); });
      }
      close() { this.readyState = 3; }
      send(raw) {
        const got = JSON.parse(raw);
        sent.push([this.destination, got.method]);
        this.onmessage({ data: JSON.stringify({ id: got.id, result: true }) });
      }
    };
  `));
  const A = { id: 'a', endpoints: [], token: 'test' }, B = { id: 'b', endpoints: ['http://second.test'], token: 'test' };
  let config = { servers: [A, B], active: A.id };
  const network = new class extends WsTransport {
    async getConfig() { return config; }
    async saveConfig(next) { config = next; }
  }(true);
  try {
    await network.connect();
    const waiting = network.call({ method: 'create_session', params: {} }).then(() => false, () => true);
    await network.switchTo(B.id);
    assert.deepEqual({ rejected: await waiting, sent: sent.slice() }, { rejected: true, sent: [] });
    await network.switchTo(A.id);
    const sameServer = network.call({ method: 'hello' });
    A.endpoints = ['http://first.test'];
    await network.connect();
    assert.equal(await sameServer, true);
    assert.deepEqual(sent, [['first.test', 'hello']]);
  } finally { await network.disconnect(); }
});

test('native RPC requires the workspace server and keeps a scoped connection epoch', async () => {
  const { TauriTransport } = await load(source('transport').replace(/^import .* from "\.\/util";$/m, ''));
  const native = new TauriTransport();
  const calls = [];
  native.ready = Promise.resolve(async (cmd, args) => calls.push([cmd, args]));
  const status = (serverId, epoch) => native.status({ state: 'connected', serverId, epoch });
  const request = { method: 'create_session', params: {} };
  native.selectServer?.('a');
  status('a', 7);
  await native.call(request);
  await native.call(request, new AbortController().signal);
  assert.deepEqual(calls, [['rpc', { request, serverId: 'a' }], ['rpc', { request, serverId: 'a', epoch: 7 }]]);
  native.selectServer?.('b');
  await assert.rejects(native.call(request));
  await assert.rejects(native.call(request, new AbortController().signal));
  assert.equal(calls.length, 2);
  status('b', 8);
  const pending = native.call(request, new AbortController().signal);
  status('b', 9);
  await assert.rejects(pending);
  assert.equal(calls.length, 2);
  await native.call(request);
  assert.deepEqual(calls.at(-1), ['rpc', { request, serverId: 'b' }]);
  let current = true;
  const beforeSend = () => { if (!current) throw Error('The server changed.'); };
  await native.call(request, undefined, beforeSend);
  assert.deepEqual(calls.at(-1), ['rpc', { request, serverId: 'b', epoch: 9 }]);
  const guarded = native.call(request, undefined, beforeSend);
  current = false;
  await assert.rejects(guarded, /server changed/);
  assert.equal(calls.length, 4);
});

test('streaming Markdown does not close a link inside a literal code span', async () => {
  const text = source('mdstream');
  const ast = ts.createSourceFile('mdstream.ts', text, ts.ScriptTarget.Latest, true);
  const { closeLine } = await load(['closeLine', 'unmatched', 'mapBack'].map(name => ast.statements.find(node => node.name?.text === name).getText(ast)).join('\n'));
  assert.equal(closeLine('Use `[label](value`'), 'Use `[label](value`');
  // The first half of a bold opener (or of a bullet) is left out until the next character says which.
  assert.equal(closeLine('2. *'), '2. ');
  assert.equal(closeLine('*'), '');
  assert.equal(closeLine('2. **'), '2. ');
  assert.equal(closeLine('2. **The'), '2. **The**');
  assert.equal(closeLine('a * b'), 'a * b');
  assert.equal(closeLine('5*'), '5*');
  assert.equal(closeLine('See [the page](https://example.com'), 'See [the page](https://example.com)');
  assert.equal(closeLine('Use `[label](value` then [the page](https://example.com'), 'Use `[label](value` then [the page](https://example.com)');
});

test('a long CJK paragraph does not redraw the settled prefix as new words arrive', async () => {
  const text = source('mdstream');
  const ast = ts.createSourceFile('mdstream.ts', text, ts.ScriptTarget.Latest, true);
  const renderer = ast.statements.find(n => n.name?.text === 'StreamRenderer');
  const paraTail = renderer.members.find(n => n.name?.text === 'paraTail').getText(ast);
  const constants = ast.statements.filter(n => n.declarationList?.declarations.some(d => ['FIX_AFTER', 'FIX_LAG'].includes(d.name.text)));
  const { draw } = await load(`${constants.map(n => n.getText(ast)).join('\n')}
    function element() {
      return { isConnected: true, childNodes: [], append(node) { this.insertBefore(node, null); },
        insertBefore(node, before) {
          this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
          node.parentNode = this;
        },
        removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); },
      };
    }
    const document = { createElement: element, createTextNode: textContent => ({ textContent }) };
    const saveSelection = () => null, lexInline = text => text, closedInline = () => true, closeLine = text => text;
    const renderInline = textContent => ({ textContent });
    class Renderer {
      fade = { apply() {} };
      place(tail) { this.tail = tail; }
      ${paraTail}
    }
    export function draw(before, addition) {
      const r = new Renderer();
      const draw = text => r.paraTail({ raw: text, text }, 0, r.tail);
      draw(before);
      const prefix = r.tail.box.childNodes[0];
      draw(before + addition);
      const nodes = r.tail.box.childNodes;
      return { kept: nodes[0] === prefix, text: nodes.map(node => node.textContent).join('') };
    }
  `);
  const before = '中文𠀀'.repeat(400), addition = '更多文字';
  assert.deepEqual(draw(before, addition), { kept: true, text: before + addition });
});

test('file reads and note retries keep the original server and login', async () => {
  const { uploadPicture, chooseFiles, seen, switchTo, newLogin, dropNext } = await load(`
    let server = 'first', signIn = 0, drop = false;
    const state = { conn: { state: 'connected', get serverId() { return server; } }, ready: true };
    const workspaceServer = () => server;
    export const switchTo = id => { server = id; signIn++; }, newLogin = () => signIn++;
    export const dropNext = () => { drop = true; seen.length = 0; };
    export const seen = [];
    const backend = { onEvent() {}, onStatus() {} };
    const call = async (req, check) => {
      check?.(); seen.push([server, req.method]);
      if (drop) { drop = false; throw Object.assign(Error('Connection lost'), { code: 'transport' }); }
      return { mime: 'image/png', name: '1234567890abcdef.png' };
    };
    const fileToAttachment = async file => { await file.arrayBuffer(); return { mime: file.type, data: 'AA==' }; };
    const base64Blob = () => new Blob();
    const metered = () => false, onCostChange = () => () => {};
    ${source('browserPicture').replace(/^import .*$/gm, '')}
    ${source('workspace').match(/export function fileDestination\(\) \{[\s\S]*?^\}/m)?.[0] ?? ''}
    ${source('noteAssets').replace(/^import .*$/gm, '')}
    ${source('browserView').replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '')}
  `);
  const file = new File(['Reading list'], 'reading.txt', { type: 'image/png' });
  const normal = file.arrayBuffer.bind(file);
  for (const [doWork, change] of [[uploadPicture, () => switchTo('second')], [f => chooseFiles('tile', 'picker', [f]), newLogin]]) {
    file.arrayBuffer = async () => { change(); return normal(); };
    const delivered = await doWork(file).then(() => true, e => { assert.match(e.message, /server changed/i); return false; });
    assert.deepEqual([delivered, seen], [false, []]);
  }
  file.arrayBuffer = normal;
  dropNext();
  const image = uploadPicture(file);
  const rejected = assert.rejects(image, /server changed/i);
  while (!seen.length) await new Promise(r => setTimeout(r, 10));
  switchTo('next');
  await rejected;
  assert.deepEqual(seen, [['second', 'put_note_asset']]);
});
