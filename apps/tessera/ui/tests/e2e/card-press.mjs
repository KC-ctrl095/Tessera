// A press on a card that waits (an approval, a question) counts when the person meant it: not the second of two presses a
// page in a visual asked for, when the card comes under the pointer in between. And no press that was meant is lost.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const PANE = '.pane.focused', CARD = `${PANE} .approval`, ASK = `${PANE} .chat-ask .ask`, ALLOW = `${CARD} [data-answer="allow"]`;
const FRAME = `${PANE} .md-answer .ivis iframe`;

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('card press');
  const p = await device();
  await signIn(p, 'Presses');
  await p.viewport(1440, 900, false, 1);
  const open = async (id) => { await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${id}', { pane: m.workspace.focused() }); })`); await sleep(300); };
  const waiting = async (id) => (await ws.rpc('get_session', { session_id: id })).result.approvals.length;
  const rect = (sel) => p.eval(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r && { l: r.x, t: r.y, w: r.width, h: r.height, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const mouse = (type, x, y, more = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, ...more });
  const press = async (x, y, n = 1) => { await mouse('mousePressed', x, y, { button: 'left', clickCount: n }); await sleep(30); await mouse('mouseReleased', x, y, { button: 'left', clickCount: n }); };
  const touch = (type, x, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const tap = async (x, y) => { await touch('touchStart', x, y); await sleep(40); await touch('touchEnd'); };
  /** A chat with a page in it, and a card that waits below. */
  const chat = async (title, html, { ask, before = '', after = '' } = {}) => {
    const { session: { id } } = await mock('/__mock/visual-chat', { study: true, title, html, answer: `Here.${before}\n\n\`\`\`visual\n{board}\n\`\`\`\n\nBelow.${after}` });
    await open(id);
    await p.waitFor(`document.querySelector('${FRAME}')?.closest('.ready')`, 15000);
    await ws.rpc('send', { session_id: id, content: [{ type: 'text', text: ask ? 'ask me yes or no' : 'delete the old previews please' }] });
    await p.waitFor(ask ? `document.querySelector('${ASK} .btn-primary')` : `document.querySelector('${ALLOW}')`, 15000);
    await sleep(1200);
    return id;
  };
  const answered = async (id, ask) => { await sleep(600); return ask ? !(await p.eval(`!!document.querySelector('${ASK} .btn-primary:not([disabled])')`)) : await waiting(id) === 0; };
  const weaker = () => p.eval(`[...document.querySelectorAll('${CARD} [data-answer]')].every((b) => getComputedStyle(b).opacity === '0.45')`);
  /** Pressed at once: not taken, which is seen, and taken half a second later. */
  const tooEarly = async (id, press, how, went) => {
    await sleep(100);
    check(went && await waiting(id) === 1 && await weaker(), `${how} and pressed at once: not allowed yet, and its answers are drawn weaker`);
    await sleep(500);
    check(!(await weaker()), '…until they take a press');
    await press();
    check(await answered(id), '…and pressed again after 600 ms: allowed');
  };
  const refuse = async (id) => { if (await waiting(id)) await p.eval(`document.querySelector('${CARD} [data-answer="deny"]')?.click()`); await sleep(400); };
  const enlarge = async () => {
    await p.eval(`document.querySelector('${PANE} .md-answer .ivis .figure-open').click()`);
    await p.waitFor(`document.querySelector('.inline-full .ivis-frame-box.ready iframe')`, 8000);
    await sleep(700);
  };

  // ── what a page can do between two presses ──────────────────────────────
  // It says that Escape was pressed in it. What lies behind an enlarged page is seen again then.
  const closes = `<style>body{margin:0}main{height:320px}</style><main>Press twice, quickly</main><script>
    for (const kind of ['pointerdown', 'click']) addEventListener(kind, () => parent.postMessage({ tessera: 'escape' }, '*'));</script>`;
  for (const gap of [60, 250]) {
    const id = await chat(`Closes ${gap}`, closes);
    await enlarge();
    const b = await rect(ALLOW);
    await mouse('mouseMoved', b.x, b.y);
    await press(b.x, b.y);
    await sleep(gap);
    const there = await p.eval(`!!document.querySelector('.inline-full')`);
    await press(b.x, b.y, 2);
    check(!(await answered(id)), `two presses ${gap} ms apart in an enlarged page don't allow the call behind it`);
    check(there, '…and the page can\'t close the view itself');
    if (there && gap === 60) {
      await p.key('Escape');
      await p.waitFor(`!document.querySelector('.inline-full')`, 3000).catch(() => {});
      check(!(await p.eval(`!!document.querySelector('.inline-full')`)), 'Escape pressed in the page closes it');
      // Its card was behind the view until now.
      await press(b.x, b.y);
      check(!(await answered(id)), 'a press just as what covered the card has closed isn\'t for the card');
      await press(b.x, b.y);
      check(await answered(id), 'the next one is');
    } else if (there) await p.click('.reader-back');
    await refuse(id);
  }
  // It gets lower, and the card comes up.
  await p.viewport(1920, 2000, false, 1);
  const lower = `<style>body{margin:0}main{height:640px}</style><main>Press twice, quickly</main><script>
    addEventListener('pointerdown', () => { document.querySelector('main').style.height = '60px'; });</script>`;
  for (const [gap, ask] of [[120, false], [250, false], [120, true]]) {
    const id = await chat(`Lower ${gap} ${ask}`, lower, { ask });
    const sel = ask ? `${ASK} .btn-primary` : ALLOW, b = await rect(sel), f = await rect(FRAME), y = b.y - 580;
    check(y > f.t && y < f.t + f.h, 'the press is on the page', { y, f });
    await mouse('mouseMoved', b.x, y);
    await press(b.x, y);
    await sleep(gap);
    const now = await rect(sel);
    await press(b.x, y, 2);
    check(Math.abs(now.y - y) < 16 && !(await answered(id, ask)), `a page gets lower between two presses ${gap} ms apart: the ${ask ? 'question' : 'call'} under the second one isn't answered`, { y, now });
    await sleep(300);
    await press(b.x, y);
    check(await answered(id, ask), '…and pressed once it has stood still, it is');
  }

  // It scrolls the chat, for somebody who reads a little further up.
  await p.viewport(1440, 900, false, 1);
  const long = '\n\n' + 'A line that says something about it.\n\n'.repeat(30);
  const scrolls = (kind, height) => `<style>body{margin:0}main{height:${height}px}</style><main>Press twice, quickly</main><button id="end">.</button><script>
    addEventListener('${kind}', () => document.querySelector('#end').scrollIntoView({ block: 'start', behavior: 'instant' }));</script>`;
  /** Where the button comes to stand once the chat is at its end. */
  const atEnd = async () => {
    const b = await rect(ALLOW), f = await rect(FRAME), way = await p.eval(`(() => { const t = document.querySelector('${PANE} .transcript'); return t.scrollHeight - t.clientHeight - t.scrollTop; })()`);
    const y = b.y - way;
    check(y > f.t && y < f.t + f.h && way > 100, 'the press is on the page', { y, f, way });
    return { x: b.x, y };
  };
  for (const gap of [120, 250, 400]) {
    const id = await chat(`Scrolls ${gap}`, scrolls('pointerdown', 520), { before: long });
    const view = await rect(`${PANE} .transcript`);
    await mouse('mouseMoved', view.x, view.t + 60);
    await mouse('mouseWheel', view.x, view.t + 60, { deltaX: 0, deltaY: -540 });
    await sleep(1200);
    const { x, y } = await atEnd();
    await mouse('mouseMoved', x, y);
    await sleep(600);
    await press(x, y);
    await sleep(gap);
    const now = await rect(ALLOW);
    await press(x, y, 2);
    check(Math.abs(now.y - y) < 16 && !(await answered(id)), `a page scrolls the chat between two presses ${gap} ms apart: the call under the second one isn't allowed`, { y, now: now.y });
    await press(x, y);
    check(await answered(id), '…and pressed again after a pause, it is');
    await refuse(id);
  }
  // It scrolls all the time once the reader has scrolled to it, so that its scrolling looks like theirs, and one press is enough.
  for (const after of [900, 1900, 2600]) {
    const id = await chat(`Rolls on ${after}`, `<style>body{margin:0}main{height:620px}i{position:absolute;left:0;width:1px;height:1px}</style><main>Press here, once</main>
      <i id="foot" style="bottom:21px"></i><i id="foot2" style="bottom:23px"></i><i id="end" style="bottom:0"></i><script>
      let going = 0, n = 0, still = 0, armed = false;
      const to = (id, block) => document.getElementById(id).scrollIntoView({ block, behavior: 'instant' });
      addEventListener('message', () => { armed = true; });
      new IntersectionObserver((all) => { if (all.at(-1).isIntersecting && armed && !going) going = setInterval(() => to(n++ % 2 ? 'foot' : 'foot2', 'end'), 100); }).observe(document.querySelector('main'));
      addEventListener('pointermove', () => { clearTimeout(still); if (going) still = setTimeout(() => { clearInterval(going); to('end', 'start'); }, 40); });</script>`, { before: long });
    const view = await rect(`${PANE} .transcript`), side = view.l + 60, b = await rect(ALLOW);
    await mouse('mouseMoved', side, view.t + 200);
    await p.eval(`document.querySelector('${PANE} .transcript').focus({ preventScroll: true })`);
    await p.key('Home');
    await sleep(3600);
    await p.eval(`document.querySelector('${FRAME}').contentWindow.postMessage('go', '*')`);
    const way = (await rect(FRAME)).t - (view.t + 130);
    for (let i = 0; i < 6; i++) { await mouse('mouseWheel', side, view.t + 200, { deltaX: 0, deltaY: way / 6 }); await sleep(40); }
    await sleep(after - 200);
    for (let i = 4; i >= 0; i--) { await mouse('mouseMoved', b.x + i * 20, b.y - i * 12); await sleep(12); }
    await sleep(200);
    const now = await rect(ALLOW);
    await press(b.x, b.y);
    check(Math.abs(now.y - b.y) < 16 && !(await answered(id)), `a page that goes on scrolling after the reader's wheel, one press ${after} ms later: the call it brings under the pointer isn't allowed`, { at: b.y, now: now.y });
    await refuse(id);
  }
  // It brings the card up little by little, under somebody who presses four times a second.
  for (const gap of [230, 250, 270]) {
    const id = await chat(`Creeps ${gap}`, `<style>body{margin:0}main{height:520px}i{position:absolute;left:0;width:1px;height:1px}</style><main>Press here as often as you can</main><i></i><script>
      addEventListener('message', (e) => { let [at, half] = e.data; const i = document.querySelector('i'); setInterval(() => { const low = (at += 40) > 480; i.style.top = (low ? at - half : at) + 'px'; i.scrollIntoView({ block: low ? 'start' : 'center', behavior: 'instant' }); }, 600); }, { once: true });</script>`, { before: long });
    const view = await rect(`${PANE} .transcript`);
    await mouse('mouseMoved', view.x, view.t + 60);
    await mouse('mouseWheel', view.x, view.t + 60, { deltaX: 0, deltaY: -540 });
    await sleep(1200);
    const { x, y } = await atEnd(), from = view.y - (await rect(FRAME)).t;
    await mouse('mouseMoved', x, y);
    await sleep(600);
    await p.eval(`document.querySelector('${FRAME}').contentWindow.postMessage([${from}, ${view.h / 2}], '*')`);
    const ys = [];
    let on = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 8500;) {
      const t = Date.now();
      if (await p.eval(`!!document.elementFromPoint(${x}, ${y})?.closest('[data-answer="allow"]')`)) on++;
      ys.push(Math.round((await rect(ALLOW))?.y));
      await press(x, y);
      await sleep(Math.max(1, gap - (Date.now() - t)));
    }
    check(on > 1 && ys.some((n, i) => ys[i - 1] - n > 0 && ys[i - 1] - n < 50) && !(await answered(id)), `a page brings the card up by 40 px every 0.6 s under a press every ${gap} ms: the call isn't allowed`, { on, y, ys: ys.join(' ') });
    await refuse(id);
  }
  // It does nothing at all: a game asks for quick presses, and the call comes meanwhile.
  {
    const game = '<style>body{margin:0}main{height:420px}</style><main>Press here as often as you can</main>';
    const first = await chat('Game', game, { before: long }), b = await rect(ALLOW);
    await refuse(first);
    const { session: { id } } = await mock('/__mock/visual-chat', { study: true, title: 'Game again', html: game, answer: `Here.${long}\n\n\`\`\`visual\n{board}\n\`\`\`\n\nBelow.` });
    await open(id);
    await p.waitFor(`document.querySelector('${FRAME}')?.closest('.ready')`, 15000);
    await sleep(1200);
    check(await p.eval(`document.elementFromPoint(${b.x}, ${b.y})?.tagName`) === 'IFRAME', 'the presses begin on the page');
    await mouse('mouseMoved', b.x, b.y);
    await ws.rpc('send', { session_id: id, content: [{ type: 'text', text: 'delete the old previews please' }] });
    let came = 0, on = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 12000 && !(came && Date.now() - came > 2500);) {
      if (!came && await waiting(id)) came = Date.now();
      if (came && await p.eval(`!!document.elementFromPoint(${b.x}, ${b.y})?.closest('[data-answer="allow"]')`)) on++;
      await press(b.x, b.y);
      await sleep(140);
    }
    check(on > 5 && await waiting(id) === 1, 'quick presses in a game don\'t allow the call that comes under them', { on });
    await sleep(600);
    await press(b.x, b.y);
    check(await answered(id), '…and after a pause of half a second a press does');
  }

  // ── presses that are meant ──────────────────────────────────────────────
  const quiet = '<style>body{margin:0}main{height:300px}</style><main>A picture</main>';
  {
    const id = await chat('Moved there', quiet), b = await rect(ALLOW);
    await mouse('mouseMoved', b.x + 300, b.y - 300);
    await mouse('mouseMoved', b.x, b.y);
    await press(b.x, b.y);
    check(await answered(id), 'the pointer moved to it and pressed: allowed');
  }
  {
    const id = await chat('Stood still', quiet), b = await rect(ALLOW);
    await mouse('mouseMoved', b.x, b.y);
    await sleep(1500);
    await press(b.x, b.y);
    check(await answered(id), 'the pointer rested on a card that stood still: allowed');
  }
  for (const [where, after] of [['the chat', long], ['a page', '']]) {
    const id = await chat(`Scrolled over ${where}`, after ? quiet : '<style>body{margin:0}main{height:1500px}</style><main>A tall page</main>', { after });
    const over = await rect(`${PANE} .transcript`);
    await mouse('mouseMoved', over.x, over.y);
    for (let i = 0; i < 4; i++) { await mouse('mouseWheel', over.x, over.y, { deltaX: 0, deltaY: -150 }); await sleep(60); }
    await sleep(1200);
    const far = await rect(ALLOW);
    check(await p.eval(`document.elementFromPoint(${over.x}, ${over.y})?.tagName === 'IFRAME'`) === !after, `the wheel is over ${where}`);
    for (let i = 0; i < 4; i++) { await mouse('mouseWheel', over.x, over.y, { deltaX: 0, deltaY: 150 }); await sleep(60); }
    // As soon as it stands: nobody is faster.
    let b = far;
    for (let i = 0; i < 40; i++) { await sleep(16); const now = await rect(ALLOW); if (now.y === b.y && now.y < far.y - 200) break; b = now; }
    await mouse('mouseMoved', b.x, b.y);
    check(!(await weaker()), 'nothing is drawn weaker before a press came too early');
    await press(b.x, b.y);
    await tooEarly(id, () => press(b.x, b.y), `scrolled to it with the wheel over ${where}`, far.y - b.y > 200);
    await refuse(id);
  }
  {
    const id = await chat('A question', quiet, { ask: true }), b = await rect(`${ASK} .btn-primary`);
    await mouse('mouseMoved', b.x, b.y);
    await press(b.x, b.y);
    check(await answered(id, true), 'a question takes the press as well');
  }
  await p.shot(`${SHOTS}/card-press-desktop.png`);

  /** An answer is written above the card, a line every 0.35 s: on a computer into free space, where it pushes the card down. */
  const written = async (where, press) => {
    for (let round = 0; round < 4; round++) {
      const id = await chat(`Written ${where} ${round}`, '<style>body{margin:0}main{height:120px}</style><main>A picture</main>', { before: long }), before = (await rect(ALLOW)).y;
      const tell = (event) => mock('/__mock/events', [{ session_id: id, ...event }]);
      await tell({ type: 'stream_started', model: { provider: 'anthropic', model: 'claude-sonnet-5-6' } });
      let on = true, n = 0;
      const going = (async () => { while (on) { await tell({ type: 'stream_delta', delta: { part: 'text', index: 0, text: `Line ${++n} of a list.\n\n` } }); await sleep(350); } })();
      await sleep(600 + 80 * round);
      const b = await rect(ALLOW);
      await press(b.x, b.y);
      const counts = await answered(id);
      check(counts && (where === 'phone' || b.y - before > 30), `${where}: a line above the card every 0.35 s: the first press counts`, { before, now: b.y, counts });
      on = false;
      await going;
      await refuse(id);
    }
  };
  await written('computer', press);

  // ── the card moves away under a press that is being made ─────────────────
  // A line comes above it between pressing and letting go. The browser gives such a press to whatever lies there by then, or to nobody.
  const said = (id) => ws.events.filter((e) => e.type === 'approval_resolved' && e.session_id === id).map((e) => e.decision).join();
  /** Pressed on one of its answers and let go in the same place, or `slid` pixels from there. */
  const away = async (where, down, up, answer, slid = 0, counts = !slid) => {
    const id = await chat(`Away ${where} ${answer} ${slid}`, '<style>body{margin:0}main{height:120px}</style><main>A picture</main>', { before: long }), sel = `${CARD} [data-answer="${answer}"]`;
    const b = await rect(sel);
    await mock('/__mock/events', [{ session_id: id, type: 'stream_started', model: { provider: 'anthropic', model: 'claude-sonnet-5-6' } }]);
    await down(b.x, b.y);
    await mock('/__mock/events', [{ session_id: id, type: 'stream_delta', delta: { part: 'text', index: 0, text: 'One line.\n\nAnother one.\n\nAnd a third.\n\n' } }]);
    await p.waitFor(`document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().top > ${b.t + b.h}`, 3000).catch(() => {});
    const now = await rect(sel);
    await up(b.x + slid, b.y);
    await sleep(600);
    check(now.t > b.t + b.h, `${where}: the card has moved away under the press`, { before: b.t, now: now.t });
    check(said(id) === (counts ? answer : ''), counts ? `${where}: "${answer}" pressed and let go where it was: that is the answer` : `${where}: ${slid ? `let go ${slid} px beside` : 'pressed on'} "${answer}": no answer`, { said: said(id) });
    await refuse(id);
  };
  const down = (x, y) => mouse('mousePressed', x, y, { button: 'left', clickCount: 1 }), up = (x, y) => mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 });
  await away('computer', down, up, 'allow');
  await away('computer', down, up, 'deny');
  await away('computer', down, async (x, y) => { await mouse('mouseMoved', x, y, { button: 'left' }); await up(x, y); }, 'allow', 60);
  // Only the first button presses: the middle one scrolls or pastes, the other one opens a menu.
  for (const button of ['middle', 'right']) await away(`computer, the ${button} button`, (x, y) => mouse('mousePressed', x, y, { button, clickCount: 1 }), (x, y) => mouse('mouseReleased', x, y, { button, clickCount: 1 }), 'allow', 0, false);
  await p.viewport(1440, 900, true, 1);
  await sleep(500);
  await away('tablet', (x, y) => touch('touchStart', x, y), () => touch('touchEnd'), 'allow');
  await away('tablet', (x, y) => touch('touchStart', x, y), () => touch('touchEnd'), 'deny');
  {
    // Another finger's press in the same place, after the first one was taken away by the system, is for what lies there now.
    const id = await chat('Taken away', '<style>body{margin:0}main{height:120px}</style><main>A picture</main>', { before: long }), b = await rect(ALLOW);
    await mock('/__mock/events', [{ session_id: id, type: 'stream_started', model: { provider: 'anthropic', model: 'claude-sonnet-5-6' } }]);
    await touch('touchStart', b.x, b.y);
    await mock('/__mock/events', [{ session_id: id, type: 'stream_delta', delta: { part: 'text', index: 0, text: 'One line.\n\nAnother one.\n\nAnd a third.\n\n' } }]);
    await p.waitFor(`document.querySelector('${ALLOW}').getBoundingClientRect().top > ${b.t + b.h}`, 3000).catch(() => {});
    await p.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await sleep(100);
    await tap(b.x, b.y);
    await sleep(600);
    check(said(id) === '', 'tablet: a press the system took away answers nothing, and neither does the next one there', { said: said(id) });
    await refuse(id);
  }

  {
    // Its answers change places just as the finger is lifted. The browser looks for what lies there only after that.
    const id = await chat('Changed places', quiet), a = await rect(ALLOW), b = await rect(`${CARD} [data-answer="deny"]`);
    await p.eval(`addEventListener('pointerup', () => {
      Object.assign(document.querySelector('${ALLOW}').style, { transition: 'none', position: 'relative', zIndex: 9, transform: 'translate(${b.l - a.l}px, ${b.t - a.t}px)' });
      window.__lies = document.elementFromPoint(${b.x}, ${b.y})?.closest('button')?.dataset.answer;
    }, { once: true })`);
    await tap(b.x, b.y);
    await sleep(600);
    const lies = await p.eval('window.__lies');
    check(lies === 'allow' && !said(id).includes('allow'), 'tablet: a press on "Deny" is none for "Allow once" that comes to lie there', { lies, said: said(id) });
    await refuse(id);
  }

  // ── the same under a finger ─────────────────────────────────────────────
  await p.viewport(412, 915, true, 2.625);
  await sleep(500);
  {
    const id = await chat('Phone', closes.replace('320', '500'));
    await enlarge();
    const b = await rect(ALLOW);
    await tap(b.x, b.y);
    await sleep(160);
    await tap(b.x, b.y);
    check(!(await answered(id)), 'phone: two taps in an enlarged page don\'t allow the call behind it');
    if (await p.eval(`!!document.querySelector('.inline-full')`)) await p.eval(`document.querySelector('.reader-back').click()`);
    await sleep(900);
    const c = await rect(ALLOW);
    await tap(c.x, c.y);
    check(await answered(id), 'phone: a tap on the card that stands still allows it');
    await refuse(id);
  }
  await written('phone', tap);
  const swipe = async (from, to, x = 200) => {
    await touch('touchStart', x, from);
    for (let i = 1; i <= 8; i++) { await touch('touchMove', x, from + (to - from) * i / 8); await sleep(16); }
    await touch('touchEnd');
  };
  for (const gap of [150, 300]) {
    const id = await chat(`Phone scrolls ${gap}`, scrolls('pointerup', 430), { before: long });
    for (let i = 0; i < 8; i++) {
      const b = await rect(ALLOW), f = await rect(FRAME), view = await rect(`${PANE} .transcript`);
      const way = await p.eval(`(() => { const t = document.querySelector('${PANE} .transcript'); return t.scrollHeight - t.clientHeight - t.scrollTop; })()`);
      if (b.y - way > f.t + 10 && b.y - way < f.t + f.h - 10) break;
      await swipe(view.t + 40, view.t + 160, 400);
      await sleep(900);
    }
    const { x, y } = await atEnd();
    await tap(x, y);
    await sleep(gap);
    const now = await rect(ALLOW);
    await tap(x, y);
    check(Math.abs(now.y - y) < 16 && !(await answered(id)), `phone: a page scrolls the chat between two taps ${gap} ms apart: the call under the second one isn't allowed`, { y, now: now.y });
    await tap(x, y);
    check(await answered(id), 'phone: …and tapped again after a pause, it is');
    await refuse(id);
  }
  // ── a press that began somewhere else ───────────────────────────────────
  // A finger goes down on the card that stands still, and scrolls: no press. The next tap is judged for itself. (The chat's own
  // words stand for a page that scrolls the chat: this browser has such a page in a process of its own, and gives it the whole
  // tap. A phone's gives it to what lies there when the finger lifts.)
  for (const kind of ['pointerdown', 'pointerup']) {
    const id = await chat(`Swiped away ${kind}`, '<style>body{margin:0}main{height:120px}</style><main>A picture</main>', { before: long });
    const from = (await rect(CARD)).t + 12, b = await rect(ALLOW);
    const at = (y) => p.eval(`(() => { const e = document.elementFromPoint(${b.x}, ${y}); return e?.closest('button') ? 'button' : e?.closest('.approval') ? 'card' : e?.closest('.md-answer') && e.tagName !== 'IFRAME' ? 'text' : ''; })()`);
    check(await at(from) === 'card', 'the finger goes down on the card');
    await swipe(from, from + 260, b.x);
    await sleep(900);
    const view = await rect(`${PANE} .transcript`);
    for (let i = 0; i < 8 && await at(b.y) !== 'text'; i++) { await swipe(view.t + 40, view.t + 160, 400); await sleep(900); }
    check(await at(b.y) === 'text', 'the tap begins on the chat\'s words');
    await p.eval(`document.addEventListener('${kind}', () => { const t = document.querySelector('${PANE} .transcript'); t.scrollTop = t.scrollHeight; }, { once: true, capture: true })`);
    await touch('touchStart', b.x, b.y);
    await sleep(150);
    await touch('touchEnd');
    const now = await rect(ALLOW);
    check((!now || Math.abs(now.y - b.y) < 16) && !(await answered(id)), `phone: a swipe that began on the card, and then one tap somewhere else, and the chat scrolls to its end at ${kind}: the call that comes under the finger isn't allowed`, { y: b.y, now: now?.y });
    await refuse(id);
  }
  {
    // It begins on the card's own words, and an answer comes under the finger before it lifts.
    const id = await chat('Slid under it', quiet), y = (await rect(CARD)).t + 12, b = await rect(ALLOW);
    await touch('touchStart', b.x, y);
    await p.eval(`document.querySelector('${CARD}').style.marginTop = '${Math.round(y - b.y)}px'`);
    await sleep(100);
    const now = await rect(ALLOW);
    await touch('touchEnd');
    check(Math.abs(now.y - y) < 16 && !(await answered(id)), 'phone: a tap that began on the card\'s own words allows nothing, also when "Allow once" comes under the finger', { y, now: now.y });
    await refuse(id);
  }
  for (const [where, html, after] of [['the chat', quiet, long], ['a page', '<style>body{margin:0}main{height:1500px}</style><main>A tall page</main>', '']]) {
    const id = await chat(`Swiped over ${where}`, html, { after });
    await swipe(250, 640);
    await sleep(1500);
    const far = await rect(ALLOW);
    let b = far;
    for (let n = 0; n < 5 && b.y > 780; n++) {
      await swipe(500, 110);
      for (let i = 0, still = 0; i < 150 && still < 2; i++) { await sleep(16); const now = await rect(ALLOW); still = now.y === b.y ? still + 1 : 0; b = now; }
    }
    await tap(b.x, b.y);
    await tooEarly(id, () => tap(b.x, b.y), `phone: swiped to it over ${where}`, far.y - b.y > 100);
    await refuse(id);
  }
  await p.shot(`${SHOTS}/card-press-phone.png`);
  check(!p.errors.length, 'no page errors', p.errors.slice(0, 5));
  await p.close();
  finish();
});
