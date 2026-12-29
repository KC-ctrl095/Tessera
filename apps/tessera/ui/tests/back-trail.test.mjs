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
  // A press on a chat (the list, a link, a notice): a tile of its own.
  open: (n) => w.openSession(chat(n)),
  list: (n) => { ui.setDrawerOpen(true); ui.drawerSearch.now = n % 2 ? 'word' : ''; },
  // A chat picked where the list is open, and the list goes with it.
  pick: (n) => { if (workspace.mode() !== 'tile') ui.setDrawerOpen(true); DO.open(n); },
  fresh: () => w.newChat({ beside: true }),
  new: () => w.newChat(),
  freshHere: () => w.newChat({ here: true }),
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
  // All in the same moment: the list goes with the chat picked in it (for the tile one looks at), and a sheet comes over it.
  act('here', 3);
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
  assert.equal(seen(), '1(2) B');
  assert.equal(await press(), '1(2) B / list ');
  assert.equal(await press(), 'left');
  // Reached from another chat it leads back to that one, and that to the list.
  await open('phone');
  await does(['list', 1], ['open', 0], ['open', 1], ['open', 2]);
  assert.equal(await press(), '1(2) B');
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
  assert.equal(seen(), '1(2) new');
  assert.equal(await press(), '1(1) A');
  await does(['new']);
  const id = workspace.focused();
  w.quietly(() => w.setPaneContent(id, { type: 'chat', sessionId: 'H' }));
  await still();
  assert.equal(await press(), '1(2) H / list ');
  assert.equal(await press(), 'left');
  // One stood there before: a new chat in the place of another chat is a step all the same.
  for (const kind of ['phone', 'fold', 'computer']) {
    await open(kind);
    await does(['open', 0], ['freshHere']);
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

test('so is a page an agent shows, in whatever tile it came: what was opened last goes, never the chat it stands beside', async () => {
  for (const kind of ['phone', 'fold', 'computer']) {
    await open(kind);
    s.setState('boards', 'page', { id: 'page', session_id: 'A', title: 'The shelf', content: { type: 'html', html: '<p>' }, updated_at: 1 });
    await does(['here', 0]);
    pages.tap();
    const tile = w.openBoard('page');
    await still();
    assert.deepEqual([workspace.focused(), workspace.order().length], [tile, 2], kind);
    assert.equal(await press(), '1(1) A', kind);
    assert.equal(await press(), '1(1) new', kind);
    assert.equal(await press(), 'left', kind);
  }
  // Also where no more tiles have room beside each other.
  await room(1276, 816, ...chats(0, 4));
  s.setState('boards', 'page', { id: 'page', session_id: 'A', title: 'The shelf', content: { type: 'html', html: '<p>' }, updated_at: 1 });
  pages.tap();
  w.openBoard('page');
  await still();
  assert.equal(workspace.order().length, 5);
  await press();
  assert.equal(has(), 'ABCD');
});

/** The tiles of a computer whose chats have this much room: what they show and how large they are. */
const room = async (width, height, ...list) => {
  await open('computer', 'ABCDEFGHIJKLMN');
  workspace.setAreaSize({ w: width, h: height });
  await does(...list);
};
const sizes = () => [...workspace.geometry().panes].map(([id, r]) => { const { w: aw, h: ah } = workspace.areaSize(); return `${shows(id)} ${Math.round(r.w * aw)}x${Math.round(r.h * ah)}`; }).sort();
const chats = (from, to) => Array.from({ length: to - from }, (_, k) => ['open', from + k]);
const tileOf = (name) => workspace.order().find((id) => shows(id).startsWith(name));
/** Every chat of the mosaic, whether it is in view or not. */
const has = () => workspace.order().map((id) => shows(id)[0]).sort().join('');

test('a press never takes the place of what stands there: beside the others while each can be read, else alone in front of them', async () => {
  // A tablet with the list beside its chats (1316 x 822).
  await room(1036, 770, ...chats(0, 2));
  assert.deepEqual(sizes(), ['A 518x770', 'B 518x770']);
  await does(...chats(2, 4));
  assert.deepEqual(sizes(), ['A 518x385', 'B 518x385', 'C 518x385', 'D 518x385']);
  assert.equal(workspace.maximized(), null);
  const four = seen();
  await does(['open', 4]);
  assert.equal(seen(), '1(5) E', 'a fifth would leave them too small: it is added all the same and stands alone in front');
  assert.equal(has(), 'ABCDE');
  // Back takes it away again, and the four stand as they did.
  assert.equal(await press(), four);
  // To another one by its mark: that one is in front, and what is pressed next comes up the same way.
  await does(['open', 4]);
  w.focusBeside(tileOf('B'));
  await still();
  assert.equal(seen(), '1(5) B');
  await does(['open', 5]);
  assert.equal(seen(), '1(6) F');
  assert.equal(has(), 'ABCDEF');
  // Closed, the one before it is there again as it was. Its header pressed twice, all five stand side by side.
  await does(['close', workspace.order().indexOf(tileOf('F'))]);
  assert.equal(seen(), '1(5) B');
  assert.equal(has(), 'ABCDE');
  await does(['full']);
  assert.equal(workspace.maximized(), null);
  // A chat that is there already comes to the front, no second tile.
  await does(['full'], ['open', 0]);
  assert.equal(seen(), '1(5) A');
  // The same tablet with Android's own bars above and below the app, two laptops and two larger screens.
  for (const [width, height, side] of [[1052, 688, 4], [1176, 852, 4], [1272, 816, 6], [1656, 980, 8], [1656, 1032, 9], [4856, 1392, 9]]) {
    await room(width, height, ...chats(0, side));
    assert.equal(workspace.maximized(), null, `${side} at ${width}`);
    assert.equal(workspace.order().length, side);
    if (side < 9) await does(['open', side]);
    assert.equal(!!workspace.maximized(), side < 9, `one more at ${width}`);
    assert.equal(has().length, Math.min(9, side + 1));
  }
});

test('one that is small already and stays as it is does not keep a press from opening beside the others', async () => {
  await room(1656, 1032, ...chats(0, 2));
  w.resizeFocused('right');
  for (let k = 0; k < 12; k++) w.resizeFocused('left');
  await still();
  const small = sizes();
  w.focusPane(workspace.order()[small[0].split('x')[0] < small[1].split('x')[0] ? 1 : 0]);
  await does(['open', 2]);
  assert.equal(workspace.maximized(), null, [small, sizes()].join(' then '));
  assert.equal(has(), 'ABC');
});

test('nothing said about where, a press has a tile of its own; a new chat, a private one and a link too', async () => {
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    // The start page nobody has used is used, by whatever is opened.
    pages.tap();
    const file = w.openBeside({ type: 'file', file: { name: 'a.txt', text: 'words' } }, workspace.focused());
    await still();
    assert.deepEqual(workspace.order(), [file], kind);
    await open(kind);
    await does(['open', 0]);
    assert.equal(has(), 'A', kind);
    pages.tap();
    w.openSession('B');
    await still();
    assert.equal(has(), 'AB', kind);
    pages.tap();
    w.newChat();
    await still();
    assert.equal(has(), 'ABn', kind);
    // (One nobody has used yet: that one is used.)
    pages.tap();
    w.newChat();
    w.openSession('C');
    await still();
    assert.equal(has(), 'ABC', kind);
    // (Its first message is on its way: somebody uses that one.)
    pages.tap();
    w.newChat();
    const id = workspace.focused();
    s.setState('starting', 'new:1', { info: { id: 'new:1' }, pending: [], start: { paneId: id, revision: w.paneReplacement(workspace.panes[id]), draft: {} } });
    w.openSession('D');
    await still();
    s.setState('starting', 'new:1', undefined);
    assert.equal(has(), 'ABCDn', kind);
  }
});

