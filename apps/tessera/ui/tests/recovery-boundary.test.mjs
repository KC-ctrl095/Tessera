import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = name => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
const declarations = (name, ...names) => {
  const ast = ts.createSourceFile(`${name}.ts`, source(name), ts.ScriptTarget.Latest, true);
  return names.map(name => ast.statements.find(n => n.name?.text === name || n.declarationList?.declarations.some(d => d.name.text === name)).getText(ast)).join('\n');
};
const load = async code => import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText).toString('base64')}`);

test('a private hero never shares an attachment or text identity with an ordinary hero', async () => {
  const { draftIdentity, pane } = await load(`const pane = { content: { type: 'chat', sessionId: null } };
    const ws = { panes: { p: pane }, serverKey: () => 'a' }; export { pane };` + declarations('workspace', 'draftIdentity'));
  const ordinary = draftIdentity('p');
  pane.content.draft = { private: true };
  const privateDraft = draftIdentity('p');
  assert.notEqual(ordinary, privateDraft);
  pane.content.draft = undefined;
  assert.equal(draftIdentity('p'), ordinary);
});

test('a rejected page still releases the loading flag after the socket changes', async () => {
  const { run } = await load(declarations('store', 'loadOlderHistory').replace('import("./history")', 'Promise.resolve({ prependHistory })') + `
    const olderInflight = new Map(), historyPages = new Map([['id', { before: 10 }]]);
    const state = { sessions: { id: { loaded: true, loadingOlderHistory: false } } };
    const setState = (_a, id, key, value) => { state.sessions[id][key] = value; };
    let bootGen = 1, conn = 1, lose;
    const connectionGeneration = () => conn;
    const prependHistory = () => new Promise((_, reject) => lose = reject);
    export async function run() {
      const beingRead = loadOlderHistory('id').catch(() => {});
      await Promise.resolve();
      conn++;
      lose(Error('Connection lost'));
      await beingRead;
      return state.sessions.id.loadingOlderHistory;
    }
  `);
  assert.equal(await run(), false);
});

test('closing a new chat\'s tile releases its attachments and makes its pending decode inert', async () => {
  const work = source('workspace');
  const memory = work.slice(work.indexOf('export type ComposerMemory'), work.indexOf('const memoryDrafts'));
  const { run } = await load(declarations('workspace', 'closePane', 'draftsOf', 'tileDrafts', 'forgetDrafts') + '\n' + memory + `
    function createStore(initial) {
      return [initial, (id, key, val) => {
        if (typeof id === 'function') return id(initial);
        if (typeof key === 'string' && val !== undefined) initial[id][key] = typeof val === 'function' ? val(initial[id][key]) : val;
        else if (key === undefined) delete initial[id];
        else initial[id] = key;
      }];
    }
    const identity = JSON.stringify(['a', 'p', null]);
    const draftIdentity = () => identity, isPrivatePane = () => false, privateDrafts = new Set();
    const [staged, setStaged] = createStore({});
    const workspace = { focused: () => 'p' };
    const w = { order: () => ['p'], setRoot() {}, setWeights() {}, focused: () => null, maximized: () => null };
    const ws = { serverKey: () => 'a', list: [w], active: () => 1, setPanes() {} };
    let kept = 0;
    const keeper = () => { kept++; };
    const drafts = {}, wsOf = () => w, batch = fn => fn(), produce = fn => fn;
    let draftsChanged = false;
    const setDrafts = (key) => { delete drafts[key]; }, saveDrafts = () => {}, tileExtra = new Map(), placeholders = new Set(), commit = () => {};
    export function run() {
      const file = { name: 'reading.txt' };
      setStaged(identity, [file]);
      const decode = prepareAttachments(identity);
      closePane('p');
      decode.append(file); decode.finish();
      return [staged[identity]?.length ?? 0, composerAttachments(identity).length];
    }
  `);
  assert.deepEqual(run(), [0, 0]);
});

test('an unrelated entry leaves the pending bubble until its own echo', async () => {
  const { run } = await load(declarations('store', 'mergeEntries', 'keepMine', 'plainText') + `
    const content = text => [{ type: 'text', text }];
    const entry = (seq, text) => ({ kind: 'user', seq, ts: 2, content: content(text) });
    export function run() {
      const d = { entries: [], pending: [{ at: 1, content: content('My note') }], info: { last_seq: 0 }, running: {} };
      mergeEntries(d, [entry(1, 'A different note')]);
      const before = d.pending.length;
      mergeEntries(d, [entry(2, 'My note')]);
      return [before, d.pending.length];
    }
  `);
  assert.deepEqual(run(), [1, 0]);
});

test('only its own id in the same chat clears a waiting message, from history or the queue', async () => {
  const { run } = await load(declarations('store', 'mergeEntries', 'keepMine', 'plainText', 'takeQueue') + `
    const note = () => ({ id: 'ours', content: [{ type: 'text', text: 'Same words' }] });
    const chat = () => ({ entries: [], pending: [note()], queued: [], info: { last_seq: 0 }, running: {} });
    const entry = (seq, client_id) => ({ kind: 'user', seq, client_id, content: [{ type: 'text', text: 'Same words' }] });
    export function run() {
      const said = chat(), taken = chat();
      mergeEntries(said, [entry(1, 'theirs')]);
      const unrelated = said.pending.length;
      mergeEntries(said, [entry(2, 'ours')]);
      takeQueue(taken, [{ client_id: 'ours' }]);
      const queued = taken.pending.length;
      takeQueue(taken, []);
      return [unrelated, said.pending.length, queued, taken.pending.length];
    }
  `);
  assert.deepEqual(run(), [1, 0, 1, 0]);
});

test('only the transcript in the sending tile follows the pending message', async () => {
  const path = new URL('../src/components/chat/Transcript.tsx', import.meta.url);
  const ast = ts.createSourceFile('Transcript.tsx', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const transcript = ast.statements.find(n => n.name?.text === 'Transcript');
  const effect = transcript.body.statements.find(n => n.expression?.expression?.text === 'createEffect' && n.getText(ast).includes('s().pending.length')).getText(ast);
  const { check } = await load(`export function check(paneId) {
    const props = { paneId }, s = () => ({ pending: [{ paneId: 'sending' }] });
    let followed = 0;
    const follow = { sent: () => followed++ };
    const on = (_source, fn) => fn, createEffect = fn => fn(1, 0);
    ${effect}
    return followed;
  }`);
  assert.deepEqual([check('sending'), check('reading')], [1, 0]);
});

test('a reconnect can fetch a board body before the old flight settles', async () => {
  const { run } = await load(declarations('store', 'boardLoads', 'ensureBoardContent') + `
    let bootGen = 1, serverEpoch = 1, conn = 1, fail, requests = 0;
    const connectionGeneration = () => conn;
    const state = { boards: { board: { id: 'board', version: 1, content_ref: true } } };
    const upsertBoard = board => { state.boards[board.id] = board; };
    const api = { getBoard: id => ++requests === 1 ? new Promise((_, reject) => fail = reject)
      : Promise.resolve({ id, version: 1, content_ref: false }) };
    export async function run() {
      const old = ensureBoardContent('board').catch(() => {});
      conn++;
      const fresh = ensureBoardContent('board').catch(() => {});
      fail(Error('Connection lost'));
      await Promise.all([old, fresh]);
      return { requests, loaded: !state.boards.board.content_ref };
    }
  `);
  assert.deepEqual(await run(), { requests: 2, loaded: true });
});

test('an open phone sheet follows the fold breakpoint in both directions', async () => {
  const path = new URL('../src/components/primitives.tsx', import.meta.url);
  const ast = ts.createSourceFile('primitives.tsx', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const popover = ast.statements.find(n => n.name?.text === 'Popover');
  let mode, resize;
  function visit(node) {
    if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) {
      if (d.name.getText(ast).includes('asSheet')) mode = node.getText(ast);
      if (d.name.getText(ast) === 'onResize') resize = node.getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(popover);
  const { check } = await load(`export function check(sheet) {
    const props = { sheet }, window = { innerWidth: 344 };
    const sheetMode = () => window.innerWidth < 640;
    const createSignal = initial => { let value = initial; return [() => value, next => { value = next; }]; };
    const place = () => {}, followAnchor = () => {};
    ${mode}
    ${resize}
    const current = () => typeof asSheet === 'function' ? asSheet() : asSheet;
    const before = current();
    window.innerWidth = 750; onResize();
    const open = current();
    window.innerWidth = 344; onResize();
    return [before, open, current()];
  }`);
  assert.deepEqual(check(undefined), [true, false, true]);
  assert.deepEqual(check(false), [false, false, false]);
});
