// Back, in the app's own code (src/lib/trail.ts, src/lib/workspace.ts, the pile in src/components/primitives.tsx):
// whatever was done before, one press changes what is on the screen or leaves the app. The browser and the server
// are stand-ins, the screen is what components/Workspace.tsx would show. How it looks: tests/e2e/back.mjs.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { mock } from 'node:test';
import ts from 'typescript';

// ── the app's sources as they are: types taken off, Solid as the browser has it ──
const src = new URL('../src/', import.meta.url).href;
const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'drawn', jsxFragmentFactory: 'drawn' };
registerHooks({
  resolve(name, context, next) {
    if (/^solid-js/.test(name)) return next(name, { ...context, conditions: [...context.conditions, 'browser'] });
    if (name.startsWith('.') && context.parentURL?.startsWith(src)) {
      const file = ['.ts', '.tsx'].map((end) => new URL(name + end, context.parentURL)).find(existsSync);
      if (file) return { url: file.href, shortCircuit: true };
    }
    return next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src)) return next(url, context);
    // (Only the names of keys are read from it here.)
    if (url === `${src}components/TopBar.tsx`) return { format: 'module', shortCircuit: true, source: `export const ALT = 'Alt', MOD = 'Ctrl', SHIFT = 'Shift';` };
    const text = readFileSync(new URL(url), 'utf8').replaceAll('import.meta.env', '({})');
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(text, { fileName: url.split('?')[0], compilerOptions: options }).outputText };
  },
});

// ── a browser: its window, its pages to go back to, and nothing to draw on ──
const nothing = new Proxy(function () {}, {
  get: (_, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : nothing),
  set: () => true, apply: () => nothing, construct: () => nothing,
});
const kept = new Map();
let bus = new EventTarget();
/** The browser's list of pages. Android's Back (and Chromium's) passes over those the app left by adding a page without
    a tap, and at the first page it leaves. A tap is good for one page, and for none after the browser has gone somewhere.
    (For five seconds the browser still calls the app `active`, that alone is no tap.) Asked by the app itself, there is
    nothing before the first page. */
const pages = {
  list: [{ state: null }], at: 0, left: false, tapped: false, active: 0,
  go(n) { setImmediate(() => { if (!n || !pages.list[pages.at + n]) return; pages.at += n; pages.tapped = false; bus.dispatchEvent(new Event('popstate')); }); },
  press() { let to = pages.at - 1; while (pages.list[to]?.skipped) to--; if (to < 0) pages.left = true; else pages.go(to - pages.at); },
  /** A finger on the screen, or a key. */
  tap() { pages.tapped = true; pages.active = 10; for (const p of pages.list) p.skipped = false; bus.dispatchEvent(new Event('click')); },
};
const begun = () => ({ list: [{ state: null }], at: 0, left: false, tapped: false, active: 0 });
const browser = {
  window: globalThis, innerWidth: 344, innerHeight: 882, drawn: () => nothing, document: nothing, navigator: { userAgent: 'test', userActivation: { get isActive() { return pages.active > 0; } } },
  addEventListener: (...a) => bus.addEventListener(...a), removeEventListener: (...a) => bus.removeEventListener(...a),
  matchMedia: () => ({ matches: false, addEventListener() {} }), location: new URL('http://tessera.test/'),
  // (What repeats doesn't keep the test alive.)
  setInterval: ((every) => (...a) => every(...a).unref())(setInterval), requestAnimationFrame: (f) => setTimeout(f).unref(), cancelAnimationFrame: clearTimeout,
  localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) },
  history: {
    get state() { return pages.list[pages.at].state; },
    get length() { return pages.list.length; },
    pushState(state) { if (!pages.tapped) for (const p of pages.list) p.skipped = true; pages.tapped = false; pages.list.splice(++pages.at, Infinity, { state }); },
    forward: () => pages.go(1),
    back: () => pages.go(-1),
    go: (n) => pages.go(n),
  },
};
for (const [k, value] of Object.entries(browser)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });

