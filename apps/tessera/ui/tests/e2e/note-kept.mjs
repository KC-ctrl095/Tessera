// What is written into a note without a connection stays on this device until the server has it: through closing the
// app, closing its tile, and a note that was only begun here. "Saved" is said only when the server has it.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const back = () => mock('/__mock/drop?for=0');
const offline = (p) => p.waitFor(`document.querySelector('.offline')`, 12000);
/** Closed and opened again: what comes next is the new page's, not the old one's on its way out. */
const reopen = async (p) => {
  await p.eval('window.__closed = true');
  await p.reload(300);
  await p.waitFor(`!window.__closed && document.querySelector('.connect-screen, ${pane}')`, 20000);
};
const head = (p) => p.eval(`document.querySelector('${pane} .note-status')?.textContent ?? ''`);
const text = (p) => p.eval(`document.querySelector('${pane} .note-ed .cm-content')?.innerText ?? ''`);
const saved = (p) => p.waitFor(`document.querySelector('${pane} .note-status')?.textContent === 'Saved'`, 20000);
/** What lies on the device, and for which note. */
const kept = (p) => p.eval(`new Promise((done) => {
  const open = indexedDB.open('tessera-notes');
  open.onupgradeneeded = () => open.transaction.abort();
  open.onerror = () => done([]);
  open.onsuccess = () => {
    const all = open.result.transaction('drafts').objectStore('drafts').getAll();
    all.onsuccess = () => { open.result.close(); done(all.result.map((k) => k.content)); };
  };
})`);

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  /** Another device's question: a connection of its own each time, because `away` cuts every one. */
  const ask = async (method, params = {}) => {
    const other = await wsClient('Laptop');
    const { result, error } = await other.rpc(method, params);
    other.close();
    return result ?? error;
  };
  const make = (title, content) => ask('save_note', { title, content });
  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await signIn(p, 'Cover screen');
  await p.eval(`Promise.all(['lib/outbox.ts', 'lib/noteDrafts.ts', 'components/notes/NoteTile.tsx', 'components/notes/NoteEditor.tsx'].map((part) => __mod(part).catch(() => {}))).then(() => 1)`);
  await sleep(600);
  const show = async (id) => {
    await p.eval(`__mod('lib/notes.ts').then((m) => void m.openNote('${id}'))`);
    await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')`, 15000);
    await sleep(200);
  };
  /** A line at the end, with real keys. */
  const line = async (words) => {
    await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')`, 15000);
    await p.eval(`document.querySelector('${pane} .note-ed .cm-content').focus()`);
    await p.key('End', 'End', 2, 35);
    await p.key('Enter', 'Enter', 0, 13);
    await p.type(words);
  };

  // ── a line written offline, and the app closed ───────────────────────────────────────────────────
  const diary = await make('Garden diary', 'March\nApril');
  await show(diary.id);
  check(await head(p) === 'Saved', 'a note the server has says so', await head(p));
  await away(60000);
  await offline(p);
  await line('Frost last night');
  await sleep(1500);
  check(await head(p) === 'Only on this device', 'without a connection the head says where the words are, not "Saving" without end', await head(p));
  check(await p.eval(`(() => { const s = document.querySelector('${pane} .note-status'); return s.scrollWidth <= s.clientWidth + 1; })()`), 'in full, also on a cover screen');
  await p.shot(`${SHOTS}/note-kept-offline.png`);
  // Another device writes elsewhere in the note meanwhile.
  await reopen(p);
  check(await p.eval(`!!document.querySelector('.connect-screen')`), 'opened again, still offline');
  await back();
  await ask('save_note', { id: diary.id, title: diary.title, content: 'March, dry\nApril', base_version: diary.version });
  await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')`, 30000);
  await saved(p);
  let there = await ask('get_note', { id: diary.id });
  check(there.content === 'March, dry\nApril\nFrost last night', 'after closing the app the line is there, beside what another device wrote', there.content);
  check((await text(p)).includes('Frost last night'), 'and in the note on the screen', await text(p));
  check(!(await p.eval(`document.querySelector('${pane} .note-bar')`)), 'nothing is asked: it is as if the app had stayed open');
  await sleep(500);
  check((await kept(p)).length === 0, 'and nothing of it is left on the device', await kept(p));

  // ── killed right after the last letter, and its tile closed ───────────────────────────────────────
  await away(60000);
  await offline(p);
  await line('Beans are up');
  await p.eval(`__mod('lib/workspace.ts').then((w) => w.closePane(w.workspace.focused()))`);
  await sleep(500);
  check((await kept(p))[0]?.includes('Beans are up'), 'its tile closed: the line is on the device', await kept(p));
  await reopen(p);
  await back();
  await p.waitFor(`document.querySelector('${pane} .composer')`, 30000);
  for (let i = 0; i < 60 && !(there = await ask('get_note', { id: diary.id })).content.includes('Beans are up'); i++) await sleep(250);
  check(there.content.endsWith('Frost last night\nBeans are up'), 'and arrives by itself, without the note being opened', there.content);

  // ── a note begun offline ─────────────────────────────────────────────────────────────────────────
  const before = (await ask('list_notes')).length;
  await away(60000);
  await offline(p);
  await p.eval(`__mod('lib/notes.ts').then((m) => void m.newNote({ beside: true }))`);
  await p.waitFor(`document.querySelector('${pane} .note-title') && document.querySelector('${pane} .note-ed .cm-content')`, 15000).catch(() => {});
  check(await p.eval(`!!document.querySelector('${pane} .note-title')`), 'a new note opens without a connection');
  await sleep(300);
  await p.click(`${pane} .note-title`);
  await p.type('Shed');
  await p.key('Enter', 'Enter', 0, 13);
  await p.type('New roof');
  await sleep(1200);
  check(await head(p) === 'Only on this device', 'it says that it is only here', await head(p));
  await p.shot(`${SHOTS}/note-kept-new.png`);
  await reopen(p);
  await back();
  await p.waitFor(`document.querySelector('${pane} .note-title')`, 30000);
  await saved(p);
  const shed = (await ask('list_notes')).filter((n) => n.title === 'Shed');
  check(shed.length === 1 && (await ask('list_notes')).length === before + 1, 'after closing the app the server has it, once', shed);
  check((await ask('get_note', { id: shed[0]?.id })).content === 'New roof', 'with its words');
  await line('and a gutter');
  await p.waitFor(`document.querySelector('${pane} .note-status')?.textContent !== 'Saved'`, 3000).catch(() => {});
  await saved(p);
  check((await ask('get_note', { id: shed[0]?.id })).content === 'New roof\nand a gutter', 'and it is written on as any other');

  // …with the app left open: the page goes on under the same hands.
  await away(60000);
  await offline(p);
  await p.eval(`__mod('lib/notes.ts').then((m) => void m.newNote({ beside: true }))`);
  await sleep(700);
  await p.click(`${pane} .note-title`);
  await p.type('Fence');
  await p.key('Enter', 'Enter', 0, 13);
  await p.type('Posts');
  await p.eval(`void (window.__page = document.querySelector('${pane} .note-ed .cm-content'))`);
  await back();
  await saved(p);
  await p.type(' and wire');
  await sleep(300);
  await saved(p);
  const fence = (await ask('list_notes')).filter((n) => n.title === 'Fence');
  check(fence.length === 1 && (await ask('get_note', { id: fence[0].id })).content === 'Posts and wire', 'left open, it is written on without a break while the server makes it', fence);
  check(await p.eval(`window.__page === document.querySelector('${pane} .note-ed .cm-content')`), 'on the same page');

  // ── deleted meanwhile, and signed out ────────────────────────────────────────────────────────────
  await away(60000);
  await offline(p);
  await line('Never mind');
  await sleep(500);
  await reopen(p);
  await back();
  await ask('delete_note', { id: fence[0].id });
  await p.waitFor(`document.querySelector('.workspace')`, 30000);
  await sleep(2500);
  check(!(await ask('list_notes')).some((n) => n.title === 'Fence') && !(await kept(p)).length, 'a note that was deleted does not come back, and its words are gone here too', await kept(p));

  await show(diary.id);
  await away(60000);
  await offline(p);
  await line('For nobody');
  await sleep(500);
  check((await kept(p)).length === 1, 'a line waits', await kept(p));
  await p.eval(`Promise.all([__mod('lib/savedServers.ts'), __mod('lib/store.ts')]).then(([a, s]) => a.removeServer(s.state.config.active))`);
  await sleep(1500);
  check(!(await kept(p)).length, 'signed out here: nothing of a note stays on the device', await kept(p));
  await back();
  check(!p.errors.filter((e) => !/WebSocket|Failed to load|ERR_/.test(e)).length, 'no page errors', p.errors.slice(0, 4));
  await p.close();
  finish();
});