test('a chat dropped on another tile than the one in use: what stood there comes back, and the one beside it stays', async () => {
  for (const on of ['A', 'B', 'C']) {
    await room(1276, 816, ...chats(0, 1), ['open', 2], ['open', 3]);
    if (!tileOf(on)) continue;
    const before = seen();
    pages.tap();
    w.openSession('E', { pane: tileOf(on), zone: 'center' });
    await still();
    assert.equal(has(), [...'ACDE'].filter((x) => x !== on).join(''));
    assert.equal(await press(), before, on);
    assert.equal(has(), 'ACD', on);
  }
  // With words begun in it, too. And one dropped on a file that is read: the file comes back.
  await room(1276, 816, ['open', 0], ['type', 4], ['open', 2]);
  pages.tap();
  w.openSession('E', { pane: tileOf('A'), zone: 'center' });
  await still();
  assert.equal(await press(), '1(2) A: words 4+C');
  assert.deepEqual(lost(), []);
});

test('into the tile one looks at only when that is asked for, and what stood there comes back', async () => {
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    await does(['open', 0], ['open', 1]);
    pages.tap();
    w.openSession('C', { here: true });
    await still();
    assert.equal(has(), 'AC', kind);
    reopenTile();
    await still();
    assert.equal(has(), 'AB', kind);
  }
});