const { batch, createEffect, createComputed, createMemo, createRoot, createSignal, on, onCleanup } = await import('solid-js/dist/solid.js');
const [w, s, ui, { useBackToClose, openLayers }, { keepTrail }, { reopenTile }] = await Promise.all(['lib/workspace.ts', 'lib/store.ts', 'lib/ui.ts', 'components/primitives.tsx', 'lib/trail.ts', 'lib/reopen.ts'].map((f) => import(src + f)));
const { workspace } = w;
mock.timers.enable({ apis: ['setTimeout'] });
/** Half a second later. */
const still = async () => { for (let k = 0; k < 12; k++) { await new Promise((r) => setImmediate(r)); if (k === 5) { mock.timers.tick(500); pages.active--; } } };

const SCREENS = { phone: [344, 882], fold: [693, 769], computer: [1440, 900] };
const turn = (kind) => { const [w, h] = ([globalThis.innerWidth, globalThis.innerHeight] = SCREENS[kind]); workspace.setAreaSize({ w: kind === 'computer' ? w - 264 : w, h: h - 48 }); bus.dispatchEvent(new Event('resize')); };

/** What lies over the chats: anything that closes with Back, as a sheet or a page does. */
const [over, setOver] = createSignal([]);
const lay = (name) => {
  const off = useBackToClose(() => lift(name));
  setOver((l) => [...l, { name, off }]);
};
const lift = (name) => {
  const it = over().findLast((o) => o.name === name);
  setOver((l) => l.filter((o) => o !== it));
  it?.off();
};

let stop, runs = 0;
/** The app, just opened on this screen with these chats. */
async function open(kind = 'phone', chats = 'ABCDEFGH') {
  stop?.();
  while (over().length) lift(over()[0].name);
  await still();
  assert.equal(openLayers().length, 0, 'nothing is left of the run before');
  Object.assign(pages, begun());
  turn(kind);
  words = [];
  ui.setDrawerOpen(false);
  ui.drawerSearch.now = ui.drawerSearch.next = '';
  s.setState('sessions', (all) => Object.fromEntries([...Object.keys(all).map((id) => [id, undefined]), ...[...chats].map((id, i) => [id, { info: { id, title: id, kind: 'chat', updated_at: i, status: 'idle' }, approvals: [], pending: [], entries: [], loaded: true }])]));
  w.loadWorkspace(`server-${++runs}`);
  await still();
  stop = createRoot((off) => {
    // components/Workspace.tsx: a phone shows the tile in use, an unfolded one two, a computer all of them.
    let page = 0;
    const order = workspace.order, mode = workspace.mode;
    createComputed(() => {
      const list = order(), at = Math.max(0, list.indexOf(workspace.focused())), full = workspace.maximized();
      const many = mode() === 'tile' ? list.length : mode() === 'mobile' || full ? 1 : 2;
      if (mode() === 'tile') return w.setShownPanes((full ? [full] : list).join(' '));
      page = Math.max(0, Math.min(Math.max(at - many + 1, Math.min(page, at)), list.length - many));
      w.setShownPanes(list.slice(page, page + many).join(' '));
    });
    // …and App.tsx: the list of chats, a phone's drawer. It goes when the person goes somewhere from it.
    createEffect(() => {
      if (!ui.drawerOpen()) return;
      ui.drawerSearch.now = ui.drawerSearch.next;
      onCleanup(useBackToClose(() => ui.setDrawerOpen(false), () => ui.drawerSearch.first));
      onCleanup(() => (ui.drawerSearch.now = ui.drawerSearch.next = ''));
    });
    createEffect(on(w.wentTo, () => queueMicrotask(() => ui.setDrawerOpen(false)), { defer: true }));
    // …and the whole screen for one of two tiles.
    let release;
    createEffect(on(() => (mode() === 'mobile' || order().length < 2 ? null : workspace.maximized()), (full) => {
      if (full) release ??= useBackToClose(() => { release = undefined; w.toggleMaximize(workspace.maximized()); });
      else { const done = release; release = undefined; done?.(); }
    }, { defer: true }));
    onCleanup(() => release?.());
    keepTrail();
    return off;
  });
  await still();
}

