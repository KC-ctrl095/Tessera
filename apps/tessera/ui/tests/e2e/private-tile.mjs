// Where a private chat stood there is never an ordinary message box: closed and opened again the app shows that chat
// as long as the server has it. After a restart of the server its tile is a private one, empty, and says why.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const reopen = async (p) => {
  await p.eval('window.__closed = true');
  await p.reload(300);
  await p.waitFor(`!window.__closed && document.querySelector('${pane} .composer textarea')`, 20000);
  await sleep(800);
};
const isPrivate = (p) => p.eval(`!!document.querySelector('${pane} .chat.is-private')`);
const say = async (p, words) => {
  await p.click(`${pane} .composer textarea`);
  await p.type(words);
  await p.click(`${pane} .composer [aria-label="Send"]`);
};

run(async () => {
  for (const [label, w, h, mobile] of [['cover', 344, 882, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const other = await wsClient('Laptop');
    const saved = async () => (await other.rpc('list_sessions', { archived: false })).result.filter((s) => !s.private).length;
    const before = await saved();
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Private ${label}`);
    await sleep(400);

    // Not yet used.
    await p.eval(`__mod('lib/actions.ts').then((m) => m.newPrivateChat())`);
    await p.waitFor(`document.querySelector('.private-hero')`);
    await sleep(500);
    await reopen(p);
    check(await isPrivate(p), `${label}: a new private chat is still one after the app was opened again`);
    check(!(await p.eval(`document.querySelector('${pane} .hero')?.innerText.includes('Ended')`)), `${label}: and says nothing about an end`);

    // In use.
    await say(p, 'a private question');
    await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`, 15000);
    await sleep(800);
    await reopen(p);
    check(await isPrivate(p) && await p.eval(`document.querySelector('${pane} .transcript')?.innerText.includes('a private question')`), `${label}: opened again, the private chat is there with what was said`);
    check(await p.eval(`!JSON.stringify(localStorage).includes('a private question')`), `${label}: none of its words are kept on the device`);
    await say(p, 'my next secret');
    await sleep(1500);
    check(await saved() === before, `${label}: what is written on stays in it, and no ordinary chat is made`, await saved());
    const shared = JSON.stringify((await other.rpc('get_mosaics', {})).result ?? {});
    const id = await p.eval(`__mod('lib/workspace.ts').then((m) => m.workspace.panes[m.workspace.focused()].content.sessionId)`);
    check(id && !shared.includes(id), `${label}: no other device hears of its tile`);

    // The server starts again: with the app open, words half written, and with it closed.
    await p.click(`${pane} .composer textarea`);
    await p.type('half a thought');
    await mock('/__mock/restart');
    await p.waitFor(`document.querySelector('${pane} .private-hero')`, 20000).catch(() => {});
    await sleep(500);
    let now = await p.eval(`document.querySelector('${pane}')?.innerText ?? ''`);
    check(await isPrivate(p) && now.includes('Ended when the server restarted'), `${label}: after a restart of the server the tile is private and empty, and says why`, now.slice(0, 200));
    check(await p.eval(`document.querySelector('${pane} .composer textarea')?.value`) === 'half a thought', `${label}: what was half written is still in the box`);
    for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(200); await p.shot(`${SHOTS}/private-ended-${label}-${theme}.png`); }
    await say(p, '');
    await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`, 15000).catch(() => {});
    await sleep(600);
    await p.eval('window.__closed = true');
    await p.goto('about:blank', 200);
    await mock('/__mock/restart');
    await p.goto(APP, 500);
    await p.waitFor(`document.querySelector('${pane} .composer textarea')`, 20000);
    await sleep(800);
    now = await p.eval(`document.querySelector('${pane}')?.innerText ?? ''`);
    check(await isPrivate(p) && now.includes('Ended when the server restarted'), `${label}: so it is when the app was closed meanwhile`, now.slice(0, 200));
    await reopen(p);
    check(await isPrivate(p), `${label}: and it stays so`);

    // Deleted by the person, it goes with its tile.
    await say(p, 'last one');
    await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`, 15000);
    await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(([s, w]) => s.api.deleteSession(w.workspace.panes[w.workspace.focused()].content.sessionId))`);
    await sleep(800);
    check(!(await p.eval(`document.body.innerText.includes('Ended when the server restarted')`)), `${label}: one that was deleted did not end by a restart`);
    check(!p.errors.filter((e) => !/WebSocket|Failed to load|ERR_/.test(e)).length, `${label}: no page errors`, p.errors.slice(0, 4));
    other.close();
    await p.close();
  }
  finish();
});