test('beside on purpose they stand side by side however small they get, and one side by side on purpose is never in front', async () => {
  await room(1036, 770, ...chats(0, 4), ['beside', 4]);
  assert.equal(workspace.maximized(), null);
  assert.equal(has(), 'ABCDE');
  await does(['open', 5]);
  assert.equal(seen(), '1(6) F');
  await does(['fresh']);
  assert.equal(workspace.maximized(), null);
  assert.equal(workspace.order().length, 7);
  // One behind the other they need no room: the tab in front is the one.
  await room(1036, 770, ['open', 0]);
  w.setLayoutKind('monocle');
  await does(...chats(1, 6));
  assert.equal(workspace.maximized(), null);
  assert.equal(workspace.focused(), tileOf('F'));
  // Columns of somebody's own: two can be read, a third would leave each 345 px.
  await room(1036, 770, ['open', 0]);
  w.setLayoutKind('columns');
  await does(['open', 1]);
  assert.deepEqual(sizes(), ['A 518x770', 'B 518x770']);
  await does(['open', 2]);
  assert.equal(seen(), '1(3) C');
});

test('the one in front goes: the one before it comes up the same way, and the others side by side when they stood so or can be read so', async () => {
  const shut = async () => { pages.tap(); w.closePane(workspace.focused()); await still(); return seen(); };
  await room(1036, 770, ...chats(0, 8));
  assert.equal(seen(), '1(8) H');
  assert.equal(await shut(), '1(7) G');
  assert.equal(await shut(), '1(6) F');
  // Gone to another one sideways: from there it is the one that was looked at before.
  w.focusBeside(tileOf('B'));
  await still();
  assert.equal(seen(), '1(6) B');
  assert.equal(await shut(), '1(5) F');
  assert.equal((await shut(), workspace.maximized()), null, 'these four can be read side by side');
  assert.equal(has(), 'ACDE');
  // The four that stood there before are back as they were, and with them what was small on purpose.
  await room(1036, 770, ...chats(0, 4), ['beside', 4], ['open', 5]);
  assert.equal(seen(), '1(6) F');
  assert.equal((await shut(), workspace.maximized()), null);
  assert.equal(has(), 'ABCDE');
  // To another mosaic instead: the same here, and there it isn't a small one among small ones.
  await room(1036, 770, ...chats(0, 7), ['mosaic', 1], ...chats(7, 13), ['mosaic', 0]);
  assert.equal(seen(), '1(7) G');
  w.moveToWorkspace(workspace.focused(), 1, false);
  await still();
  assert.equal(seen(), '1(6) F');
  await does(['mosaic', 1]);
  assert.equal(seen(), '2(7) G');
  // Another device closes it.
  const list = w.exportMosaics();
  w.quietly(() => w.importMosaics(list.map((m) => ({ ...m, tiles: m.tiles.filter((t) => t.session_id !== 'G') })), true));
  await still();
  assert.equal(seen(), '2(6) M');
  // The app opened anew.
  await room(1036, 770, ...chats(0, 8));
  w.loadWorkspace(`server-${runs}`);
  await still();
  workspace.setAreaSize({ w: 1036, h: 770 });
  assert.equal(seen(), '1(8) H');
  assert.match(await shut(), /^1\(7\) [A-G]$/);
});

