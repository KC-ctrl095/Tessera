// What the app says without a connection comes in two halves: a short line and a way to try again, always there, and the
// rest (what is wrong and its remedy) once it is loaded. It may be wanted when there is nothing to load it over, so
// neither an empty place nor a wrong word stands in for it.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const screen = '.connect-screen';
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const back = () => mock('/__mock/drop?for=0');
const reads = (p) => p.eval(`(() => { const s = document.querySelector('${screen}'), c = s?.querySelector('.connect-card').getBoundingClientRect(); return s && { title: s.querySelector('h1').textContent, buttons: [...s.querySelectorAll('button')].map((b) => b.textContent.trim()), spins: s.querySelectorAll('.tess').length, fits: c.left >= 0 && c.right <= innerWidth && s.scrollWidth <= s.clientWidth }; })()`);
const wrong = (p, error) => p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/backend.ts')]).then(async ([m, { backend }]) => { await backend.disconnect(); m.setState('everConnected', false); m.setState('conn', { state: 'offline', error: ${JSON.stringify(error)} }); })`);
/** Requests for a file of the app wait here until they are let through (`go`) or refused (`no`). */
async function hold(p, file) {
  const held = [];
  let open = false;
  const answer = (requestId) => p.send('Fetch.continueRequest', { requestId }).catch(() => {});
  p.on('Fetch.requestPaused', ({ requestId, request }) => {
    if (!request.url.includes(file)) return;
    open ? answer(requestId) : held.push(requestId);
  });
  await p.send('Fetch.enable', { patterns: [{ urlPattern: `*/${file}*` }] });
  return {
    held,
    go: async () => { open = true; await Promise.all(held.splice(0).map(answer)); },
    no: () => Promise.all(held.splice(0).map((requestId) => p.send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' }).catch(() => {}))),
  };
}

run(async () => {
  for (const [label, w, h, mobile] of [['cover', 344, 882, true], ['fold', 769, 693, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Part ${label}`);

    // ── an ordinary start asks for none of it ─────────────────────────────────────────────────────
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => { if (!document.querySelector('.workspace')) return; o.disconnect(); window.__early = performance.getEntriesByType('resource').filter((r) => /ConnectionDetails|SignedOut\\.tsx/.test(r.name)).length; }).observe(document, { subtree: true, childList: true }); window.__seen = []; new MutationObserver(() => { const s = document.querySelector('${screen}'), now = s && s.querySelector('h1').textContent + '|' + s.querySelectorAll('.tess').length; if (now && now !== __seen.at(-1)) __seen.push(now); }).observe(document, { subtree: true, childList: true, characterData: true });` });
    await p.reload(500);
    await p.waitFor(`window.__early !== undefined`, 20000).catch(() => {});
    check(await p.eval('window.__early') === 0, `${label}: a start with its server asks for none of it before the chats are there`, await p.eval('window.__early'));

    // ── offline at the first start, on a slow network ─────────────────────────────────────────────
    await p.waitFor(`performance.getEntriesByType('resource').some((r) => /ConnectionDetails/.test(r.name))`, 15000);
    await p.send('Network.setCacheDisabled', { cacheDisabled: true });
    const part = await hold(p, 'ConnectionDetails.tsx');
    await away(90000);
    await p.eval('window.__closed = true');
    await p.reload(300);
    await p.waitFor(`!window.__closed && document.querySelector('${screen}')`, 15000);
    await p.waitFor(`document.querySelector('${screen} h1')?.textContent === "Can't reach your server"`, 12000).catch(() => {});
    let now = await reads(p);
    const seen = await p.eval('__seen');
    check(/^Connecting to .*\|1$/.test(seen[0]), `${label}: first that it connects, with one mark`, seen);
    check(part.held.length === 1 && now?.title === "Can't reach your server" && now.buttons.join() === 'Retry now' && now.fits, `${label}: without the rest it says that it can't reach the server and offers to try again`, { now, held: part.held.length });
    for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(200); await p.shot(`${SHOTS}/connect-part-${label}-short-${theme}.png`); }

    // ── it can't be fetched at all: the same, and it isn't asked for again and again ──────────────
    await sleep(1500);
    await part.no();
    await sleep(6000);
    now = await reads(p);
    check(now?.title === "Can't reach your server" && now.buttons.join() === 'Retry now' && part.held.length === 0, `${label}: when it can't be fetched that stays, and nothing asks for it over and over`, { now, held: part.held.length });

    // ── something else is wrong: no wrong word before the right one ───────────────────────────────
    await wrong(p, "the server failed to prove its identity: its key doesn't match the one saved when pairing; pair again");
    await sleep(400);
    now = await reads(p);
    check(now?.title === "Can't connect" && part.held.length === 1, `${label}: another server at that address: at first only that it can't connect`, { now, held: part.held.length });
    await p.eval(`window.__h1 = document.querySelector('${screen} h1'); 1`);
    await part.go();
    await p.waitFor(`document.querySelector('${screen} h1')?.textContent === "The saved server key doesn't match"`, 8000).catch(() => {});
    now = await reads(p);
    check(now?.title === "The saved server key doesn't match" && now.buttons.join() === 'Pair again' && await p.eval(`document.querySelector('${screen} h1') === window.__h1 && document.querySelector('${screen}').innerText.includes('Check the address')`), `${label}: then what is wrong and what to do, in the same place`, now);
    await p.shot(`${SHOTS}/connect-part-${label}-key.png`);
    for (const [error, title, button] of [
      ['Unreachable', "Can't reach your server", 'Retry now'],
      ['This device was removed. Pair again.', 'This device needs to pair again', 'Pair again'],
    ]) {
      await wrong(p, error);
      await sleep(300);
      now = await reads(p);
      check(now?.title === title && now.buttons.join() === button, `${label}: ${title}`, now);
    }
    await wrong(p, 'Unreachable');
    await back();
    await p.eval(`__mod('lib/backend.ts').then(({ backend }) => void backend.connect())`);
    await p.waitFor(`document.querySelector('.workspace')`, 20000).catch(() => {});
    check(await p.eval(`!!document.querySelector('.workspace')`), `${label}: with the server back the chats are there`);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();

    // ── signed out on a slow network ──────────────────────────────────────────────────────────────
    const q = await device();
    await q.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await q.goto(APP, 300);
    const out = await hold(q, 'SignedOut.tsx');
    await signIn(q, `Revoked ${label}`);
    await mock(`/__mock/sign-out?device=${encodeURIComponent(`Revoked ${label}`)}`);
    await q.waitFor(`document.querySelector('.app > .splash')`, 12000).catch(() => {});
    check(await q.eval(`!!document.querySelector('.app > .splash')?.getBoundingClientRect().height && !document.querySelector('.workspace')`), `${label}: signed out, nothing of the server is left and the place isn't empty`, await q.eval('document.body.innerText'));
    await out.go();
    await q.waitFor(`document.querySelector('.signed-out')`, 12000).catch(() => {});
    check(await q.eval(`/Pair again/.test(document.querySelector('.signed-out')?.innerText ?? '')`), `${label}: then it says so and offers to pair again`);
    await q.close();
  }

  // ── the server doesn't answer at all ────────────────────────────────────────────────────────────
  // Many browsers never ask again for a file they once couldn't get: the rest waits until something answers.
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Part later');
  await p.send('Network.setCacheDisabled', { cacheDisabled: true });
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__line = false; window.__looks = 0; { const get = fetch; window.fetch = (...a) => { __looks += a[0] === location.href; return __line ? get(...a) : Promise.reject(new TypeError('Failed to fetch')); }; }` });
  const part = await hold(p, 'ConnectionDetails.tsx');
  await away(90000);
  await p.eval('window.__closed = true');
  await p.reload(300);
  await p.waitFor(`!window.__closed && document.querySelector('${screen} .btn-primary')`, 15000);
  await p.waitFor('__looks > 2', 20000).catch(() => {});
  let now = await reads(p);
  const looks = await p.eval('__looks');
  check(looks > 2 && part.held.length === 0 && now?.title === "Can't reach your server" && now.buttons.join() === 'Retry now', "nothing answers: it is looked for with each attempt, the rest isn't asked for, and the short line stands", { now, looks, held: part.held.length });
  await p.eval('window.__line = true');
  for (let i = 0; i < 80 && !part.held.length; i++) await sleep(250);
  await sleep(1500);
  check(part.held.length === 1, 'once something does it is, a single time', part.held.length);
  await part.go();
  await p.waitFor(`document.querySelector('${screen}').innerText.includes('Check that the server is running')`, 8000).catch(() => {});
  now = await reads(p);
  check(now?.title === "Can't reach your server" && now.buttons.join() === 'Retry now' && await p.eval(`document.querySelector('${screen}').innerText.includes('Check that the server is running')`), 'then it says what to look for', now);
  // A refusal is an answer: there is a line to the server.
  await p.send('Fetch.disable');
  await p.eval('window.__closed = true');
  await p.reload(300);
  await p.waitFor(`!window.__closed && document.querySelector('${screen} .btn-primary')`, 15000);
  await wrong(p, 'This device was removed. Pair again.');
  await p.waitFor(`document.querySelector('${screen} h1')?.textContent === 'This device needs to pair again'`, 8000).catch(() => {});
  now = await reads(p);
  check(now?.buttons.join() === 'Pair again', 'a server that refuses this device: what to do is there without a look', now);
  await back();
  check(!p.errors.length, 'no page errors', p.errors);
  await p.close();
  finish();
});
