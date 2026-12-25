// Without a connection the app says what is so: whether the device or the server is away, what waits on this device and
// that it goes out by itself, and which chat isn't here. "Offline" pressed lists what only this device has. And once
// there is a network again, it is there in a moment.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const back = () => mock('/__mock/drop?for=0');
const offline = (p) => p.waitFor(`document.querySelector('.offline')`, 12000);
const net = (p, on) => p.send('Network.emulateNetworkConditions', { offline: !on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
const shot = async (p, name) => { for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(250); await p.shot(`${SHOTS}/only-here-${name}-${theme}.png`); } };
const say = async (p, words) => {
  await p.click(`${pane} .composer textarea`);
  await p.type(words);
  await sleep(100);
  await p.click(`${pane} .composer [aria-label="Send"]`);
  await sleep(400);
};

run(async () => {
  for (const [label, w, h, mobile] of [['cover', 344, 882, true], ['fold', 769, 693, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const other = await wsClient('Laptop');
    const { result: note } = await other.rpc('save_note', { title: 'Garden diary', content: 'March' });
    const { result: list } = await other.rpc('list_sessions', { archived: false });
    other.close();
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Only ${label}`);
    await p.eval(`Promise.all(['lib/outbox.ts', 'lib/noteDrafts.ts', 'components/ConnectionDetails.tsx', 'components/notes/NoteTile.tsx', 'components/notes/NoteEditor.tsx'].map((part) => __mod(part).catch(() => {}))).then(() => 1)`);
    const focus = (what) => p.eval(`__mod('lib/workspace.ts').then((w) => { const id = Object.keys(w.workspace.panes).find((id) => ${what}); if (id) w.focusPane(id); })`);
    const chat = `!w.workspace.panes[id].content.noteId`;
    await p.eval(`__mod('lib/notes.ts').then((m) => void m.openNote('${note.id}'))`);
    await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')`, 15000);
    await focus(chat);
    await sleep(500);

    // ── nothing written: a press only tries ───────────────────────────────────────────────────────
    await away(90000);
    await offline(p);
    await p.click('.offline');
    await sleep(500);
    check(!(await p.eval(`!!document.querySelector('.conn-pop')`)), `${label}: with nothing waiting a press opens nothing`);

    // ── a chat that was never opened here ─────────────────────────────────────────────────────────
    const shown = await p.eval(`__mod('lib/store.ts').then(({ state }) => Object.values(state.sessions).filter((s) => s.loaded).map((s) => s.info.id))`);
    const never = list.find((s) => s.kind === 'chat' && !s.private && !shown.includes(s.id));
    const was = await p.eval(`__mod('lib/workspace.ts').then((m) => m.workspace.panes[m.workspace.focused()].content)`);
    await p.eval(`__mod('lib/workspace.ts').then((m) => void m.openSession('${never.id}'))`);
    await p.waitFor(`document.querySelector('${pane} .transcript-wrap')?.innerText.includes('Not on this device yet')`, 5000).catch(() => {});
    const says = await p.eval(`document.querySelector('${pane} .transcript-wrap')?.innerText ?? ''`);
    check(says.trim() === 'Not on this device yet' && !(await p.eval(`!!document.querySelector('${pane} .skeleton')`)), `${label}: a chat that isn't here says so, without grey bars that never end`, says);
    await shot(p, `${label}-chat`);

    // ── two messages and a note, and what "Offline" shows ─────────────────────────────────────────
    await say(p, 'Bring the ladder');
    await say(p, 'And the long rope, the one behind the shed door, because the short one will not reach the gutter on the north side of the house');
    await focus(`w.workspace.panes[id].content.noteId === '${note.id}'`);
    await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')`, 5000);
    await sleep(500);
    await p.eval(`document.querySelector('${pane} .note-ed .cm-content').focus()`);
    await p.key('End', 'End', 2, 35);
    await p.key('Enter', 'Enter', 0, 13);
    await p.type('Frost last night');
    await sleep(600);
    // (On a folded phone the note's head has room for one of the two, and "Only on this device" says more.)
    await focus(chat);
    await sleep(500);
    await p.click('.offline');
    await p.waitFor(`document.querySelector('.conn-pop .only-here')`, 4000).catch(() => {});
    await sleep(400);
    const pop = await p.eval(`(() => { const e = document.querySelector('.conn-pop'), r = e?.getBoundingClientRect(); return e && { rows: [...e.querySelectorAll('li')].map((l) => l.innerText), head: e.querySelector('header').innerText, fits: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight + 1, low: Math.max(...[...e.querySelectorAll('li p')].map((x) => x.clientHeight)) }; })()`);
    check(pop?.rows.length === 3 && pop.rows[0].includes('Bring the ladder') && pop.rows[1].includes('long rope') && pop.rows[2].includes('Garden diary') && pop.rows[2].includes('Frost last night'), `${label}: "Offline" lists what only this device has`, pop);
    check(pop?.fits && pop.low < 60 && /Only on this device/.test(pop.head) && /Retry now/.test(pop.head), `${label}: small, with a way to try now`, pop);
    await shot(p, `${label}-list`);
    await p.eval(`document.querySelector('.conn-pop li button').click()`);
    await sleep(500);
    check(await p.eval(`!document.querySelector('.conn-pop') && document.querySelector('${pane} .transcript-wrap')?.innerText.includes('Bring the ladder')`), `${label}: a line of it opens where it was written`);

    await shot(p, `${label}-waits`);

    // ── opened like that ──────────────────────────────────────────────────────────────────────────
    await p.eval('window.__closed = true');
    await p.reload(500);
    await p.waitFor(`!window.__closed && document.querySelector('.connect-screen')?.innerText.includes('wait')`, 15000).catch(() => {});
    let screen = await p.eval(`document.querySelector('.connect-screen')?.innerText ?? ''`);
    check(screen.includes("Can't reach your server") && screen.includes('2 messages and a note wait on this device. They go out by themselves.'), `${label}: opened without the server, it says what waits here and what becomes of it`, screen);
    await shot(p, `${label}-start`);
    const button = await p.eval(`(async () => { const b = [...document.querySelectorAll('.connect-actions button')].find((x) => x.textContent.includes('Retry now')); b.click(); await new Promise((r) => setTimeout(r, 350)); return !!b.querySelector('.tess, .spinner'); })()`);
    check(button, `${label}: the button shows that it tries`);
    await net(p, false);
    await p.waitFor(`document.querySelector('.connect-screen h1')?.textContent === "You're offline"`, 8000).catch(() => {});
    screen = await p.eval(`document.querySelector('.connect-screen')?.innerText ?? ''`);
    check(screen.includes("You're offline") && !screen.includes('server is running'), `${label}: without a network on the device it says that instead`, screen);
    await shot(p, `${label}-no-network`);

    // ── and back ──────────────────────────────────────────────────────────────────────────────────
    await sleep(6000);
    await back();
    const from = Date.now();
    await net(p, true);
    await p.waitFor(`document.querySelector('.workspace')`, 20000).catch(() => {});
    const took = Date.now() - from;
    check(took < 2500, `${label}: the network is back, and so is the app, in a moment`, `${took} ms`);
    await p.waitFor(`__mod('lib/onlyHere.ts').then((m) => m.onlyHere()).then((l) => !l.length)`, 15000).catch(() => {});
    const { result: got } = await (async () => { const c = await wsClient('Laptop'); const r = await c.rpc('get_note', { id: note.id }); c.close(); return r; })();
    check(got.content === 'March\nFrost last night', `${label}: what waited went out by itself`, got.content);
    await sleep(1200);
    check(!/Not on this device/.test(await p.eval('document.body.innerText')) && was, `${label}: and the chat that wasn't here is`);
    await p.close?.();
  }
  finish();
});
