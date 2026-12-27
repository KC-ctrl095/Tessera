import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function statements(path, owner) {
  const ast = ts.createSourceFile(path, readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  return [ast, owner ? ast.statements.find(n => n.name?.text === owner).body.statements : ast.statements];
}
const [ast, composer] = statements('components/chat/Composer.tsx', 'Composer');
const [actionsAst, actions] = statements('lib/actions.ts');
const [workspaceAst, workspace] = statements('lib/workspace.ts');
const [imagesAst, images] = statements('lib/images.ts');
const storageCode = images.filter(n => ['humanBytes', 'pictureParts'].includes(n.name?.text ?? n.declarationList?.declarations[0]?.name.text)).map(n => n.getText(imagesAst)).join('\n') + workspace.filter(n => ['flushDrafts', 'writeDrafts'].includes(n.name?.text ?? n.declarationList?.declarations[0]?.name.text)).map(n => n.getText(workspaceAst)).join('\n');
const read = name => composer.find(n => n.declarationList?.declarations.some(d => d.name.text === name))?.getText(ast) ?? '';
const commandPath = new URL('../src/components/chat/ComposerCommands.ts', import.meta.url);
let commandSource = '';
try { commandSource = readFileSync(commandPath, 'utf8').split('export async function')[1]; } catch (err) { if (err.code !== 'ENOENT') throw err; }
const code = [...['replaceWithNewChat', 'leavePrivate', 'chooseCwd', 'setPanePermission', 'toggleYolo', 'paneSessionId', 'samePane'].map(name => actions.find(n => n.name?.text === name)?.getText(actionsAst) ?? ''), ...['submit', 'runSlash'].map(read), commandSource ? `async function ${commandSource}` : ''].join('\n');

let fixtureId = 0;
async function composerFixture(chat = 'existing') {
  const fixture = `
    const pane = { content: { type: 'chat', sessionId: ${JSON.stringify(chat)} } };
    const props = { paneId: 'p', get session() { return pane.content.sessionId ? { info: { id: pane.content.sessionId } } : undefined; } };
    const workspace = { panes: { p: pane }, focused: () => 'p' };
    let generation = 0;
    const workspaceServer = () => 'a', signInGeneration = () => generation;
    const DRAFTS_KEY = 'tessera.drafts.v2';
    let saved = '{}', keepsOldCopy = false, full = false, draftsChanged = false;
    const storedDrafts = () => Object.fromEntries([...drafts].filter(([, value]) => value));
    const localStorage = { getItem: () => saved, setItem: (_, value) => {
      if (full && value.length > saved.length) throw Error('The storage is full');
      if (!keepsOldCopy) saved = value;
    } };
    const saveDrafts = { flush: () => localStorage.setItem(DRAFTS_KEY, JSON.stringify(storedDrafts())), cancel: () => {} };
    const state = {};
    const drafts = new Map(), attached = new Map(), calls = [];
    const draftIdentity = () => JSON.stringify(['a', 'p', pane.content.sessionId]), identity = draftIdentity;
    const getDraft = (_p, key = identity()) => drafts.get(key) ?? '';
    const setDraft = (_p, value, key = identity()) => drafts.set(key, value);
    const text = () => getDraft('p'), setText = value => setDraft('p', value);
    const composerAttachments = key => attached.get(key) ?? [];
    const setComposerAttachments = (key, value) => attached.set(key, value);
    const atts = () => composerAttachments(identity()), setAtts = value => setComposerAttachments(identity(), value);
    let loading = false, occupied = false, replyError = null;
    const preparing = () => loading, attachmentsPreparing = () => false;
    const hasContent = () => !!text().trim() || !!atts().length;
    const sending = () => occupied, setSending = value => { occupied = value; };
    const voice = () => 'idle', voiceHost = { view: () => ({ conversation: false }) };
    const ta = {}, document = { activeElement: ta, body: {} };
    const focusComposer = () => {}, keepSize = () => {};
    const loadCommands = async () => ({ runSlash });
    const edit = () => null;
    let privateChat = false, asked = 0, revision = 0, finishDialog;
    const changes = [], patchPane = (id, patch) => changes.push([paneSessionId(id), patch]);
    const waitDialog = () => new Promise(resolve => { finishDialog = resolve; });
    const browseDir = waitDialog, confirmYolo = waitDialog;
    const priv = () => privateChat, isPrivatePane = priv, busy = () => false, paneReplacement = () => revision;
    const keysPart = { load: async () => {}, get: () => ({ namedIn: words => words.includes('@Shopping') ? { type: 'text', text: '[Attached by name]' } : undefined }) };
    const newChat = () => { pane.content.sessionId = null; };
    state.sessions = { existing: {} };
    const confirmDialog = async () => { asked++; return false; };
    const confirmPrivateDelete = confirmDialog;
    let picked = null;
    const paneSettings = () => ({ permission: 'default', model: picked }), yoloKnown = new Set();
    const toastError = error => { replyError = error; };
    let connected = true, setupOpened = 0;
    const noAi = () => !connected, modelReady = m => !!m, openSetup = () => { setupOpened++; }, startFolder = () => undefined;
    const sendMessage = async (chat, message, talk) => { calls.push({ chat, message, talk }); };
    const startChat = async (pane, message, talk, focus) => { calls.push({ pane, message, talk, focus }); };
    export const f = {
      submit,
      setText, setAtts, text, atts, calls,
      key: identity, prep: v => { loading = v; },
      editor: other => { document.activeElement = other; },
      error: () => replyError, setPrivate: () => { privateChat = true; }, asked: () => asked,
      replace: id => { pane.content.sessionId = id; revision++; },
      answer: value => finishDialog(value), changes,
      freezeStorage: () => { saveDrafts.flush(); keepsOldCopy = true; },
      fillStorage: () => { full = true; },
      savedCopy: () => saved,
      connect: v => { connected = v; }, setupOpened: () => setupOpened, pick: m => { picked = m; },
    };
  `;
  const js = ts.transpileModule(code + storageCode + fixture + `
void ${fixtureId++};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  return (await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)).f;
}
const file = { kind: 'file', name: 'reading.txt', mime: 'text/plain', data: 'SGVsbG8=' };

test('what is sent leaves the message box at once, words and files, and is one message in the chat', async () => {
  const f = await composerFixture();
  f.setText('\nFirst message  '); f.setAtts([file, { kind: 'image', name: 'bed.png', mime: 'image/png', data: 'cGl4ZWxz' }]);
  const sent = f.submit();
  assert.deepEqual([f.text(), f.atts()], ['', []]);
  await sent;
  assert.deepEqual(f.calls, [{ chat: 'existing', talk: undefined, message: {
    // Its name goes with a picture, in the note the server writes too.
    content: [{ type: 'image', mime: 'image/png', data: 'cGl4ZWxz' }, { type: 'text', text: '[Attached image: bed.png · 6 B]' }, { type: 'text', text: 'First message' }],
    files: [{ name: file.name, mime: file.mime, data: file.data }], delivery: 'steer', voice: undefined, edits: undefined, paneId: 'p',
  } }]);
});

test('submit cannot omit a file whose preparation is still pending', async () => {
  const f = await composerFixture();
  f.setText('Read this'); f.prep(true);
  await f.submit();
  assert.equal(f.calls.length, 0);
  f.setAtts([file]); f.prep(false);
  await f.submit();
  assert.equal(f.calls[0].message.files[0].name, file.name);
});

for (const [slash, delivery] of [['queue', 'follow_up'], ['steer', 'steer']]) test(`/${slash} submits only once and leaves a newer draft alone`, async () => {
  const f = await composerFixture();
  f.setText(`/${slash} Look at this`);
  const a = f.submit(), b = f.submit();
  f.setText('New draft');
  await Promise.all([a, b]);
  assert.deepEqual([f.calls.map(c => [c.message.delivery, c.message.content[0].text]), f.text()], [[[delivery, 'Look at this']], 'New draft']);
});

test('the next message can be sent before the last one arrived', async () => {
  const f = await composerFixture();
  for (const words of ['One', 'Two']) { f.setText(words); void f.submit(); }
  assert.deepEqual([f.calls.map(c => c.message.content[0].text), f.text()], [['One', 'Two'], '']);
});

test('what the names in a message are for goes behind its words, and before a command', async () => {
  for (const [words, content] of [
    ['Buy what is in @Shopping list', ['Buy what is in @Shopping list', '[Attached by name]']],
    ['/queue Buy what is in @Shopping list', ['Buy what is in @Shopping list', '[Attached by name]']],
    ['/tidy @Shopping list', ['[Attached by name]', '/tidy @Shopping list']],
  ]) {
    const f = await composerFixture();
    f.setText(words);
    await f.submit();
    assert.deepEqual(f.calls.map(c => c.message.content.map(p => p.text)), [content]);
  }
  const f = await composerFixture();
  f.setPrivate();
  f.setText('Buy what is in @Shopping list');
  await f.submit();
  assert.equal(f.calls[0].message.content.length, 1);
});

test('a new chat takes the keyboard along only from the message box that had it', async () => {
  for (const other of [false, true]) {
    const f = await composerFixture(null);
    f.setText('First message');
    if (other) f.editor({});
    await f.submit();
    assert.deepEqual([f.calls[0].pane, f.calls[0].focus], ['p', !other]);
  }
});

test('with no AI connected the first message stays in the box and the screen that connects one opens', async () => {
  const f = await composerFixture(null);
  f.connect(false);
  f.setText('Plan my week'); f.setAtts([file]);
  await f.submit();
  assert.deepEqual([f.calls.length, f.setupOpened(), f.text(), f.atts(), f.error()], [0, 1, 'Plan my week', [file], null]);
  // Connected, the same words go off with the next press.
  f.connect(true);
  await f.submit();
  assert.deepEqual([f.calls.length, f.setupOpened(), f.text(), f.atts()], [1, 1, '', []]);
});

test('a new chat that was given a model of its own goes off, also when nothing else can answer', async () => {
  const f = await composerFixture(null);
  f.connect(false);
  f.pick({ provider: 'desk', model: 'small' });
  f.setText('Plan my week');
  await f.submit();
  assert.deepEqual([f.calls.length, f.setupOpened(), f.text()], [1, 0, '']);
});

test('a chat that is already there is sent to also while no AI is connected: its own answer says what is missing', async () => {
  const f = await composerFixture();
  f.connect(false); f.setText('Hello again');
  await f.submit();
  assert.deepEqual([f.calls.length, f.setupOpened(), f.text()], [1, 0, '']);
});

for (const [command, answer] of [['yolo', true], ['cwd', '/reading']]) test(`/${command} confirmation belongs to the originating chat and pane revision`, async () => {
  const f = await composerFixture();
  f.setText(`/${command}`);
  const submission = f.submit();
  await Promise.resolve();
  f.replace('other');
  f.answer(answer);
  await submission;
  assert.deepEqual(f.changes, []);
});

test('/clear respects cancellation of private chat deletion', async () => {
  const f = await composerFixture();
  f.setPrivate(); f.setText('/clear');
  await f.submit();
  assert.deepEqual([f.asked(), JSON.parse(f.key())[2]], [1, 'existing']);
});

test('a store that silently keeps the old draft blocks send and preserves the editor', async () => {
  const f = await composerFixture();
  f.setText('Reading list'); f.setAtts([file]); f.freezeStorage();
  await f.submit();
  assert.deepEqual([f.calls.length, f.text(), f.atts()], [0, 'Reading list', [file]]);
  assert.match(f.error().message, /saved draft/);
});

test('full storage does not block a send whose draft was never saved, and a saved one is still removed', async () => {
  // Nothing of this message is in the saved copy: a refused write is no reason to hold it back.
  const f = await composerFixture();
  f.fillStorage();
  f.setText('Reading list');
  await f.submit();
  assert.deepEqual([f.calls.length, f.text()], [1, '']);
  // A draft that was saved is taken out of the saved copy before the send, also when storage takes nothing bigger.
  const g = await composerFixture();
  g.setText('Reading list'); g.freezeStorage();
  assert.match(g.savedCopy(), /Reading list/);
  await g.submit();
  assert.equal(g.calls.length, 0, 'a copy that cannot be removed still stops the send');
});