test('a tile that something was written in stays: Back leads from it to the chat one came from, and nothing beside it is closed', async () => {
  const at = () => shows(workspace.focused())[0], where = () => `${seen()} at ${at()}`;
  // Sent, the chat has changed since it was opened.
  const write = { begun: () => does(['type', 1]), sent: async (id) => { s.setState('sessions', id, 'info', 'updated_at', 99); await still(); } };
  for (const [how, it] of Object.entries(write)) {
    await room(1036, 770, ...chats(0, 3));
    await it('C');
    await press();
    assert.deepEqual([has(), at(), workspace.maximized()], ['ABC', 'B', null], `${how}: to the second, and all three are there`);
    await press();
    assert.deepEqual([has(), at()], ['AC', 'A'], `${how}: nothing was written in the second, so it goes, and I am in the first`);
    // The fifth stood alone in front of four. With it they can't be read side by side: the one I came from is in front.
    await room(1036, 770, ...chats(0, 5));
    await it('E');
    assert.equal(await press(), '1(5) D', how);
    assert.match(await press(), /^1\(4\) .+\+.+\+.+\+.+$/, `${how}: the fourth gone, four can`);
    assert.deepEqual([has(), at()], ['ABCE', 'C']);
  }
  // Gone to another one by hand, there is nothing to lead back from.
  await room(1036, 770, ...chats(0, 2), ['type', 1]);
  w.focusBeside(tileOf('A'));
  await still();
  const was = where();
  await press();
  assert.notEqual(where(), was, 'a press does something all the same');
  assert.equal(has().includes('B'), true, 'and never closes the one with words in it');
});

test('a closed tile opened again stands in front as the one before it did, and Back leads to that one', async () => {
  await room(1272, 816, ...chats(0, 7));
  assert.equal(seen(), '1(7) G');
  await does(['close', workspace.order().indexOf(tileOf('G'))], ['open', 7]);
  assert.equal(seen(), '1(7) H');
  pages.tap();
  await reopenTile();
  await still();
  assert.equal(seen(), '1(8) G');
  assert.equal(await press(), '1(7) H');
});

test('one over the whole screen on purpose: what is pressed comes up the same way, and Back leads to it as it was', async () => {
  await room(1656, 1032, ...chats(0, 3), ['full']);
  assert.equal(seen(), '1(3) C');
  await does(['open', 3]);
  assert.equal(seen(), '1(4) D');
  assert.equal(await press(), '1(3) C');
  assert.match(await press(), /^1\(3\) .\+.\+.$/, 'then side by side again');
});

test('a phone gives each a page of its own right after the one that was looked at, an unfolded one shows both', async () => {
  const order = () => workspace.order().map((id) => shows(id)[0]).join('');
  for (const [kind, two] of [['phone', false], ['fold', true]]) {
    await open(kind);
    await does(...chats(0, 3));
    assert.equal(order(), 'ABC', kind);
    assert.equal(seen(), two ? '1(3) B+C' : '1(3) C');
    await does(['sideways', 0], ['open', 3]);
    assert.equal(order(), 'ADBC', kind);
    assert.equal(seen(), two ? '1(4) A+D' : '1(4) D');
    // The right one of the two on the screen: it moves over, and the new one is beside it.
    await does(['touch', 1], ['open', 4]);
    assert.equal(seen(), two ? '1(5) D+E' : '1(5) E');
  }
  // From the list of a phone: Back leads to the list and out, and the page before is still there.
  await open('phone');
  await does(['list'], ['pick', 0], ['list'], ['pick', 1]);
  assert.equal(order(), 'AB');
  assert.equal(await press(), '1(2) B / list ');
  assert.equal(await press(), 'left');
});

