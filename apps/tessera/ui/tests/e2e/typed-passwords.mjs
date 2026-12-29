// A password typed in an ordinary sentence ("The router password is …") never stands in the chat, not for a frame and
// not without a network: a mark says what it was and where it went, and the line that said the same is gone. What
// only talks about passwords stays as typed. With each way of saving them, in a private chat, while the agent works,
// and on a server that reads no sentences. What Passwords & keys holds since then is what a mark says. Made-up passwords only.
import { SHOTS, check, device, finish, menuLabels, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const ROUTER = 'Sunflower-2291', WIFI = 'Tulip-88-garden', GATE = '4471', NEW = 'Marigold-9054', KEY = `ghp_${'Q7v2Lm9Xc4'.repeat(3)}Rt8Wn1`;
const SHELF = 'Walnut-6038', KEY2 = `ghp_${'Zb5Hn3Kd8T'.repeat(3)}Yx4Pq7`;
const VALUES = [ROUTER, WIFI, GATE, NEW, KEY, KEY2, SHELF, 'Harvest-7731'];
const SAYS = `The router password is ${ROUTER}, log in and check the pump plug`;

/** Every message of mine as it is read: a mark in brackets, its end in small brackets while it can't be seen. */
const mine = (p) => p.eval(`[...document.querySelectorAll('${pane} .msg-user .bubble-text')].map((b) => {
  const c = b.cloneNode(true);
  for (const m of c.querySelectorAll('.secret-mark')) { for (const e of m.querySelectorAll('.soon')) e.textContent = e.textContent && '(' + e.textContent + ')'; m.textContent = '[' + m.textContent + ']'; }
  return c.textContent;
})`);
const last = async (p) => (await mine(p)).at(-1);
const lines = (p) => p.eval(`[...document.querySelectorAll('${pane} .secret-saved')].filter((e) => e.offsetHeight).map((e) => e.innerText.replace(/\\s+/g, ' ').trim())`);
/** Where one of the passwords can be read. The message box is the person's own. */
const leaks = (p) => p.eval(`(() => { const all = document.documentElement.cloneNode(true); for (const t of all.querySelectorAll('textarea, script, style')) t.remove(); const html = all.outerHTML; return ${JSON.stringify(VALUES)}.filter((v) => html.includes(v)); })()`);
const say = async (p, words) => {
  await p.click(`${pane} .composer textarea`);
  await p.type(words);
  await p.click(`${pane} .composer [aria-label="Send"]`);
};
/** Each frame from now on: which passwords are on the page, which names of them stand there bare, and what a message of mine that is new since then
 * is like. */
const film = (p) => p.eval(`(() => {
  window.__film = { leaks: [], bare: [], frames: [] };
  // By element, not by number: a changed message takes the place of the one before.
  const before = new Set(document.querySelectorAll('${pane} .msg-user .bubble-text'));
  const frame = () => {
    const html = [...document.querySelectorAll('.transcript, .sidebar, .pane-head, .chat-header')].map((e) => e.outerHTML).join(' ') + document.title;
    for (const v of ${JSON.stringify(VALUES)}) if (html.includes(v)) window.__film.leaks.push(v);
    for (const e of document.querySelectorAll('${pane} .msg-user .bubble-text, ${pane} .qtext')) window.__film.bare.push(...e.textContent.match(/\\$[A-Z_]{3,}/g) ?? []);
    const b = [...document.querySelectorAll('${pane} .msg-user .bubble-text')].filter((e) => !before.has(e)).at(-1), m = b?.querySelector('.secret-mark');
    if (m) {
      const box = b.getBoundingClientRect(), at = m.getBoundingClientRect();
      window.__film.frames.push([m.textContent, Math.round(box.width * 10) / 10, Math.round(box.height * 10) / 10, Math.round((at.x - box.x) * 10) / 10, Math.round((at.y - box.y) * 10) / 10, Math.round(at.width * 10) / 10, getComputedStyle(b).visibility].join('|'));
    }
    window.__film.next = requestAnimationFrame(frame);
  };
  frame();
})()`);
const developed = (p) => p.eval(`(() => { const f = window.__film; cancelAnimationFrame(f.next); return { leaks: [...new Set(f.leaks)], bare: [...new Set(f.bare)], seen: [...new Set(f.frames)], frames: f.frames.length }; })()`);
/** A finger held on `at` opens the message's menu. → what it offers; `pick` is chosen. */
const hold = async (p, at, pick) => {
  const { cx: x, cy: y } = await p.box(at);
  await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await sleep(650);
  await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(500);
  const labels = await menuLabels(p);
  await p.clickText('.menu-pop .menu-item', pick);
  return labels;
};
/** The next message is 400 ms on its way: long enough to read what stands there until the server has it. */
const later = (p) => p.eval(`__mod('lib/store.ts').then(({ api }) => { const send = api.send; api.send = async (...args) => { await new Promise((r) => setTimeout(r, 400)); api.send = send; return send(...args); }; })`);
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  let ws = await wsClient('typed passwords script');
  const ask = async (method, params) => (await ws.rpc(method, params)).result;
  const make = async (params = {}) => (await ask('create_session', { cwd: null, model: null, title: null, ...params })).id;
  /** Open chat `id`: an empty one, or one that shows `there`. */
  const show = async (p, id, there = '.hero .composer textarea') => {
    await p.eval(`__mod('lib/workspace.ts').then((w) => w.openSession('${id}', { pane: w.workspace.focused() }))`);
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}']?.loaded && document.querySelector('${pane} ${there}'))`);
    await sleep(120);
  };
  const stored = async () => (await ask('list_secrets')).map((s) => `${s.name}|${s.kind}|${s.description}|${s.chat ? 'chat' : 'all'}`);
  const texts = async (id) => (await ask('get_session', { session_id: id })).entries.filter((e) => e.kind === 'user').map((e) => e.content.map((c) => c.text).join('\n'));
  /** What the agent answers doesn't matter here. */
  const idle = async (p) => {
    await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(([m, w]) => m.api.abort(w.paneSession(w.workspace.focused()).info.id)).catch(() => {})`);
    await p.waitFor(`!document.querySelector('${pane} .send-btn.stop')`, 8000);
  };
  const mode = async (p, value) => {
    // As Passwords & keys does it: the app it is changed in knows at once.
    const kept = await p.eval(`__mod('components/settings/securityState.ts').then(async (m) => { await m.loadSecurity(); return await m.saveSecurity('secret_saving', { secret_saving: ${JSON.stringify(value)} }) && m.security().secret_saving; })`);
    check(kept === value, `(set to ${value})`, kept);
  };

  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await signIn(p, 'Cover screen');
  // The parts that come on demand: a cold Vite loads the page anew when it meets them.
  await p.eval(`Promise.all(['lib/outbox.ts', 'components/chat/Unread.tsx', 'components/chat/MessageMenu.tsx', 'components/chat/SecretNotice.tsx'].map((part) => __mod(part).catch(() => {}))).then(() => 1)`);
  await sleep(600);
  const shot = (name) => p.shot(`${SHOTS}/typed-passwords-${name}.png`);

  // ── the ordinary sentence ──────────────────────────────────────────────────────────────────────────
  const id = await make();
  await show(p, id);
  await later(p);
  await film(p);
  await say(p, SAYS);
  check(await last(p) === 'The router password is [Router password(, saved)], log in and check the pump plug', 'before the server has it, a mark stands where the password was, its end not said yet', await last(p));
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(1200);
  let film1 = await developed(p);
  check(await last(p) === 'The router password is [Router password, saved], log in and check the pump plug', 'then it says that it is saved', await last(p));
  check(film1.frames > 10 && !film1.leaks.length && !film1.bare.length, `in no frame can the password be read, not in the chat, its title or the sidebar`, film1);
  check(film1.seen.length === 1, 'nothing jumps: the message and the mark have their place and size from the first frame', film1.seen);
  check(!(await lines(p)).length, 'no second line says the same', await lines(p));
  check((await texts(id)).join() === 'The router password is $ROUTER_PASSWORD, log in and check the pump plug', 'the agent has the name and never the password');
  check((await stored()).includes('ROUTER|login|Router password|all'), 'Passwords & keys has it, named by what it is for', await stored());
  await shot('cover-saved');
  await idle(p);
  const info = (await ask('get_session', { session_id: id })).info;
  check(!VALUES.some((v) => JSON.stringify(info).includes(v)) && !/\$ROUTER/.test(info.title), "the chat's title has neither the password nor its variable", info.title);

  // One tap deeper: what the agent has instead, and where it is kept.
  await p.click(`${pane} .secret-mark`);
  await sleep(350);
  check((await menuLabels(p)).join() === 'Passwords & keys' && /\$ROUTER_PASSWORD/.test(await p.eval(`document.querySelector('.menu-pop').innerText`)), 'pressed, it says what the agent has and leads to Passwords & keys', await p.eval(`document.querySelector('.menu-pop')?.innerText`));
  await shot('cover-pressed');
  await p.clickText('.menu-pop .menu-item', 'Passwords & keys');
  await p.waitFor(`document.querySelector('.creds .secret-item[data-name="ROUTER"]')`, 8000).catch(() => {});
  check(await p.eval(`!!document.querySelector('.creds .secret-item[data-name="ROUTER"]')`), 'where it stands');
  await p.eval(`__mod('lib/ui.ts').then((m) => m.setSettingsTab(null))`);
  await sleep(300);

  // ── typed again, and what only talks about passwords ───────────────────────────────────────────────
  await say(p, `It is ${ROUTER} again, and the gate code is ${GATE}.`);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 2`);
  await sleep(500);
  check(/^It is \[Router password, saved\] again, and the gate code is \[Gate code, saved\]\.$/.test(await last(p)), 'the same one again has the same mark, a code its own', await last(p));
  check(!(await lines(p)).length && !(await leaks(p)).length, 'and no line about either', { lines: await lines(p), leaks: await leaks(p) });
  await idle(p);
  await film(p);
  await say(p, `I changed the router password to ${NEW}`);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 3`);
  await sleep(500);
  const film0 = await developed(p);
  // The number is the server's word: only the end of the mark grows by it, once, and its line stays where it is.
  const moved = film0.seen.map((f) => f.split('|')), still = (n) => new Set(moved.map((f) => f[n])).size === 1;
  check(await last(p) === 'I changed the router password to [Router password 2, saved]' && moved.length <= 2 && moved[0][0] === 'Router password, saved' && still(2) && still(4) && still(6) && !film0.leaks.length,
    'a new one is called what the list calls it, and no line moves', { last: await last(p), film0 });
  check((await stored()).includes('ROUTER_2|login|Router password 2|all') && (await stored()).includes('ROUTER|login|Router password|all'), 'and it replaces none in Passwords & keys', await stored());
  await idle(p);
  for (const words of ['My password is too short', 'The password is on the note', 'I forgot my wifi password again']) {
    await say(p, words);
    await sleep(150);
    check(await last(p) === words, `“${words}” stays as typed from the first moment on`, await last(p));
    await idle(p);
    check(await last(p) === words, 'and afterwards', await last(p));
  }

  // ── without a network ──────────────────────────────────────────────────────────────────────────────
  await away(60000);
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 8000);
  await say(p, `My wifi password is ${WIFI}, keep it for later`);
  await sleep(1600);
  check(await last(p) === 'My wifi password is [Wi-Fi password(, saved)], keep it for later' && !(await leaks(p)).length, 'without a network it can’t be read either, and nothing says it was saved', { last: await last(p), leaks: await leaks(p) });
  await shot('cover-waiting');
  await hold(p, `${pane} .unsent .bubble-text`, 'Edit');
  await sleep(300);
  check(await p.eval(`document.querySelector('${pane} .composer textarea').value`) === `My wifi password is ${WIFI}, keep it for later`, 'Edit brings back what I wrote, for me');
  await p.click(`${pane} .composer [aria-label="Send"]`);
  await sleep(300);
  await mock('/__mock/drop?for=0');
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state === 'connected')`, 40000);
  ws = await wsClient('typed passwords script, again'); // (its own line went down with the page's)
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 7`, 20000);
  await sleep(500);
  check(await last(p) === 'My wifi password is [Wi-Fi password, saved], keep it for later' && !(await lines(p)).length, 'once it went out it is saved', await last(p));
  await idle(p);

  // ── changed and sent again ──────────────────────────────────────────────────────────────────────
  // Its words have only the name by now, and what said so went to the archive with the message.
  const again = await make();
  await show(p, again);
  await say(p, `Check the pump, the router password is ${ROUTER}`);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await idle(p);
  await sleep(300);
  const labels = await hold(p, `${pane} .secret-mark`, 'Edit');
  check(labels[1] === 'Edit', 'held, a mark is a part of the message like any other', labels);
  await p.waitFor(`document.querySelector('${pane} .editing')`, 8000);
  check(await p.eval(`document.querySelector('${pane} .composer textarea').value`) === 'Check the pump, the router password is $ROUTER_PASSWORD', 'to be changed, the message has the name instead of the password');
  await film(p);
  await p.click(`${pane} .composer [aria-label="Send"]`);
  await p.waitFor(`(() => { const m = [...document.querySelectorAll('${pane} .msg-user')]; return m.length === 1 && m[0].dataset.seq && !document.querySelector('${pane} .editing'); })()`);
  await sleep(500);
  const film5 = await developed(p);
  check(await last(p) === 'Check the pump, the router password is [Router password, saved]' && film5.seen.length === 1 && !film5.bare.length, 'sent again, it has its mark again, from the first frame', { last: await last(p), film5 });
  await idle(p);
  // A page that never heard of it asks Passwords & keys.
  await p.reload(600);
  await p.waitFor(`document.querySelector('${pane} .composer textarea')`, 20000);
  await show(p, again, '.msg-user[data-seq]');
  await p.waitFor(`document.querySelector('${pane} .secret-mark')`, 8000).catch(() => {});
  check(await last(p) === 'Check the pump, the router password is [Router password, saved]', 'and still after the page was loaded again', await last(p));

  // ── while the agent works ──────────────────────────────────────────────────────────────────────────
  const busy = await make();
  await show(p, busy);
  await say(p, 'long');
  await p.waitFor(`document.querySelector('${pane} .send-btn.stop')`);
  await film(p);
  await say(p, 'The pump password is Harvest-7731');
  await sleep(900);
  const film2 = await developed(p);
  check(/^The pump password is \[Pump password, saved\]$/.test(await last(p)) && !film2.leaks.length && !film2.bare.length, 'a message that waits for the working agent has its mark too', { last: await last(p), film2 });
  check(!(await lines(p)).length, 'and no line of its own', await lines(p));
  // One kept for later is a card. Its words can be changed there, also to another password.
  const card = () => p.eval(`document.querySelector('${pane} .qcard .qtext')?.textContent`);
  await film(p);
  await p.eval(`__mod('lib/send.ts').then((m) => m.sendMessage('${busy}', { content: [{ type: 'text', text: 'Later: the lamp password is ${WIFI}' }], files: [], delivery: 'follow_up' }))`);
  await p.waitFor(`document.querySelector('${pane} .qcard .qtext')`, 8000);
  await sleep(500);
  check(await card() === 'Later: the lamp password is Lamp password, saved', 'a message kept for later has it on its card', await card());
  check(await p.eval(`getComputedStyle(document.querySelector('${pane} .qcard .secret-mark')).display`) === 'inline', 'where a card is too narrow the mark is cut short like the words, not left out');
  await shot('cover-card');
  await p.click(`${pane} .qcard [aria-label="Edit"]`);
  await p.waitFor(`document.querySelector('${pane} .qcard .qinput')?.value === 'Later: the lamp password is $LAMP_PASSWORD'`, 6000).catch(() => {});
  await p.eval(`(() => { const e = document.querySelector('${pane} .qcard .qinput'); e.focus(); e.setSelectionRange(e.value.length, e.value.length); })()`);
  await p.type(`, the shed password is ${ROUTER}`);
  await p.clickText(`${pane} .qcard .qbtn`, 'Save');
  await p.waitFor(`/shed/.test(document.querySelector('${pane} .qcard .qtext')?.textContent ?? '')`, 6000).catch(() => {});
  await sleep(400);
  const film6 = await developed(p);
  check(await card() === 'Later: the lamp password is Lamp password, saved, the shed password is Shed password, saved' && !film6.leaks.length && !film6.bare.length, 'changed there, it has both', { card: await card(), film6 });
  await idle(p);

  // ── Ask me first ───────────────────────────────────────────────────────────────────────────────────
  await mode(p, 'ask');
  const asks = await make();
  await show(p, asks);
  await say(p, 'The camera password is Harvest-7731');
  check(await last(p) === 'The camera password is [Camera password]', 'asked first: nothing is said to be saved', await last(p));
  await p.waitFor(`document.querySelector('${pane} .secret-ask')`, 8000);
  await sleep(300);
  check(await last(p) === 'The camera password is [Camera password]', 'the question says the rest', await last(p));
  await shot('cover-asked');
  await p.clickText(`${pane} .secret-ask-actions button`, 'Keep in this chat');
  await p.waitFor(`!document.querySelector('${pane} .secret-ask')`);
  await sleep(300);
  check(await last(p) === 'The camera password is [Camera password, only in this chat]' && !(await lines(p)).length, 'kept: the mark says so, and nothing else does', { last: await last(p), lines: await lines(p) });
  await p.click(`${pane} .secret-mark`);
  await sleep(350);
  check((await menuLabels(p)).join() === 'Save for other chats,Passwords & keys', 'it can still be saved for the others', await menuLabels(p));
  await p.clickText('.menu-pop .menu-item', 'Save for other chats');
  await p.waitFor(`/, saved$/.test(document.querySelector('${pane} .secret-mark')?.textContent ?? '')`, 6000).catch(() => {});
  check(await last(p) === 'The camera password is [Camera password, saved]' && (await stored()).includes('CAMERA|login|Camera password|all'), 'and then it is', { last: await last(p), stored: await stored() });
  await idle(p);

  await mode(p, 'chat_only');
  const only = await make();
  await show(p, only);
  await film(p);
  await say(p, 'The printer password is Harvest-7731');
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(500);
  const film3 = await developed(p);
  check(await last(p) === 'The printer password is [Printer password, only in this chat]' && film3.seen.length === 1 && !film3.leaks.length && !film3.bare.length, 'This chat only: said from the start, and nothing jumps', { last: await last(p), film3 });
  await shot('cover-only-here');
  await idle(p);
  await mode(p, 'auto');

  // ── a private chat keeps nothing ───────────────────────────────────────────────────────────────────
  // Only the device that made it sees it.
  const hidden = await p.eval(`__mod('lib/store.ts').then((m) => m.api.createSession({ private: true })).then((made) => made.id)`);
  await show(p, hidden);
  await say(p, SAYS);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(500);
  check(await last(p) === 'The router password is [Router password, removed], log in and check the pump plug' && !(await leaks(p)).length, 'in a private chat it is removed', await last(p));
  await shot('cover-private');
  await idle(p);
  const name = await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['${hidden}'].info.title)`);
  check(/^The router password is •••/.test(name) && !name.includes('['), 'and its name has dots there', name);

  // ── written on another device ──────────────────────────────────────────────────────────────────────
  const other = await make();
  await show(p, other);
  await film(p);
  await ws.rpc('send', { session_id: other, content: [{ type: 'text', text: `Use ${KEY} and the gate code ${GATE}` }], delivery: 'auto' });
  await p.waitFor(`document.querySelectorAll('${pane} .secret-mark').length === 2`, 8000).catch(() => {});
  await sleep(300);
  const film4 = await developed(p);
  check(await last(p) === 'Use [GitHub token, saved] and the gate code [Gate code, saved]' && !film4.leaks.length && !(await lines(p)).length, 'one written on another device looks the same here', { last: await last(p), film4 });
  await idle(p);

  // ── what Passwords & keys says since ────────────────────────────────────────────────────────────────
  const since = await make({ title: 'Shelf' });
  await show(p, since);
  await say(p, `The shelf password is ${SHELF}`);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await idle(p);
  const q = await device();
  await q.viewport(1316, 822, true, 2);
  await signIn(q, 'Tablet');
  await show(q, since, '.msg-user[data-seq]');
  const reads = (d, words) => d.waitFor(`document.querySelector('${pane} .secret-mark')?.textContent === ${JSON.stringify(words)} && !document.querySelector('${pane} .secret-mark .soon')`, 6000).then(() => true, () => false);
  /** Somebody looks at this device again. */
  const back = (d) => sleep(1100).then(() => d.eval(`window.dispatchEvent(new Event('focus'))`));
  check(await reads(p, 'Shelf password, saved') && await reads(q, 'Shelf password, saved'), 'saved, on both devices', [await last(p), await last(q)]);
  await p.click(`${pane} .secret-mark`);
  await sleep(350);
  await p.clickText('.menu-pop .menu-item', 'Passwords & keys');
  await p.waitFor(`document.querySelector('.creds .secret-item[data-name="SHELF"]')`, 8000);
  await p.click('.creds .secret-item[data-name="SHELF"] .icon-btn.danger');
  await sleep(400);
  await p.click('.dialog-actions button[type=submit]');
  await p.waitFor(`!document.querySelector('.creds .secret-item[data-name="SHELF"]')`, 8000);
  await p.eval(`__mod('lib/ui.ts').then((m) => m.setSettingsTab(null))`);
  await sleep(300);
  check(await last(p) === 'The shelf password is [Shelf password, deleted]', 'deleted in Passwords & keys, its mark says so when the page is closed', await last(p));
  await p.click(`${pane} .secret-mark`);
  await sleep(350);
  check(!(await menuLabels(p)).length && await p.eval(`document.querySelector('${pane} .secret-mark').getAttribute('aria-disabled')`) === 'true', 'and it leads nowhere: the agent has no name for it', await menuLabels(p));
  await shot('cover-deleted');
  await back(q);
  check(await reads(q, 'Shelf password, deleted'), 'on the other device too, once somebody looks at it', await last(q));
  await q.shot(`${SHOTS}/typed-passwords-tab-deleted.png`);
  // Loaded anew: at no time does it say that it is saved.
  await p.reload(600);
  await p.waitFor(`document.querySelector('${pane} .composer textarea')`, 20000);
  await p.eval(`(() => { window.__said = new Set(); const look = () => { for (const m of document.querySelectorAll('${pane} .secret-mark')) window.__said.add([...m.childNodes].filter((n) => !n.classList?.contains('soon')).map((n) => n.textContent).join('')); requestAnimationFrame(look); }; look(); })()`);
  await show(p, since, '.msg-user[data-seq]');
  check(await reads(p, 'Shelf password, deleted') && !(await p.eval(`[...window.__said]`)).some((s) => /saved/.test(s)), 'and after the page was loaded again, from the first frame', await p.eval(`[...window.__said]`));
  // Typed once more it is there again, under the same name.
  await p.eval(`window.__said.clear()`);
  await say(p, `Keep it after all, the shelf password is ${SHELF}`);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 2`);
  await sleep(500);
  check((await mine(p)).join() === 'The shelf password is [Shelf password, saved],Keep it after all, the shelf password is [Shelf password, saved]', 'typed again it is saved again', await mine(p));
  await idle(p);
  // The second key of its kind, and one that is called something else since.
  await say(p, `Use ${KEY} and ${KEY2}`);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 3`);
  await sleep(500);
  const listed = (await ask('list_secrets')).map((s) => s.description);
  check(await last(p) === 'Use [GitHub token, saved] and [GitHub token 2, saved]' && listed.includes('GitHub token') && listed.includes('GitHub token 2'), 'two keys of one kind can be told apart in the chat as in the list', { last: await last(p), listed });
  await idle(p);
  await ask('save_secret', { name: 'GITHUB_TOKEN_2', new_name: 'MIRROR', kind: 'token', description: 'Mirror', fields: {}, ask: true, hosts: [] });
  await back(p);
  await sleep(500);
  check(await last(p) === 'Use [GitHub token, saved] and [Mirror, saved]', 'renamed there, it is the same one under its new name', await last(p));
  // What stays when the chat goes is said before it does.
  const asked = async (id) => {
    await p.eval(`void __mod('lib/actions.ts').then((m) => m.deleteSession('${id}'))`);
    await p.waitFor(`document.querySelector('.dialog-text')`, 6000);
    const words = await p.eval(`document.querySelector('.dialog-text').textContent`);
    await p.click('.dialog-actions .btn:not([type=submit])');
    await sleep(300);
    return words;
  };
  check(/“Shelf” and its history will be permanently deleted\. “(Mirror|Shelf password)” and 1 more stay in Passwords & keys\.$/.test(await asked(since)), 'before a chat is deleted it is said what stays', await asked(since));
  const plain = await make({ title: 'Nothing in it' });
  check((await asked(plain)).endsWith('will be permanently deleted.'), 'and nothing where nothing does', await asked(plain));

  // ── typed ones are left in the chats ───────────────────────────────────────────────────────────────
  // That is about what one types. The card for a login is there all the same, and no list shows a password.
  await p.eval(`__mod('components/settings/securityState.ts').then((m) => m.saveSecurity('save_secrets_from_chat', { save_secrets_from_chat: false, redact_patterns: false }))`);
  const left = await make();
  await show(p, left);
  await say(p, `The cellar password is ${SHELF}`);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await idle(p);
  check(await last(p) === `The cellar password is ${SHELF}`, 'left in the chat, as I wanted', await last(p));
  const named = await p.eval(`__mod('lib/store.ts').then((m) => [m.state.sessions['${left}'].info.title, document.title, document.querySelector('.pane-head, .chat-header')?.innerText ?? ''])`);
  check(/^The cellar password is •••/.test(named[0]) && !named.some((n) => n.includes(SHELF)), "but the chat's name has dots, wherever it stands", named);
  await say(p, 'ask me for a login');
  await p.waitFor(`document.querySelector('${pane} .need-card.login')`, 15000).catch(() => {});
  // (With its turn over: the line under the answer comes then, and the card goes down by that.)
  await idle(p);
  await sleep(500);
  check(await p.eval(`!!document.querySelector('${pane} .need-card.login')`), 'the card for a login is there');
  await p.click(`${pane} .need-card .sv:nth-child(2) input`);
  await p.type('Harvest-7731');
  await p.click(`${pane} .need-card .sv:nth-child(1) input`);
  await p.type('ann');
  await p.click(`${pane} .need-card .btn-primary`);
  const form = () => p.eval(`document.querySelector('${pane} .transcript .ask-done')?.innerText.replace(/\\s+/g, ' ').trim()`);
  await p.waitFor(`/^Saved/.test(document.querySelector('${pane} .transcript .ask-done')?.innerText ?? '')`, 8000).catch(() => {});
  check(/^Saved Login of the weather station$/.test(await form()) && !(await p.eval(`document.documentElement.outerHTML.includes('Harvest-7731')`)), 'what is typed there is saved and stands nowhere', await form());
  await ask('delete_secret', { name: 'WEATHER_STATION' });
  await back(p);
  await sleep(500);
  check(/^Deleted Login of the weather station$/.test(await form()) && !(await p.eval(`!!document.querySelector('${pane} .transcript button.ask-done')`)), 'deleted, its line says that, and there is nothing to open', await form());
  await shot('cover-form-deleted');
  await idle(p);
  check(q.errors.length === 0, 'no errors on the tablet', q.errors);

  // ── a server from before: it takes key formats out, and reads no sentences ─────────────────────────
  await mock('/__mock/reset?old_typed=1');
  await p.reload(600);
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state === 'connected')`, 20000);
  const old = await make();
  await show(p, old);
  await later(p);
  await say(p, `The router password is ${ROUTER} and the token ${KEY}`);
  const first = await last(p);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(500);
  check(first === `The router password is ${ROUTER} and the token [GitHub token(, saved)]` && await last(p) === `The router password is ${ROUTER} and the token [GitHub token, saved]`, 'with an older server the page promises only what that does', { first, last: await last(p) });

  check(p.errors.length === 0, 'no errors in the page', p.errors);
  ws.close();
  finish();
});
