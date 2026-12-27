// Without a network the app says so once, calmly, in the bar's own space, and stays as it is: nothing lies
// over the text, nothing counts down, the bell keeps its news. A short gap is not worth a word.
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, unfold, wsClient } from './cdp.mjs';

const SID = 'ses_7d3a91e5c4b2';
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const conn = (p, up) => p.waitFor(`__mod('lib/store.ts').then((m) => (m.state.conn.state === 'connected') === ${up})`, 30000);
/** Everything on the screen that speaks of the connection, whatever draws it. */
const words = (p) => p.eval(`(() => {
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), out = [];
  while (walk.nextNode()) {
    const t = walk.currentNode.textContent.trim(), e = walk.currentNode.parentElement, r = e.getBoundingClientRect();
    if (/^(offline|connecting|reconnecting|retry|not connected|can't connect)/i.test(t) && r.width && r.right > 0 && r.left < innerWidth && !e.closest('.transcript, script, style')) out.push(t);
  }
  return out;
})()`);
const rects = (p, selectors) => p.eval(`${JSON.stringify(selectors)}.map((s) => { const e = [...document.querySelectorAll(s)].find((x) => x.getBoundingClientRect().width), r = e?.getBoundingClientRect(); return r ? [s, Math.round(r.x), Math.round(r.y), Math.round(r.width)].join(' ') : s + ' missing'; })`);