const shows = (id) => { const c = workspace.panes[id].content; return [c.sessionId ?? 'new', w.getDraft(id), ...w.composerAttachments(w.draftIdentity(id)).map((f) => f.id)].filter(Boolean).join(': '); };
/** What a person sees: the mosaic and how many tiles it has, the ones on the screen, and what lies over them. */
const seen = () => [`${workspace.active() + 1}(${workspace.order().length}) ${w.shownPanes().split(' ').filter(Boolean).map(shows).join('+')}`, ...over().map((o) => o.name), ...(ui.drawerOpen() ? [`list ${ui.drawerSearch.now}`] : [])].join(' / ');
const press = async () => { pages.press(); await still(); return pages.left ? 'left' : seen(); };

/** What a person does, or another device. `n` picks which one. */
const any = (list, n) => list[n % list.length];
const chat = (n) => any(Object.keys(s.state.sessions).sort(), n);
/** What was begun and not sent: words or a file, and the chat it is for (none: a new one). */
let words = [];
const own = (id) => JSON.parse(w.draftIdentity(id))[2] ?? null;
const stands = (b, box) => (b.kind === 'text' ? w.getDraft('', box) === b.value : w.composerAttachments(box).some((f) => f.id === b.value));
/** It takes the place of what stood in that message box. */
const begin = (id, kind, value) => { words = [...words.filter((b) => b.kind !== kind || !stands(b, w.draftIdentity(id))), { kind, value, chat: own(id) }]; };
const DO = {
  here: (n) => w.openSession(chat(n), { pane: workspace.focused() }),
  beside: (n) => w.openSession(chat(n), { beside: true }),
  // A press on a chat (a link, a notice): beside where there is room, else in place of the one that is looked at.
  open: (n) => w.openSession(chat(n), { newPane: true }),
  list: (n) => { ui.setDrawerOpen(true); ui.drawerSearch.now = n % 2 ? 'word' : ''; },
  // A chat picked where the list is open, and the list goes with it.
  pick: (n) => { if (workspace.mode() !== 'tile') ui.setDrawerOpen(true); DO.open(n); },
  fresh: () => w.newChat({ beside: true }),
  new: () => w.newChat({ newPane: true }),
  freshHere: () => w.newChat(),
  // (What is begun in a new chat goes with its tile, what is begun for a chat never.)
  close: (n) => { const id = any(workspace.order(), n); if (id) { if (!own(id)) words = words.filter((b) => !stands(b, w.draftIdentity(id))); w.closePane(id); } },
  sideways: (n) => workspace.order().length && w.focusBeside(any(workspace.order(), n)),
  touch: (n) => w.shownPanes() && w.focusPane(any(w.shownPanes().split(' '), n)),
  mosaic: (n) => w.switchWorkspace(n % 3),
  full: () => workspace.mode() !== 'mobile' && workspace.order().length > 1 && w.toggleMaximize(),
  type: (n) => { const id = workspace.focused(); if (id && workspace.panes[id].content.type === 'chat') { begin(id, 'text', `words ${n}`); w.setDraft(id, `words ${n}`); } },
  attach: (n) => { const id = workspace.focused(); if (id && workspace.panes[id].content.type === 'chat') { begin(id, 'file', `file ${n}`); w.setComposerAttachments(w.draftIdentity(id), [{ id: `file ${n}`, name: 'a.txt', mime: 'text/plain', data: 'QQ==' }]); } },
  gone: (n) => { if (Object.keys(s.state.sessions).length > 1) { const id = chat(n); words = words.filter((b) => b.chat !== id); s.removeSessionLocal(id); } },
  sheet: () => lay('sheet'),
  sheetGoes: () => over().length && lift('sheet'),
  turned: (n) => turn(any(['phone', 'fold'], n)),
  // Another device closes a tile, shows another chat in it, or opens one.
  elsewhere: (n) => {
    const list = w.exportMosaics(), m = any(list, n), t = m && any(m.tiles, n);
    if (!m || words.length) return;
    if (n % 3 === 0 && t) m.tiles = m.tiles.filter((x) => x !== t);
    else if (n % 3 === 1 && t) t.session_id = chat(n);
    else m.tiles.push({ id: `other-${n}-${runs}`, session_id: chat(n) });
    w.quietly(() => w.importMosaics(list, true));
  },
  back: () => pages.press(),
};
/** What isn't done with a finger on this screen. */
const ELSE = ['gone', 'elsewhere', 'turned', 'back'];
const act = (what, n) => { if (!ELSE.includes(what)) pages.tap(); DO[what](n); };
/** What was begun and is no longer there, in whatever tile: for its chat, or for a new one. */
const lost = () => words.filter((b) => !w.draftsOf().some((box) => (JSON.parse(box)[2] ?? null) === b.chat && stands(b, box))).map((b) => `${b.value} for ${b.chat ?? 'a new chat'}`);
const does = async (...list) => { for (const [what, n] of list) { act(what, n ?? 0); await still(); } };