test('where nine stand, the one looked at the longest ago gives way: never a private one, nor one with something begun in it', async () => {
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind, 'ABCDEFGHIJKLMN');
    await does(['open', 0], ['type', 5], ['open', 1], ['open', 2], ['attach', 6], ...chats(3, 9));
    s.setState('sessions', 'B', 'info', 'private', true);
    w.focusPane(tileOf('D'));
    w.focusPane(tileOf('I'));
    await still();
    assert.equal(has(), 'ABCDEFGHI', kind);
    await does(['open', 9]);
    assert.equal(has(), 'ABCDFGHIJ', `${kind}: E, not the one in front, nor what is begun or private`);
    if (kind !== 'computer') assert.equal(workspace.order().indexOf(tileOf('J')) - workspace.order().indexOf(tileOf('I')), 1, `${kind}: right beside the one looked at`);
    assert.deepEqual(lost(), []);
    // It comes back, and the next one goes.
    reopenTile();
    await still();
    assert.equal(has(), 'ABCDEGHIJ', kind);
    // A new chat nobody has used goes before any other, and Back brings back what made room for it.
    const nine = seen();
    await does(['new']);
    assert.equal(has(), 'ABCDEHIJn', kind);
    assert.equal(await press(), nine, kind);
    assert.equal(has(), 'ABCDEGHIJ', kind);
    await does(['new'], ['sideways', 0]);
    reopenTile();
    await still();
    assert.equal(has(), 'ABCDEGHIJ', kind);
    // The app closed and opened again knows it as well.
    const mine = `server-${runs}`;
    w.focusPane(tileOf('G'));
    await still();
    w.loadWorkspace(`${mine}-other`);
    await still();
    w.loadWorkspace(mine);
    await still();
    assert.equal(has(), 'ABCDEGHIJ', kind);
    await does(['open', 10]);
    assert.equal(has(), 'ABCDEGIJK', `${kind}: H, after the app was opened anew`);
    s.setState('sessions', 'B', 'info', 'private', false);
  }
  // Nor one that waits for the person, nor the one it is put beside.
  await open('computer', 'ABCDEFGHIJKLMN');
  await does(...chats(0, 9));
  s.setState('sessions', 'A', 'info', 'now', { needs: [{ what: 'Run a command', since: 1 }] });
  w.openSession('J', { pane: tileOf('B'), zone: 'right' });
  await still();
  assert.equal(has(), 'ABDEFGHIJ', 'C, not A and B, which were looked at longer ago');
  // Nobody may go: one more stands there then.
  await open('phone', 'ABCDEFGHIJKLMN');
  for (let n = 0; n < 9; n++) await does(['open', n], ['type', n]);
  await does(['open', 9]);
  assert.equal(has(), 'ABCDEFGHIJ');
  assert.deepEqual(lost(), []);
  // (That one is the next to go, not a word of the others.)
  await does(['open', 10], ['open', 11]);
  assert.equal(has(), 'ABCDEFGHIKL');
});

test('another device has every tile, and nothing of it stands in front there', async () => {
  await room(1036, 770, ...chats(2, 9));
  assert.equal(seen(), '1(7) I');
  const shared = JSON.parse(JSON.stringify(w.exportMosaics()));
  assert.equal(shared[0].tiles.length, 7);
  assert.ok(!JSON.stringify(shared).includes('max'), 'who stands in front is not told to anybody');
  await room(1656, 1032);
  w.quietly(() => w.importMosaics(shared, false));
  await still();
  assert.equal(workspace.maximized(), null);
  assert.equal(has(), 'CDEFGHI');
  assert.equal(w.shownPanes().split(' ').length, 7);
});

