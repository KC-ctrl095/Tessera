// What this device changes and what the server tells it at the same time (src/lib/mosaicSync.ts). The server tells
// every connection of a change, the one that made it too, and that comes before the answer (engine.rs `save_mosaics`).
// On a phone far from its server there is time in between to go back again. How it looks: tests/e2e/back.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/mosaicSync.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const copy = (v) => JSON.parse(JSON.stringify(v));
const mosaic = (id, ...chats) => ({ id, name: id, layout: 'grid', tiles: chats.map((c) => ({ id: `tile-${c.tile ?? 1}`, session_id: c.chat ?? c })) });
const settled = () => new Promise((r) => setTimeout(r));

/** The server, with what is under way on the line: a save is there at once, what it says about it comes when I let it. */
function server(...mosaics) {
  const s = {
    layout: { version: 1, mosaics }, events: [], answers: [], tell: [],
    save(layout) {
      return new Promise((yes, no) => {
        if (layout.version !== s.layout.version) return s.answers.push(() => no(Object.assign(new Error('changed'), { code: 'conflict' })));
        s.layout = copy({ version: layout.version + 1, mosaics: layout.mosaics });
        const said = copy(s.layout);
        s.events.push(said);
        s.answers.push(() => yes(copy(said)));
      });
    },
    /** Another device changes something. */
    other(change) {
      s.layout = { version: s.layout.version + 1, mosaics: change(copy(s.layout.mosaics)) };
      s.events.push(copy(s.layout));
    },
    /** The changes arrive, in their order. */
    told() { for (const e of s.events.splice(0)) for (const f of s.tell) f(copy(e)); },
    async answered() { for (const a of s.answers.splice(0)) a(); await settled(); },
  };
  return s;
}

/** A device in step with the server. */
async function device(home, phone = false) {
  let generation = 1, agreed, boot, commit, due;
  const d = { mosaics: [] };
  const push = Object.assign(() => { due = true; }, { flush: () => { due = false; push.run(); }, cancel: () => { due = false; } });
  const parts = {
    './connectionGeneration': { connectionGeneration: () => generation },
    './store': {
      state: { conn: { state: 'connected' } },
      api: { getMosaics: async () => copy(home.layout), saveMosaics: (layout) => home.save(copy(layout)) },
      onBootstrapped: (f) => { boot = f; },
      onMosaicsChanged: (f) => home.tell.push(f),
    },
    './util': { debounce: (run) => Object.assign(push, { run }), ownRow: () => phone },
    './workspace': {
      exportMosaics: () => copy(d.mosaics), importMosaics: (list) => { d.imports++; d.mosaics = copy(list); },
      getSyncState: () => agreed, setSyncState: (s) => { agreed = copy(s); },
      onLayoutCommit: (f) => { commit = f; }, onDraftChanged() {}, quietly: (f) => f(), typingPane: () => null, workspaceServer: () => 'home',
    },
  };
  d.imports = 0;
  const events = { addEventListener() {} };
  new Function('exports', 'require', 'document', 'window', js)({}, (name) => parts[name], events, events);
  /** Half a second later: what was changed goes out. */
  d.sends = async () => { if (due) push.flush(); await settled(); };
  d.shows = (...mosaics) => { d.mosaics = mosaics; commit(); };
  d.seen = () => d.mosaics.map((m) => m.tiles.map((t) => t.session_id).join('+')).join(' | ');
  d.connects = async () => { generation++; home.answers.length = home.events.length = 0; boot(); await settled(); };
  await d.connects();
  return d;
}
const has = (home) => home.layout.mosaics.map((m) => m.tiles.map((t) => t.session_id).join('+')).join(' | ');

test('back at the chat before while the one I left is still being saved: that save does not bring it back', async () => {
  const home = server(mosaic('M', 'first')), d = await device(home);
  d.shows(mosaic('M', 'second'));
  await d.sends();
  d.shows(mosaic('M', 'first'));
  home.told();
  assert.equal(d.seen(), 'first', 'the change I made myself comes back');
  await home.answered();
  assert.equal(d.seen(), 'first', '…and its answer');
  await d.sends();
  home.told();
  await home.answered();
  assert.deepEqual([d.seen(), has(home)], ['first', 'first'], 'the server has it too');
});

test('a tile closed again while it is still being saved stays closed', async () => {
  const home = server(mosaic('M', 'first')), d = await device(home);
  d.shows(mosaic('M', 'first', { tile: 2, chat: 'beside' }));
  await d.sends();
  d.shows(mosaic('M', 'first'));
  home.told();
  await home.answered();
  await d.sends();
  assert.deepEqual([d.seen(), has(home)], ['first', 'first']);
});

test('…also when the connection breaks before the answer', async () => {
  const home = server(mosaic('M', 'first')), d = await device(home);
  d.shows(mosaic('M', 'second'));
  await d.sends();
  d.shows(mosaic('M', 'first'));
  await d.connects();
  assert.equal(d.seen(), 'first');
  await d.sends();
  assert.equal(has(home), 'first');
});

test('…and what another device did in the meantime arrives with it', async () => {
  const home = server(mosaic('M', 'first'), mosaic('N', 'else')), d = await device(home);
  d.shows(mosaic('M', 'second'), mosaic('N', 'else'));
  await d.sends();
  home.other(([m, n]) => [m, { ...n, tiles: mosaic('N', 'theirs').tiles }]);
  d.shows(mosaic('M', 'first'), mosaic('N', 'else'));
  home.told();
  await home.answered();
  await d.sends();
  assert.deepEqual([d.seen(), has(home)], ['first | theirs', 'first | theirs']);
});

test('another device that opens the same chat again later is believed', async () => {
  const home = server(mosaic('M', 'first')), d = await device(home);
  d.shows(mosaic('M', 'second'));
  await d.sends();
  home.told();
  await home.answered();
  home.other(() => [mosaic('M', 'first')]);
  home.told();
  assert.equal(d.seen(), 'first');
  home.other(() => [mosaic('M', 'second')]);
  home.told();
  assert.deepEqual([d.seen(), has(home)], ['second', 'second']);
});

test('a phone keeps its own row: what it opens is no tile anywhere else, and what stands there is none on it', async () => {
  const home = server(mosaic('M', 'desk')), d = await device(home, true);
  assert.equal(d.seen(), '', 'the arrangement of the big screens stays there');
  d.shows(mosaic('1', 'on the way'));
  await d.sends();
  home.other(() => [mosaic('M', 'desk', { tile: 2, chat: 'beside' })]);
  home.told();
  await d.connects();
  await d.sends();
  assert.deepEqual([d.seen(), has(home), home.layout.version], ['on the way', 'desk+beside', 2]);
});

test('a reload that finds everything as it was arranges nothing anew, whichever tile was looked at last elsewhere', async () => {
  const looking = (at) => ({ ...mosaic('M', { tile: 1, chat: 'one' }, { tile: 2, chat: 'two' }), geometry: { tree: null, focused: at } });
  const home = server(looking('tile-1')), d = await device(home);
  d.shows(looking('tile-2'));
  d.imports = 0;
  await d.connects();
  assert.equal(d.imports, 0);
});