test('a chat that was deleted meanwhile is skipped in the same press', async () => {
  await open('phone');
  await does(['here', 0], ['here', 1], ['here', 2]);
  s.removeSessionLocal('B');
  await still();
  assert.equal(seen(), '1(1) C');
  assert.equal(await press(), '1(1) A');
  assert.equal(await press(), '1(1) new');
  assert.equal(await press(), 'left');
});

test('an entry that a closed sheet left behind doesn\'t use up a press', async () => {
  await open('fold');
  await does(['here', 0], ['list']);
  // All in the same moment: the list goes with the chat picked in it, and a sheet comes over it.
  act('pick', 3);
  await does(['sheet'], ['sheetGoes'], ['close']);
  assert.equal(seen(), '1(1) new', 'the start page');
  assert.equal(await press(), '1(1) D');
  assert.equal(await press(), '1(1) A');
  assert.equal(await press(), '1(1) new', 'the tile that is back goes on to what it showed before');
  assert.equal(await press(), 'left');
});

test('on a phone\'s start page Back leaves the app at once, also after a chat was closed there', async () => {
  await open('phone');
  assert.equal(await press(), 'left');
  await open('phone');
  await does(['open', 0], ['close']);
  assert.equal(seen(), '1(1) new');
  assert.equal(await press(), 'left');
});

test('on a phone a chat picked in the list leads back to the list and from there out of the app, never to the chat before', async () => {
  await open('phone');
  await does(['list'], ['pick', 0], ['list'], ['pick', 1]);
  assert.equal(seen(), '1(1) B');
  assert.equal(await press(), '1(1) B / list ');
  assert.equal(await press(), 'left');
  // Reached from another chat it leads back to that one, and that to the list.
  await open('phone');
  await does(['list', 1], ['open', 0], ['open', 1], ['open', 2]);
  assert.equal(await press(), '1(1) B');
  assert.equal(await press(), '1(1) A');
  assert.equal(await press(), '1(1) A / list word', 'with the search it was picked in');
  // From there the same chat again, by its row or by closing the list: it still came from the list.
  await does(['pick', 0]);
  assert.equal(seen(), '1(1) A');
  assert.equal(await press(), '1(1) A / list word');
  pages.tap();
  ui.setDrawerOpen(false);
  await still();
  assert.equal(await press(), '1(1) A / list word');
  assert.equal(await press(), 'left');
  // The list opened over a chat and left again is a step of its own.
  await open('phone');
  await does(['list'], ['pick', 0], ['list']);
  assert.equal(await press(), '1(1) A');
  assert.equal(await press(), '1(1) A / list ');
  assert.equal(await press(), 'left');
  // A chat closed there: the start page came from the list as well.
  await open('phone');
  await does(['list'], ['pick', 0], ['close']);
  assert.equal(await press(), '1(1) new / list ');
  assert.equal(await press(), 'left');
});