test('a chat opened on two devices at one moment stands in the mosaic once, in the same tile on both, and who was in it still is', async () => {
  // On a tablet it is alone in front. In the layout the computer's tile for it comes first.
  const both = async (...more) => {
    await room(1036, 770, ...chats(2, 7), ...more);
    const mine = tileOf('G'), list = JSON.parse(JSON.stringify(w.exportMosaics()));
    list[0].tiles.unshift({ id: `theirs-${runs}`, session_id: 'G' });
    w.quietly(() => w.importMosaics(list, true));
    await still();
    assert.equal(has(), 'CDEFG');
    assert.equal(workspace.maximized(), tileOf('G'), 'it still stands in front');
    assert.equal(workspace.focused(), tileOf('G'));
    return tileOf('G') === mine ? 'mine' : 'theirs';
  };
  assert.equal(await both(), 'theirs');
  assert.equal(await both(['type', 5]), 'mine', 'not from under who writes in it');
  // Side by side, one more of a chat that stands there: nothing moves.
  await room(1656, 1032, ...chats(2, 6));
  const list = JSON.parse(JSON.stringify(w.exportMosaics()));
  list[0].tiles.push({ id: `theirs-${runs}`, session_id: 'D' });
  const before = [seen(), sizes(), tileOf('D')];
  w.quietly(() => w.importMosaics(list, true));
  await still();
  assert.deepEqual([seen(), sizes(), tileOf('D')], before);
});

test('what somebody opened on another device stays where they put it; what the server put up for an agent comes to its chat', async () => {
  await open('computer', 'STUV');
  await does(['open', 0], ['mosaic', 1], ['open', 1], ['mosaic', 0]);
  const at = () => [0, 1].map((i) => workspace.orderOf(i).map((id) => workspace.panes[id].content.boardId ?? shows(id)[0]).join(' '));
  for (const [id, tile, now] of [['page', `p_theirs${runs}`, ['S', 'T page']], ['plan', `01m${runs}`, ['S plan', 'T page']]]) {
    s.setState('boards', id, { id, session_id: 'S', title: id, content: { type: 'html', html: '<p>' }, created_at: Date.now(), updated_at: Date.now() });
    const list = JSON.parse(JSON.stringify(w.exportMosaics()));
    list[1].tiles.push({ id: tile, board_id: id });
    w.quietly(() => w.importMosaics(list, true));
    await still();
    assert.deepEqual(at(), now, id);
  }
  for (const id of ['page', 'plan']) s.setState('boards', id, undefined);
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
    await does(['here', 0]);
    assert.equal(seen(), '1(1) A: words 5: file 6', kind);
    // It gave way, and is opened in another tile: there they are, and only there.
    await does(['here', 2], ['beside', 0]);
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
  // A press leaves it where it is.
  await room(1276, 816, ['type', 5], ['open', 0]);
  assert.equal(seen(), '1(2) new: words 5+A');
  await room(1276, 816, ['type', 5], ['here', 0]);
  assert.equal(seen(), '1(1) A');
  await does(['freshHere']);
  assert.equal(seen(), '1(1) new: words 5');
  await does(['freshHere']);
  assert.equal(seen(), '1(1) new: words 5', 'pressed again it is still that one');
  await does(['here', 0], ['close']);
  assert.equal(seen(), '1(1) new: words 5', 'the tile they were written in is gone, they are not');
  await does(['close']);
  assert.equal(seen(), '1(1) new');
  // The app opened anew has them all the same.
  for (const kind of ['computer', 'fold', 'phone']) {
    await open(kind);
    await does(['type', 5], ['here', 0], ['type', 6], ['close']);
    w.loadWorkspace(`server-${runs}`);
    await still();
    assert.equal(seen(), '1(1) new: words 5', kind);
    await does(['here', 0]);
    assert.equal(seen(), '1(1) A: words 6', kind);
  }
  // A private chat's words are never anywhere else.
  await room(1276, 816, ['open', 0]);
  const id = workspace.focused();
  w.setPaneContent(id, { type: 'chat', sessionId: null, draft: { private: true } });
  w.setDraft(id, 'nobody sees this');
  await still();
  await does(['here', 1], ['freshHere']);
  assert.equal(seen(), '1(1) new');
  w.closePane(id);
  await still();
  assert.deepEqual(w.draftsOf(), []);
});

