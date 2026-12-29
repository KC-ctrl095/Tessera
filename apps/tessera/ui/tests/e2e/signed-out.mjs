// A device that was signed out says so at once, shows nothing of that server any more and keeps nothing of it. Only the
// person's own words that never arrived are there once more, to be copied. A server that is away is something else.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const out = '.signed-out';
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const signOut = (name) => mock(`/__mock/sign-out?device=${encodeURIComponent(name)}`);
/** Everything this device keeps for the app: its storage, and every database. */
const kept = (p) => p.eval(`(async () => {
  const all = [JSON.stringify(localStorage)];
  for (const { name } of await indexedDB.databases()) await new Promise((done) => {
    const open = indexedDB.open(name);
    open.onerror = done;
    open.onsuccess = () => {
      const names = [...open.result.objectStoreNames];
      if (!names.length) return open.result.close(), done();
      const tx = open.result.transaction(names);
      for (const n of names) { const r = tx.objectStore(n).getAll(); r.onsuccess = () => all.push(JSON.stringify(r.result)); }
      tx.oncomplete = () => { open.result.close(); done(); };
    };
  });
  return all.join('\\n');
})()`);
const shown = (p) => p.eval('document.body.innerText');
const pictures = async (p, name) => { for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(200); await p.shot(`${SHOTS}/signed-out-${name}-${theme}.png`); } };