test('on a phone a new chat goes back to the chat before until something is sent in it, then to the list', async () => {
  await open('phone');
  await does(['list'], ['pick', 0], ['new']);
  assert.equal(seen(), '1(1) new');
  assert.equal(await press(), '1(1) A');
  await does(['new']);
  const id = workspace.focused();
  w.quietly(() => w.setPaneContent(id, { type: 'chat', sessionId: 'H' }));
  await still();
  assert.equal(await press(), '1(1) H / list ');
  assert.equal(await press(), 'left');
  // One stood there before: a new chat in the place of another chat is a step all the same.
  for (const kind of ['phone', 'fold', 'computer']) {
    await open(kind);
    await does(['open', 0], ['new']);
    assert.equal(seen(), '1(1) new', kind);
    assert.equal(await press(), '1(1) A', kind);
    assert.equal(await press(), '1(1) new', kind);
    assert.equal(await press(), 'left', kind);
  }
});

test('a file or a note that a chat opened is left with one press, wherever one has read to in it', async () => {
  for (const kind of ['phone', 'fold']) {
    await open(kind);
    await does(['here', 0]);
    pages.tap();
    const file = w.openPane({ type: 'file', file: { name: 'a.txt', text: 'words' } });
    await still();
    for (const line of [40, 90, 200]) { w.keepPlace(file, { line }); await still(); }
    assert.equal(workspace.focused(), file);
    assert.equal(await press(), '1(1) A');
    assert.equal(await press(), '1(1) new');
    assert.equal(await press(), 'left');
  }
});

/** The tiles of a computer whose chats have this much room: what they show and how large they are. */
const room = async (width, height, ...list) => {
  await open('computer');
  workspace.setAreaSize({ w: width, h: height });
  await does(...list);
};
const sizes = () => [...workspace.geometry().panes].map(([id, r]) => { const { w: aw, h: ah } = workspace.areaSize(); return `${shows(id)} ${Math.round(r.w * aw)}x${Math.round(r.h * ah)}`; });

test('a press opens a chat beside the others only where all of them keep their room, else in the place of the one looked at', async () => {
  // A laptop: one chat after the other, each over the whole width. Back and "Reopen closed tile" bring back what gave way.
  await room(1276, 816, ['open', 0], ['open', 1]);
  assert.deepEqual(sizes(), ['B 1276x816']);
  assert.equal(await press(), '1(1) A');
  await does(['open', 1]);
  reopenTile();
  await still();
  assert.deepEqual(sizes(), ['A 1276x816']);
  await does(['new']);
  assert.deepEqual(sizes(), ['new 1276x816']);
  // Two there on purpose stay two: the one looked at gives way.
  await does(['open', 1], ['beside', 2], ['open', 3]);
  assert.deepEqual(sizes(), ['B 638x816', 'D 638x816']);
  await does(['touch', 0], ['new']);
  assert.deepEqual(sizes(), ['new 638x816', 'D 638x816']);
  // One of them over the whole screen: that one gives way, and it stays over the whole screen.
  await does(['full'], ['open', 4]);
  assert.equal(workspace.maximized(), workspace.focused());
  assert.equal(shows(workspace.focused()), 'E');
  // 900 px for each of two, 640 by 440 for each of more.
  await room(1798, 1000, ['open', 0], ['open', 1]);
  assert.deepEqual(sizes(), ['B 1798x1000']);
  await room(1800, 1000, ['open', 0], ['open', 1]);
  assert.deepEqual(sizes(), ['A 900x1000', 'B 900x1000']);
  await does(['open', 2]);
  assert.deepEqual(sizes(), ['A 900x1000', 'B 900x500', 'C 900x500']);
  await does(['open', 3], ['open', 4]);
  assert.deepEqual(sizes(), ['A 900x500', 'E 900x500', 'B 900x500', 'C 900x500'], 'four have it, a fifth would not');
  await room(1800, 860, ['open', 0], ['open', 1], ['open', 2]);
  assert.deepEqual(sizes(), ['A 900x860', 'C 900x860']);
  // One that is small already and stays as it is doesn't count.
  await room(2600, 1000, ['open', 0], ['open', 1]);
  w.resizeFocused('right');
  for (let k = 0; k < 12; k++) w.resizeFocused('left');
  await still();
  const small = sizes();
  await does(['touch', 0], ['open', 2]);
  assert.equal(sizes().length, 3, [small, sizes()].join(' then '));
});