test('what stands on the screen already is nowhere to go back to', async () => {
  await open('fold');
  await does(['here', 0], ['beside', 1], ['here', 2], ['beside', 3], ['type', 1]);
  assert.equal(seen(), '1(3) C+D: words 1');
  // The tile with words in it stays, and the chat it was opened from is right beside it: there, and then on to the step before that.
  assert.deepEqual([await press(), shows(workspace.focused())], ['1(3) C+D: words 1', 'C']);
  assert.equal(await press(), '1(3) B+D: words 1');
  // Gone there by hand, there is nothing left to do but the step before.
  await open('fold');
  await does(['here', 0], ['beside', 1], ['here', 2], ['beside', 3], ['type', 1]);
  w.focusBeside(tileOf('C'));
  await still();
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

test('a tile that was closed by hand comes back by itself: what was opened from it stays', async () => {
  for (const kind of ['fold', 'computer', 'phone']) {
    await open(kind);
    await does(['here', 0], ['beside', 1]);
    pages.tap();
    w.closePane(tileOf('A'));
    await still();
    assert.equal(seen(), '1(1) B', kind);
    await press();
    assert.equal(has(), 'AB', kind);
  }
});

test('what lies over the chats closes first, also when something was done in them from there', async () => {
  // (All open chats of a phone, as cards: one is closed there, or goes to another mosaic.)
  for (const goes of [(id) => w.closePane(id), (id) => w.moveToWorkspace(id, 1, false)]) {
    await open('phone');
    await does(['list'], ['pick', 0], ['list'], ['pick', 1], ['list'], ['pick', 2], ['sheet']);
    pages.tap();
    goes(workspace.focused());
    await still();
    assert.equal(seen(), '1(2) B / sheet');
    assert.equal(await press(), '1(2) B');
    assert.notEqual(await press(), '1(2) B', 'the step comes after that');
  }
});

test('on a phone, who closes several chats gets the last one back, and then the list', async () => {
  await open('phone');
  await does(['list'], ['pick', 0], ['list'], ['pick', 1], ['list'], ['pick', 2], ['list'], ['pick', 3]);
  assert.equal(seen(), '1(4) D');
  for (const _ of [1, 2, 3]) { pages.tap(); w.closePane(workspace.focused()); await still(); }
  assert.equal(seen(), '1(1) A');
  assert.equal(await press(), '1(2) B');
  assert.equal(await press(), '1(2) B / list ');
  assert.equal(await press(), 'left');
  // All of them: the start page came from the list.
  await open('phone');
  await does(['list'], ['pick', 0], ['list'], ['pick', 1], ['list'], ['pick', 2]);
  for (const _ of [1, 2, 3]) { pages.tap(); w.closePane(workspace.focused()); await still(); }
  assert.equal(seen(), '1(1) new');
  assert.equal(await press(), '1(1) new / list ');
  assert.equal(await press(), 'left');
  // With something begun in it the last one is no slip of the finger: it comes back.
  await open('phone');
  await does(['list'], ['pick', 0], ['type', 3]);
  pages.tap();
  w.closePane(workspace.focused());
  await still();
  assert.equal(seen(), '1(1) new');
  assert.equal(await press(), '1(1) A: words 3');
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
    const all = () => (pages.left ? 'left' : `${seen()} at ${workspace.focused()}`);
    for (let k = 0, was = all(); !pages.left; k++) {
      const open = openLayers().length, now = (await press(), all());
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