run(async () => {
  for (const [label, w, h, mobile] of [['cover', 344, 882, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const other = await wsClient('Laptop');
    const { result: note } = await other.rpc('save_note', { title: 'Garden diary', content: 'March' });
    const { result: list } = await other.rpc('list_sessions', { archived: false });
    const title = list.find((s) => !s.private && s.title)?.title;
    other.close();
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Lost ${label}`);
    await p.eval(`Promise.all(['lib/outbox.ts', 'lib/noteDrafts.ts', 'lib/onlyHere.ts', 'components/SignedOut.tsx', 'components/notes/NoteTile.tsx', 'components/notes/NoteEditor.tsx'].map((part) => __mod(part).catch(() => {}))).then(() => 1)`);
    await sleep(500);
    // (Begun: a new chat nobody has written in gives its place to the note.)
    await p.click('.pane.focused .composer textarea');
    await p.type('Bring');
    await p.eval(`__mod('lib/notes.ts').then((m) => void m.openNote('${note.id}'))`);
    await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-content')`, 15000);
    await sleep(500);

    // ── the server is away: nobody was signed out ─────────────────────────────────────────────────
    await away(60000);
    await p.waitFor(`document.querySelector('.offline')`, 12000);
    // The note's tile has the focus; the chat is the other one (on a phone behind it).
    const show = (kind) => p.eval(`__mod('lib/workspace.ts').then((w) => void w.focusPane(Object.keys(w.workspace.panes).find((id) => !!w.workspace.panes[id].content.noteId === ${kind === 'note'})))`);
    await show('chat');
    await p.waitFor(`document.querySelector('.pane.focused .composer textarea')`, 5000);
    await sleep(600);
    await p.click('.pane.focused .composer textarea');
    await p.type(' the ladder');
    await p.shot(`${SHOTS}/signed-out-${label}-before.png`);
    await p.click('.pane.focused .composer [aria-label="Send"]');
    await sleep(400);
    await p.click('.pane.focused .composer textarea');
    await p.type('and maybe');
    await show('note');
    await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-content')`, 5000);
    await p.eval(`document.querySelector('.pane.focused .note-ed .cm-content').focus()`);
    await p.key('End', 'End', 2, 35);
    await p.key('Enter', 'Enter', 0, 13);
    await p.type('Frost last night');
    await sleep(3000);
    check(!(await p.eval(`!!document.querySelector('${out}')`)), `${label}: a server that is away signs nobody out`);
    check((await kept(p)).includes('Bring the ladder') && (await kept(p)).includes('Frost last night'), `${label}: what is written then is kept here`);

    // ── signed out on another device meanwhile ────────────────────────────────────────────────────
    await signOut(`Lost ${label}`);
    await mock('/__mock/drop?for=0');
    await p.waitFor(`document.querySelector('${out}')`, 25000).catch(() => {});
    await p.waitFor(`document.querySelector('${out} .only-here')`, 5000).catch(() => {});
    await sleep(600);
    const says = await shown(p);
    check(says.includes('This device was signed out') && says.includes('Pair again'), `${label}: it says so, and how to come back`, says.slice(0, 300));
    check(says.includes('Bring the ladder') && says.includes('Frost last night') && says.includes('and maybe'), `${label}: the words that never arrived are there`, says);
    check(!!title && !says.includes(title) && !(await p.eval(`!!document.querySelector('.workspace, .sidebar, .composer, .note-ed')`)), `${label}: and nothing else of that server`, title);
    check(await p.eval(`document.documentElement.scrollWidth <= innerWidth`), `${label}: all of it fits the width`);
    await pictures(p, label);
    let left = await kept(p);
    check(!/tok_|"tessera\.(token|drafts|layout|workspace)/.test(left.replace(/"tessera\.drafts(\.v2)?":"\{\}"/g, '')) && !left.includes(note.id), `${label}: the way in, the tiles and what was open are gone from the device`, left.match(/.{0,80}(note_|tok_|"tessera\.(token|layout|workspace)).{0,80}/)?.[0] ?? left.slice(-1500));

    // Closed without copying: the words are still offered.
    await p.reload(500);
    await p.waitFor(`document.querySelector('${out} .only-here')`, 15000).catch(() => {});
    check((await shown(p)).includes('Frost last night'), `${label}: opened again, they are still there to copy`);
    await p.eval(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }`);
    await p.eval(`document.querySelector('${out} .only-here button').click()`);
    await sleep(200);
    const copy = await p.eval('window.__copied ?? ""');
    check(['Bring the ladder', 'and maybe', 'Garden diary', 'Frost last night'].every((x) => copy.includes(x)), `${label}: one press copies all of them`, copy);
    await p.eval(`[...document.querySelectorAll('${out} .btn')].find((b) => b.textContent === 'Pair again').click()`);
    await p.waitFor(`document.querySelector('.onboarding, .pair, input')`, 15000).catch(() => {});
    left = await kept(p);
    check(!left.includes('Bring the ladder') && !left.includes('Frost') && !left.includes('and maybe'), `${label}: then nothing of them is left`, left);
    check(!(await p.eval(`!!document.querySelector('${out}')`)) && /^Enter your code\n/.test(await shown(p)), `${label}: and the screen to pair is there`, (await shown(p)).slice(0, 200));

    // ── signed out while the app was closed, with nothing on its way ──────────────────────────────
    await signIn(p, `Closed ${label}`);
    await p.goto('about:blank', 300);
    await signOut(`Closed ${label}`);
    await p.goto(APP, 500);
    await p.waitFor(`document.querySelector('${out}')`, 25000).catch(() => {});
    await sleep(500);
    check((await shown(p)).includes('This device was signed out') && !(await p.eval(`!!document.querySelector('.only-here')`)), `${label}: signed out while it was closed, it says so when it is opened`, (await shown(p)).slice(0, 200));
    await p.shot(`${SHOTS}/signed-out-${label}-plain.png`);

    // ── and while somebody looks at it, with a sheet open ─────────────────────────────────────────
    await p.eval(`[...document.querySelectorAll('${out} .btn')].find((b) => b.textContent === 'Pair again').click()`);
    await signIn(p, `Open ${label}`);
    await p.eval(`__mod('lib/ui.ts').then((u) => void u.setSettingsTab('general'))`);
    await sleep(800);
    await signOut(`Open ${label}`);
    const from = Date.now();
    await p.waitFor(`!document.querySelector('.workspace')`, 15000).catch(() => {});
    const took = Date.now() - from;
    await p.waitFor(`document.querySelector('${out}')`, 15000).catch(() => {});
    await sleep(300);
    check(took < 4000 && !(await p.eval(`!!document.querySelector('.settings, .modal, .overlay, .workspace')`)), `${label}: signed out in front of somebody, all of it is gone in a moment`, `${took} ms`);

    // ── while a message that was sent is being changed, with another server on the device ─────────
    await p.eval(`[...document.querySelectorAll('${out} .btn')].find((b) => b.textContent === 'Pair again').click()`);
    await signIn(p, `Edits ${label}`);
    const chats = await wsClient('Laptop'), { result: chat } = await chats.rpc('mock_session', { title: 'Shade plants', entries: [{ kind: 'user', text: 'What grows in shade?' }, { kind: 'assistant', text: 'Ferns.' }] });
    chats.close();
    await p.eval(`__mod('lib/workspace.ts').then((w) => void w.openSession('${chat.id}', { pane: w.workspace.focused() }))`);
    const mine = `[...document.querySelectorAll('.pane.focused .msg-user')].find((m) => m.textContent.includes('in shade'))`;
    await p.waitFor(mine, 8000);
    await p.click('.pane.focused .composer textarea');
    await p.type('Half a thought');
    await p.eval(`${mine}.querySelector('.msg-more').click()`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 4000);
    await sleep(300);
    await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].find((m) => /^Edit/.test(m.textContent.trim())).click()`);
    await p.waitFor(`document.querySelector('.pane.focused .editing')`, 5000);
    // (What was mentioned with "@" is kept under the server's name, and the list of servers has one more.)
    await p.eval(`Promise.all([__mod('components/chat/ComposerAt.tsx'), __mod('lib/app.ts'), __mod('lib/backend.ts')]).then(async ([at, app, { backend }]) => {
      at.keep({ 'Compost log': { kind: 'note', id: 'n1' } });
      const cfg = await app.reloadConfig();
      await backend.saveConfig({ ...cfg, servers: [...cfg.servers, { ...cfg.servers[0], id: 'attic', name: 'Attic' }] });
    })`);
    await sleep(600);
    const had = await kept(p);
    check(had.includes('Half a thought') && had.includes('Compost log') && had.includes(chat.id), `${label}: while a message is being changed, what stood in the box is kept`, had.slice(0, 300));
    await signOut(`Edits ${label}`);
    await p.waitFor(`document.querySelector('${out} .only-here')`, 15000).catch(() => {});
    await sleep(600);
    check((await shown(p)).includes('Half a thought'), `${label}: signed out then, those words are there to copy too`, (await shown(p)).slice(0, 300));
    await p.eval(`[...document.querySelectorAll('${out} .btn')].find((b) => b.textContent === 'Pair again').click()`);
    await sleep(800);
    left = await kept(p);
    check(!left.includes('Half a thought') && !left.includes('Compost log') && !left.includes(chat.id), `${label}: and nothing of it stays on the device`, ['Half a thought', 'Compost log', chat.id].filter((w) => left.includes(w)));
    await p.eval('localStorage.clear()');
  }
  finish();
});