test('on a very wide screen a press opens beside, as it always did, up to nine', async () => {
  await room(4854, 1392, ...Array.from({ length: 7 }, (_, n) => ['open', n]));
  assert.deepEqual(sizes().map((x) => x.split(' ')[1]), Array(7).fill('693x1392'));
  await does(['open', 7]);
  assert.deepEqual(sizes().map((x) => x.split(' ')[1]), Array(8).fill('607x1392'));
  await does(['new']);
  assert.equal(workspace.order().length, 9);
  await does(['full'], ['new']);
  assert.equal(workspace.order().length, 9);
});

test('no mosaic is empty: closing the last tile or going to a new one shows the start page, and it is gone when one leaves', async () => {
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    await does(['open', 0], ['close']);
    assert.equal(seen(), '1(1) new', kind);
    assert.deepEqual(w.exportMosaics(), [], 'no other device hears of it');
    await does(['mosaic', 2]);
    assert.equal(seen(), '3(1) new', kind);
    await does(['mosaic', 0], ['open', 1]);
    assert.equal(seen(), '1(1) B');
    assert.equal(workspace.orderOf(2).length, 0);
    // Another device changes something elsewhere: who is on a start page stays there, in the same message box.
    await does(['mosaic', 2]);
    const start = workspace.focused();
    w.quietly(() => w.importMosaics([...w.exportMosaics(), { id: '5', name: 'Mosaic 5', layout: 'dwindle', tiles: [{ id: `t-${runs}`, session_id: 'C' }] }], true));
    await still();
    assert.equal(workspace.focused(), start, kind);
    assert.equal(seen(), '3(1) new', kind);
  }
});

test('what is half written for a chat stays with it: closed, or another one in its place, the next tile that shows it has the words', async () => {
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    await does(['open', 0], ['type', 5], ['attach', 6], ['close']);
    assert.ok(w.hasDraft('A'), 'the list says "Draft"');
    await does(['open', 1]);
    assert.equal(seen(), '1(1) B');
    await does(['open', 0]);
    assert.equal(seen(), '1(1) A: words 5: file 6', kind);
    // It gave way, and is opened in another tile: there they are, and only there.
    await does(['open', 2], ['beside', 0]);
    assert.equal(shows(workspace.focused()), 'A: words 5: file 6', kind);
    assert.equal(w.draftsOf().length, 1);
    // Closed and brought back they are there once.
    w.closePane(workspace.focused());
    await still();
    reopenTile();
    await still();
    assert.equal(shows(workspace.focused()), 'A: words 5: file 6', kind);
    assert.equal(w.draftsOf().length, 1);
    // A tile where other words are begun for the chat keeps its own.
    await does(['beside', 3]);
    const other = workspace.focused();
    w.setPaneContent(other, { type: 'chat', sessionId: 'A' });
    w.setDraft(other, 'others');
    await still();
    w.closePane(workspace.order().find((id) => id !== other && shows(id).startsWith('A')));
    await still();
    assert.equal(shows(other), 'A: others');
    assert.ok(w.draftsOf().some((box) => w.getDraft('', box) === 'words 5'), 'and the first ones are not gone');
    // Deleted, a chat takes them with it.
    s.removeSessionLocal('A');
    await still();
    assert.deepEqual(w.draftsOf(), []);
  }
});

