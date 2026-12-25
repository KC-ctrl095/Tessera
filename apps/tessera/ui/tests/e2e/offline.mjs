// Without a network the app says so once, calmly, in the bar's own space, and stays as it is: nothing lies
// over the text, nothing counts down, the bell keeps its news. A short gap is not worth a word.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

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
  finish();
});