run(async () => {
  for (const [name, w, h, touch, theme] of [['cover', 344, 882, true, 'dark'], ['fold', 693, 769, true, 'light'], ['desktop', 1440, 900, false, 'dark']]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const seed = await wsClient('Notifier');
    await seed.rpc('mock_inbox', { add: { title: 'Check completed', body: 'The report is ready.', kind: 'message', from: 'Monitor', source: 'bot', source_key: 'bot_alert' } });
    seed.close();
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Offline ${name}`);
    await p.theme(theme);
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('html.inbox-news') && document.querySelector('.pane.focused .transcript')`);
    await sleep(600);
    const bar = name === 'cover' ? '.pane.focused .pane-head' : '.topbar';
    const still = name === 'cover' ? ['.head-menu', '.head-close', '.head-new', '.pane.focused .transcript', '.pane.focused .composer'] : ['.notification-bell', '.tb-new', '.ws-pill', '.pane.focused .pane-head', '.pane.focused .composer'];
    const before = await rects(p, still);
    const bell = () => p.eval(`document.documentElement.classList.contains('inbox-news') && (document.querySelector('.notification-bell')?.ariaLabel ?? 'none')`);
    const news = await bell();

    // A gap shorter than a breath: the network is back before anybody could read it.
    await p.eval(`(() => { window.__said = []; const o = new MutationObserver(() => { const e = document.querySelector('.offline'); if (e) __said.push(e.textContent); }); o.observe(document.body, { subtree: true, childList: true, characterData: true }); window.__watch = o; })()`);
    await mock('/__mock/drop?hard=1');
    await conn(p, false); await conn(p, true);
    await sleep(2500);
    check(!(await p.eval('__said')).length, `${name}: a short gap says nothing`, await p.eval('__said'));

    await away(60000);
    await conn(p, false);
    await p.waitFor(`document.querySelector('.offline')`, 4000).catch(() => {});
    await sleep(400);
    // (On a computer the sidebar has its own word for the connection, where it says "Connected" otherwise.)
    const own = name === 'desktop' ? await p.eval(`document.querySelector('.sidebar .sb-foot .conn-summary')?.textContent`) : '';
    check((await words(p)).join('|') === (name === 'desktop' ? 'Offline|Offline' : 'Offline') && own === (name === 'desktop' ? 'Offline' : ''), `${name}: it is said once, and where it said "Connected"`, [await words(p), own]);
    const at = await p.eval(`(() => {
      const e = document.querySelector('${bar} .offline'); if (!e) return null;
      const r = e.getBoundingClientRect(), b = document.querySelector('${bar}').getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      const near = [...document.querySelectorAll('${bar} button')].filter((x) => x !== e && x.getBoundingClientRect().width);
      return { inside: r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom, on: e.contains(hit), free: near.every((x) => { const n = x.getBoundingClientRect(); return n.right <= r.left + 1 || n.left >= r.right - 1; }), tall: e.ownerDocument.defaultView.getComputedStyle(e, '::after').height };
    })()`);
    check(at?.inside && at.on && at.free && (!touch || parseFloat(at.tall) >= 44), `${name}: in the bar's own space, over nothing, with room for a finger`, at);
    check(JSON.stringify(await rects(p, still)) === JSON.stringify(before), `${name}: nothing else moves for it`, { before, now: await rects(p, still) });
    check(await bell() === news && !!news, `${name}: the bell keeps its news`, [news, await bell()]);
    await p.shot(`${SHOTS}/offline-${name}.png`);
    await p.eval('__said.length = 0');
    await sleep(3500);
    check(!(await p.eval('__said')).some((t) => t !== 'Offline'), `${name}: it neither counts nor changes while it tries by itself`, await p.eval('__said'));

    // A press tries at once, and shows that it did.
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => { const { connect } = backend; window.__tries = 0; backend.connect = function () { __tries++; return connect.call(this); }; })`);
    await p.click('.offline');
    await p.waitFor(`document.querySelector('.offline')?.textContent === 'Connecting…'`, 1000).catch(() => {});
    check(await p.eval(`__tries === 1 && document.querySelector('.offline').textContent === 'Connecting…'`), `${name}: a press tries at once and says so`, await p.eval(`[__tries, document.querySelector('.offline')?.textContent]`));
    await sleep(1400);
    check(await p.eval(`document.querySelector('.offline')?.textContent === 'Offline'`), `${name}: still no network`);

    // Sent with the mouse: the hint of whatever stands there now doesn't cover what is said under the message.
    if (!touch) {
      await p.click('.pane.focused .composer textarea'); await p.type('Beans need poles');
      const b = await p.box('.pane.focused .composer [aria-label="Send"]');
      await p.mouse(b.cx, b.cy);
      await sleep(1200);
      const under = await p.eval(`(() => { const e = document.querySelector('.pane.focused .msg-state'), r = e?.getBoundingClientRect(); return { says: e?.innerText.trim(), hint: document.querySelector('.tooltip')?.innerText ?? '' }; })()`);
      check(under.says === 'Waiting for the network' && !under.hint, `${name}: no hint nobody asked for lies over it`, under);
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.cx, y: b.cy - 200 }); await sleep(100);
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.cx, y: b.cy }); await sleep(700);
      check(await p.eval(`!!document.querySelector('.tooltip')`), `${name}: pointed at again, the button says what it does`);
      await p.eval(`__mod('lib/outbox.ts').then((m) => m.dropAll('${SID}'))`);
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 720, y: 300 }); await sleep(300);
    }

    // What can't get better by itself says what to do, once pressed. (Nothing tries again meanwhile and says otherwise.)
    await p.eval(`__mod('lib/backend.ts').then(({ backend: b }) => { clearTimeout(b.retryTimer); b.generation++; })`);
    await p.eval(`__mod('lib/store.ts').then((m) => m.setState('conn', 'error', 'This device was removed. Pair again.'))`);
    if (await p.eval(`__mod('lib/store.ts').then((m) => m.state.conn.state === 'offline')`)) {
      check(await p.eval(`document.querySelector('.offline.warn')?.textContent === "Can't connect"`), `${name}: a pairing that ended is not "Offline"`);
      await p.click('.offline');
      await p.waitFor(`document.querySelector('.conn-pop')`, 2000).catch(() => {});
      await sleep(500);
      const pop = await p.eval(`(() => { const e = document.querySelector('.conn-pop'), r = e?.getBoundingClientRect(); return e && { text: e.innerText, fits: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight + 1, at: [r.left, r.right, r.bottom, innerWidth, innerHeight], acts: [...e.querySelectorAll('.conn-actions button')].map((b) => b.textContent.trim()) }; })()`);
      check(pop?.fits && /needs to pair again/.test(pop.text) && pop.acts[0] === 'Pair again', `${name}: pressed, it says what happened and offers the way out`, pop);
      await p.shot(`${SHOTS}/offline-${name}-pairing.png`);
      await p.key('Escape', 'Escape', 0, 27);
    }

    await mock('/__mock/drop?for=0');
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await p.waitFor(`!document.querySelector('.offline')`, 3000).catch(() => {});
    await sleep(500);
    check(!(await words(p)).length && JSON.stringify(await rects(p, still)) === JSON.stringify(before), `${name}: with the network the word is gone, and all is where it was`, { words: await words(p), before, now: await rects(p, still) });
    check(await bell() === news, `${name}: the bell is as it was`, await bell());

    // Opened without a network: one sign of life, then what is wrong, and that stays while it tries again.
    // (Every change is noted: where the answer is quick, the first word stands for a few milliseconds only.)
    await away(9000);
    await conn(p, false);
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__seen = []; new MutationObserver(() => { const s = document.querySelector('.connect-screen'); if (!s) return; const now = [s.querySelector('h1').textContent, s.querySelectorAll('.tess').length, [...s.querySelectorAll('button')].map((b) => b.textContent.trim()).join()].join('|'); if (now !== __seen.at(-1)) __seen.push(now); }).observe(document, { subtree: true, childList: true, characterData: true });` });
    await p.reload(500);
    await p.waitFor(`document.querySelector('.connect-screen h1')?.textContent === "Can't reach your server"`, 6000).catch(() => {});
    await p.shot(`${SHOTS}/offline-${name}-start.png`);
    await p.waitFor(`document.querySelector('.pane.focused')`, 30000).catch(() => {});
    const seen = await p.eval('__seen');
    check(seen[0]?.startsWith('Connecting to ') && seen.every((s) => Number(s.split('|')[1]) <= 1) && seen.some((s) => s.split('|')[1] === '1'), `${name}: one sign of life while it connects`, seen);
    const failed = seen.slice(seen.findIndex((s) => s.startsWith("Can't")));
    check(failed.length && failed.every((s) => /^Can't reach your server\|\d\|Retry now/.test(s)), `${name}: what is wrong stays there while it tries again`, seen);
    check(!/\d+ ?s\b/.test(seen.join()), `${name}: no seconds are counted`);

    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }

  // What is pressed meanwhile is done when the network is back, however long that takes. Until then the chat says that it waits.
  for (const [name, w, h, touch, theme, long] of [['cover', 344, 882, true, 'light', 1500], ['desktop', 1440, 900, false, 'dark', 21500]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    let c = await wsClient('Elsewhere');
    const ids = {}, waits = (what) => `${what} waits for the network`;
    for (const title of ['Build', 'Kept', 'Named', 'Shelved', 'Gone']) ids[title] = (await c.rpc('create_session', { title })).result.id;
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Pressed ${name}`);
    await p.theme(theme);
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${ids.Build}', { pane: m.workspace.focused() }))`);
    await c.rpc('mock_composer', { hold_step: ids.Build });
    const stop = async () => { const b = await p.box('.pane.focused .send-btn.stop'); await p[touch ? 'tap' : 'mouse'](b.cx, b.cy); };
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop:not(:disabled)') && document.querySelector('.pane.focused .turn-fold-now') && __mod('lib/send.ts').then((m) => m.outbox.get())`, 20000);
    await sleep(600);
    await away(120000);
    await conn(p, false);
    await stop();
    await sleep(500);
    const turn = () => p.eval(`(() => { const pane = document.querySelector('.pane.focused'), b = pane.querySelector('.send-btn.stop'); return [pane.querySelector('.turn-fold-now')?.textContent, b?.disabled && b.ariaLabel]; })()`);
    check((await turn()).every((t) => t === waits('Stop')), `${name}: Stop: the turn's line and the button say at once that it waits`, await turn());
    await p.shot(`${SHOTS}/offline-${name}-stop.png`);
    await p.eval(`__mod('lib/actions.ts').then((m) => { void m.setPinned('${ids.Kept}', true); void m.renameSession('${ids.Named}', 'A new name'); void m.setArchived('${ids.Shelved}', true); void m.deleteSession('${ids.Gone}'); })`);
    await p.waitFor(`document.querySelector('.modal .btn-danger, .modal .btn.danger')`, 4000);
    await p.click('.modal :is(.btn-danger, .btn.danger)');
    await sleep(long);
    const said = await p.eval(`__mod('lib/chatState.ts').then((m) => ${JSON.stringify(Object.values(ids))}.map((id) => m.chatState(id)?.words ?? ''))`);
    check(JSON.stringify(said) === JSON.stringify(['Stop', 'Pin', 'New name', 'Archive', 'Delete'].map(waits)), `${name}: so does each chat in the list, ${Math.round(long / 1000)} s later`, said);
    if (!touch) {
      const rows = await p.eval(`Object.fromEntries([...document.querySelectorAll('.sidebar .srow-chat')].filter((r) => r.getClientRects().length).map((r) => [r.querySelector('.srow-title')?.textContent, r.querySelector('.state-words')?.textContent]))`);
      check(rows.Build === waits('Stop') && rows.Named === waits('New name') && rows.Gone === waits('Delete'), `${name}: …where it can be read`, rows);
    }
    check(!(await p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText).join('|')`)), `${name}: and nothing says that it failed`, await p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText).join('|')`));
    await p.shot(`${SHOTS}/offline-${name}-pressed.png`);
    await mock('/__mock/drop?for=0');
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await sleep(1500);
    c = await wsClient('Elsewhere again');
    const list = async () => { const all = [...(await c.rpc('list_sessions', {})).result, ...(await c.rpc('list_sessions', { archived: true })).result]; return (title) => all.find((s) => s.id === ids[title]); };
    let has = await list();
    check(has('Build')?.status === 'idle' && has('Kept')?.pinned && has('Named')?.title === 'A new name' && has('Shelved')?.archived && !has('Gone'), `${name}: with the network all of it is done`, Object.keys(ids).map(has));
    check(!(await p.eval(`__mod('lib/chatState.ts').then((m) => Object.keys(m.kept?.() ?? {}).length)`)), `${name}: …and nothing waits any more`);

    // Stop is meant for the turn that ran: one that began meanwhile goes on.
    await c.rpc('mock_composer', { hold_step: ids.Build });
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop:not(:disabled)')`, 8000);
    await sleep(600);
    await away(120000);
    await conn(p, false);
    await stop();
    await p.eval(`__mod('lib/backend.ts').then(({ backend: b }) => { clearTimeout(b.retryTimer); b.generation++; })`);
    await mock('/__mock/drop?for=0');
    c = await wsClient('Elsewhere once more');
    await c.rpc('mock_composer', { release_step: ids.Build });
    for (let i = 0; i < 80 && (await list())('Build').status !== 'idle'; i++) await sleep(100);
    await sleep(300);
    await c.rpc('mock_composer', { hold_step: ids.Build });
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await sleep(1500);
    has = await list();
    check(has('Build')?.status === 'running' && await p.eval(`!!document.querySelector('.pane.focused .send-btn.stop:not(:disabled)')`), `${name}: a turn that began meanwhile isn't stopped`, has('Build'));
    check(await p.eval(`[...document.querySelectorAll('.toast')].some((t) => /“Build” went on meanwhile and wasn’t stopped/.test(t.innerText) && /Stop/.test(t.querySelector('button')?.innerText))`), `${name}: …and it says so, with Stop beside it`, await p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText).join('|')`));
    await p.shot(`${SHOTS}/offline-${name}-went-on.png`);
    await c.rpc('mock_composer', { release_step: ids.Build });

    // Read back to the first of what is here: the messages before it come by themselves once there is a network.
    const tall = (await c.rpc('mock_session', { title: 'Moving house', entries: Array.from({ length: 150 }, (_, i) => [{ kind: 'user', text: `And box ${i + 1}?` }, { kind: 'assistant', text: 'That one goes to the kitchen. '.repeat(5) }]).flat() })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${tall}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .load-more')`, 15000);
    await sleep(800);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.toasts().forEach((t) => m.dismissToast(t.id)))`);
    const here = () => p.eval(`__mod('lib/store.ts').then((m) => { const t = document.querySelector('.pane.focused .transcript'), at = t.getBoundingClientRect().top, e = [...t.querySelectorAll('.item-user')].find((x) => x.getBoundingClientRect().bottom > at + 8);
      return { has: m.state.sessions['${tall}'].entries.length, line: t.querySelector('.load-more')?.innerText.trim(), row: e.innerText.trim(), top: Math.round(e.getBoundingClientRect().top - at) }; })`);
    await away(120000);
    await conn(p, false);
    await readEarlier(p);
    // (What is loaded and not drawn yet comes first.)
    for (let i = 0; i < 6 && /Show earlier/.test((await here()).line); i++) await readEarlier(p);
    await sleep(2500);
    const before = await here();
    check(before.line === 'Waiting for the network', `${name}: at the top of what is here it says that it waits`, before);
    await p.shot(`${SHOTS}/offline-${name}-earlier.png`);
    await mock('/__mock/drop?for=0');
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await sleep(3000);
    const after = await here();
    check(after.has > before.has && after.row === before.row && Math.abs(after.top - before.top) <= 2, `${name}: with the network the ones before come by themselves, and what is read stays where it is`, { before, after });
    check(!(await p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText).join('|')`)), `${name}: …without a word about it`);

    // A step that ended meanwhile says how long it took, not how long the network was away.
    c = await wsClient('Elsewhere, last');
    const tests = (await c.rpc('create_session', { title: 'Tests' })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${tests}', { pane: m.workspace.focused() }))`);
    await c.rpc('send', { session_id: tests, content: [{ type: 'text', text: 'run the tests' }] });
    await p.waitFor(`__mod('lib/store.ts').then((m) => Object.values(m.state.sessions['${tests}']?.running ?? {}).length)`, 20000);
    await away(120000);
    await conn(p, false);
    await sleep(9000);
    // (Each question has its answer when the server is done with it: the chat's can be there before the list of the chats.)
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => { const { call } = backend; backend.call = async function (req, ...rest) { const answer = await call.call(this, req, ...rest); if (/^list_session/.test(req.method)) await new Promise((r) => setTimeout(r, 800)); return answer; }; })`);
    await mock('/__mock/drop?for=0');
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await p.waitFor(`document.querySelector('.pane.focused .turn-foot.last') && __mod('lib/store.ts').then((m) => !m.isBusy(m.state.sessions['${tests}'].info))`, 20000);
    await sleep(500);
    await unfold(p);
    await sleep(500);
    const took = await p.eval(`[...document.querySelectorAll('.pane.focused .tool')].map((e) => e.innerText.replace(/\\s+/g, ' '))`);
    check(took.length && took.every((t) => /\b[1-6]s\b/.test(t)), `${name}: a step that ended meanwhile says how long it took`, took);

    // What came with the chat's end in view has been seen: to somebody who goes up from there it isn't new.
    c = await wsClient('Elsewhere, at the end');
    const beds = (await c.rpc('mock_session', { title: 'Beds', entries: Array.from({ length: 12 }, (_, i) => [{ kind: 'user', text: `And bed ${i + 1}?` }, { kind: 'assistant', text: 'Beans there, the soil is rested. '.repeat(8) }]).flat() })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${beds}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('.pane.focused .transcript .item-user').length > 5`, 15000);
    await sleep(600);
    await away(120000);
    await conn(p, false);
    for (const n of [13, 14, 15]) {
      await p.click('.pane.focused .composer textarea');
      await p.type(`Think in parts: bed ${n}?`);
      const b = await p.box('.pane.focused .composer [aria-label="Send"]');
      await p[touch ? 'tap' : 'mouse'](b.cx, b.cy);
      await sleep(400);
    }
    const end = () => p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return { below: Math.round(t.querySelector('.transcript-end').getBoundingClientRect().top - t.getBoundingClientRect().bottom), reading: t.hasAttribute('data-reading'), way: document.querySelector('.pane.focused .jump-latest')?.innerText.trim() ?? '' }; })()`);
    const up = async (by) => { const b = await p.box('.pane.focused .transcript'); await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: b.cx, y: b.cy, deltaX: 0, deltaY: -by }); await sleep(500); };
    await up(40);
    await mock('/__mock/drop?for=0');
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await conn(p, true);
    await p.waitFor(`document.querySelector('.pane.focused .transcript').textContent.includes('raise it back to 30 s') && __mod('lib/store.ts').then((m) => !m.isBusy(m.state.sessions['${beds}'].info))`, 60000);
    await sleep(800);
    const came = await end();
    await up(400);
    const higher = await end();
    check(came.reading && came.below <= 0 && !came.way && higher.below > 0 && higher.way === 'Latest', `${name}: an answer that came with the end in view isn't new to who goes up from there`, { came, higher });
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
    c.close();
  }
  finish();
});