test('what is begun in a new chat waits for the next one when another chat takes its place, and goes with its own tile', async () => {
  await room(1276, 816, ['type', 5], ['open', 0]);
  assert.equal(seen(), '1(1) A');
  await does(['new']);
  assert.equal(seen(), '1(1) new: words 5');
  await does(['new']);
  assert.equal(seen(), '1(1) new: words 5', 'pressed again it is still that one');
  await does(['open', 0], ['close']);
  assert.equal(seen(), '1(1) new: words 5', 'the tile they were written in is gone, they are not');
  await does(['close']);
  assert.equal(seen(), '1(1) new');
  // The app opened anew has them all the same.
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    await does(['type', 5], ['open', 0], ['type', 6], ['close']);
    w.loadWorkspace(`server-${runs}`);
    await still();
    assert.equal(seen(), '1(1) new: words 5', kind);
    await does(['open', 0]);
    assert.equal(seen(), '1(1) A: words 6', kind);
  }
  // A private chat's words are never anywhere else.
  await room(1276, 816, ['open', 0]);
  const id = workspace.focused();
  w.setPaneContent(id, { type: 'chat', sessionId: null, draft: { private: true } });
  w.setDraft(id, 'nobody sees this');
  await still();
  await does(['open', 1], ['new']);
  assert.equal(seen(), '1(1) new');
  w.closePane(id);
  await still();
  assert.deepEqual(w.draftsOf(), []);
});

test('what stands on the screen already is nowhere to go back to', async () => {
  await open('fold');
  await does(['here', 0], ['beside', 1], ['here', 2], ['beside', 3], ['type', 1]);
  assert.equal(seen(), '1(3) C+D: words 1');
  // The tile with words in it stays, and the chat it was opened from is right beside it: on to the step before that.
  assert.equal(await press(), '1(3) B+D: words 1');
});

test('from one empty new chat to another is no step: nothing would change', async () => {
  await open('phone');
  await does(['here', 0], ['beside', 1], ['freshHere'], ['pick', 0], ['beside', 2], ['fresh'], ['beside', 0]);
  assert.equal(seen(), '1(4) A');
  // Another device closes the tiles with chats in them, two new ones are left.
  w.quietly(() => w.importMosaics(w.exportMosaics().map((m) => ({ ...m, tiles: m.tiles.filter((t) => !t.session_id) })), true));
  await still();
  assert.equal(seen(), '1(2) new');
  assert.equal(await press(), '1(1) C');
});

test('a tile goes back with nothing begun in it, in no chat it has shown', async () => {
  await open('phone');
  await does(['here', 0], ['beside', 1], ['here', 2], ['type', 7]);
  assert.equal(seen(), '1(2) C: words 7');
  assert.equal(await press(), '1(2) B');
  assert.equal(await press(), '1(2) A', 'the chat before, and the tile with the words stays');
  assert.deepEqual(lost(), []);
});

test('a closed tile comes back with the words begun in it, a new chat too', async () => {
  await open('phone');
  await does(['here', 0], ['beside', 1], ['type', 5], ['attach', 6], ['close', 1]);
  assert.equal(seen(), '1(1) A');
  assert.equal(await press(), '1(2) B: words 5: file 6');
  await open('phone');
  await does(['type', 7], ['close']);
  assert.equal(seen(), '1(1) new');
  assert.equal(await press(), '1(1) new: words 7');
  assert.equal(await press(), 'left');
  // Taken from the command palette it takes the place of a phone's start page as well.
  await open('phone');
  await does(['here', 0], ['type', 8], ['close']);
  assert.equal(seen(), '1(1) new');
  reopenTile();
  await still();
  assert.equal(seen(), '1(1) A: words 8');
});

test('two quick presses count as two, and a page that opens where the menu closes needs no tap of its own', async () => {
  await open('phone');
  await does(['here', 0], ['here', 1], ['here', 2]);
  pages.press();
  pages.press();
  await still();
  assert.equal(seen(), '1(1) A');
  // The menu closes with the tap, what was tapped comes when it has loaded: the page before is still the app's own.
  await open('phone');
  await does(['list']);
  ui.setDrawerOpen(false);
  await new Promise((r) => setImmediate(r));
  mock.timers.tick(200);
  lay('page');
  await still();
  assert.equal(await press(), '1(1) new', 'the page closes');
  assert.equal(await press(), 'left');
});

test('what only goes a level up stays open, and what Back itself opens has no page of its own: the next press never leaves the app', async () => {
  // Settings on a phone: from a section to the list of sections, from there to the chat.
  await open('phone');
  let where = 'section';
  pages.tap();
  useBackToClose(() => { const up = where === 'section'; where = up ? 'list' : 'chat'; return up; });
  await still();
  const its = pages.list[1];
  await press();
  assert.deepEqual([where, pages.at, pages.list[1] === its], ['list', 1, true], 'back on the page there was, none is made');
  assert.equal(await press(), '1(1) new');
  assert.equal(where, 'chat');
  assert.equal(await press(), 'left');
  // The memory editor with words nobody saved: Back asks first. Its question comes without a tap.
  await open('phone');
  pages.tap();
  const off = useBackToClose(() => { lay('question'); return true; });
  await still();
  for (let k = 0; k < 3; k++) {
    assert.equal(await press(), '1(1) new / question');
    assert.equal(await press(), '1(1) new', 'the question closes, the editor stays');
  }
  pages.tap();
  off();
  await still();
  assert.equal(await press(), 'left');
});

test('what opens by itself gets its page with the next tap, and takes none from what is open under it', async () => {
  await open('phone');
  await does(['here', 0]);
  for (let k = 0; k < 12; k++) await still(); // (long ago)
  lay('notice');
  await still();
  assert.equal(pages.at, 1, 'no page without a tap');
  assert.equal(await press(), '1(1) A', 'the notice closes');
  assert.equal(await press(), '1(1) new');
  await open('phone');
  for (let k = 0; k < 12; k++) await still();
  lay('notice');
  await still();
  pages.tap();
  await still();
  assert.equal(await press(), '1(1) new');
  assert.equal(await press(), 'left');
});

test('whatever was done, one press closes or undoes something, leaves the app only when nothing is open, and loses no word', async () => {
  for (let run = 0; run < 360; run++) {
    // The same row of numbers each time (mulberry32), so a failure can be done again.
    let a = run;
    const chance = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const kind = Object.keys(SCREENS)[run % 3], did = [kind];
    // (What was deleted in one run doesn't come back in the next.)
    await open(kind, [...'ABCDEFGH'].map((c) => c + run));
    words = [];
    for (let k = 4 + chance() * 12; k > 0 && !pages.left; k--) {
      const what = any(Object.keys(DO), Math.floor(chance() * 1000)), n = Math.floor(chance() * 1000);
      act(what, n);
      // Now and then the next thing comes at once: before the browser has gone where it was sent.
      const waits = chance() < 0.85;
      await (waits ? still() : null);
      did.push(`${what} ${n}${waits ? '' : '!'}: ${seen()}`);
    }
    await still();
    assert.deepEqual(lost(), [], `run ${run}, what was begun is still there\n${did.join('\n')}`);
    // One tap anywhere, and from there back and back.
    pages.tap();
    for (let k = 0, was = seen(); !pages.left; k++) {
      const open = openLayers().length, now = await press();
      did.push(`Back: ${now}`);
      assert.ok(now !== was && (now === 'left') === !open && k < 40 && !lost().length, `run ${run}, ${open} to close\n${did.join('\n')}\n${lost()}`);
      was = now;
    }
  }
});

test('a browser tab that was open through an update leaves the older version\'s pages, and no website before it opens', async () => {
  // (That one numbered its pages differently, and higher than there were any.)
  Object.assign(pages, begun(), { list: [{ state: null, other: true }, { state: null }, { state: { tesseraOverlay: 3 } }, { state: { tesseraOverlay: 7 } }], at: 3 });
  bus = new EventTarget();
  await import(`${src}components/primitives.tsx?again`);
  for (let k = 0; k < 4; k++) await still();
  assert.equal(pages.at, 1);
});
