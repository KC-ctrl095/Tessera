// The transcript's one view state (src/lib/viewState.ts) in a real turn: a reader away from the end
// always has the way back, a reply's opening is held however the reply arrives, and nothing moves
// under a finger. Desktop, phone and folded phone.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const T = '.pane.focused .transcript';
const t = `document.querySelector('${T}')`;
const gap = `(${t}.scrollHeight - ${t}.clientHeight - ${t}.scrollTop)`;
// Every way back the pane offers, whatever it is called.
const ways = `document.querySelectorAll('.pane.focused :is(.activity-jump, .jump-latest)').length`;
const frame = p => p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const para = i => `Paragraph ${i}. The parts list has all the repairs in order. ` + 'The larger drawings are kept in a separate chapter. '.repeat(6) + '\n\n';
const long = Array.from({ length: 36 }, (_, i) => para(i)).join('');
const wall = async (phase, opts = {}) => mock('/__mock/live-wall', { phase, ...opts });
// The reply's first paragraph, against the view: where its opening is for the reader.
const opening = p => p.eval(`(() => {
  const el = ${t}, view = el.getBoundingClientRect();
  const first = [...el.querySelectorAll('.transcript-inner > .item > .msg-assistant')].at(-1)?.querySelector('p');
  if (!first) return null;
  const r = first.getBoundingClientRect();
  return { top: r.top - view.top, pixel: 1 / devicePixelRatio, height: el.clientHeight, text: first.textContent.slice(0, 12), gap: ${gap}, ways: ${ways} };
})()`);

// Held at the top of the view: the page scrolls to the whole pixel above it, which lands on one of the screen's.
const atTop = o => o.top >= -1 && o.top < 1 + o.pixel;
// The same paragraph inside the same answer row, not just the same words on a new page.
const remember = p => p.eval(`(() => {
  const row = ${t}.querySelector('.work-stream'), answer = row.querySelector('.msg-assistant'), first = answer.querySelector('p');
  window.sameReply = () => row.isConnected && answer.parentElement === row && answer.contains(first);
})()`);
async function open(p, id, opts = {}) {
  const seeded = await wall('seed', { id, steps: 6, notes: 0, history: 20, ...opts });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${seeded.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`${t} && document.querySelector('.pane.focused .send-btn.stop') && document.querySelector('${T} .turn-fold-now')`);
  await p.eval('document.fonts.ready');
  await sleep(400);
  await p.waitFor(`${gap} <= 1`);
}
/** What the view shows under the last row: room for what comes, nothing to go back to. */
const foot = `Math.round(${t}.getBoundingClientRect().bottom - ${t}.querySelector('.transcript-end').getBoundingClientRect().top)`;
const point = p => p.eval(`(() => { const b = ${t}.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);

run(async () => {
  const ws = await wsClient('View state fixture');
  for (const [name, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 412, 915, true], ['cover', 344, 882, true]]) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
      await signIn(p, `View state ${name}`);

      // 1. Away from the end while the agent works, with the turn's line still on screen.
      await open(p, `ses_state_${name}_way`, { notes: 1 });
      const at = await point(p);
      // Where the turn's line is, against the view as it was before anything was offered (the way back takes the view's last 44 px).
      const line = `(() => { const l = document.querySelector('${T} .turn-fold-now')?.getBoundingClientRect(), v = ${t}.parentElement.getBoundingClientRect(); return !!l && l.bottom > v.top && l.top < v.bottom; })()`;
      const start = await p.eval(`${t}.scrollTop`), free = await p.eval(foot);
      await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: -60 - free });
      await sleep(400);
      const moved = start - await p.eval(`${t}.scrollTop`);
      check(moved > free + 40 && moved < free + 100 && await p.eval(line), `${name}: scrolled up a little (${moved} px), the running turn's line is still where the view was`, { moved, gap: await p.eval(gap) });
      check(await p.eval(ways) === 1, `${name}: away from the end while the agent works, there is one way back`, await p.eval(ways));
      await wall('step', { n: 2 });
      await sleep(300);
      check(await p.eval(ways) === 1, `${name}: …still there as the work goes on`, await p.eval(ways));
      // The reply starts, as long as the note whose place it takes, with a last line that the next piece will not wrap.
      await wall('answer', { text: 'One.\n\nTwo.\n\nThree.\n\nFour.\n\nThe first check is done' });
      await p.waitFor(`${t}.textContent.includes('The first check is done')`);
      await sleep(300);
      check(await p.eval(ways) === 1, `${name}: …and when the reply starts`, await p.eval(ways));
      // What is written below the reader's place cannot move it: nothing measures the view for it.
      await p.eval(`(() => { const el = ${t}; window.__measured = 0; el.getBoundingClientRect = function () { window.__measured++; return Element.prototype.getBoundingClientRect.call(this); }; })()`);
      const before = await p.eval(`${t}.scrollHeight`);
      await wall('answer', { text: ' and so is the second' });
      await p.waitFor(`${t}.textContent.includes('and so is the second')`);
      await frame(p);
      const measured = await p.eval(`(() => { const n = window.__measured; delete ${t}.getBoundingClientRect; return n; })()`);
      check(await p.eval(`${t}.scrollHeight`) === before && measured === 0, `${name}: text written below a detached reader's place, at the same height, measures nothing (${measured})`, { before, measured });
      // Several DOM updates in one frame reach the reading point, unlike the text below it.
      // Even if their combined height changes, only measure once, before paint.
      const cost = await p.eval(`new Promise(resolve => requestAnimationFrame(async () => {
        const el = ${t}, inner = el.querySelector('.transcript-inner');
        const pad = parseFloat(getComputedStyle(inner).paddingTop), before = el.scrollTop;
        let reads = 0;
        el.getBoundingClientRect = function () { reads++; return Element.prototype.getBoundingClientRect.call(this); };
        for (const n of [4, 8, 12, 16]) {
          inner.style.paddingTop = (pad + n) + 'px';
          await Promise.resolve();
        }
        requestAnimationFrame(() => {
          delete el.getBoundingClientRect;
          resolve({ reads, moved: el.scrollTop - before });
        });
      }))`);
      check(cost.reads <= 1 && Math.abs(cost.moved - 16) <= 1,
        `${name}: changes above the reader in a single frame measure once and keep the reading point`, cost);
      const top = await p.eval(`${t}.scrollTop`);
      await p.click('.pane.focused :is(.activity-jump, .jump-latest)');
      await p.waitFor(`${gap} <= 1`);
      await sleep(200);
      // On a small screen what is being read can already share the view with the end: never back up, and the last line is in view.
      const last = await p.eval(`(() => { const row = [...${t}.querySelectorAll('.work-stream p, .msg-assistant p')].at(-1).getBoundingClientRect(), v = ${t}.getBoundingClientRect(); return { top: ${t}.scrollTop, seen: row.top >= v.top && row.bottom <= v.bottom }; })()`);
      check(await p.eval(ways) === 0 && last.top >= top - 1 && last.seen, `${name}: the way back goes to the end and is gone once there`, { ways: await p.eval(ways), top, last });

      await wall('finish');
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);

      // A few words take the place of a long note: the end comes into view by itself, and there is no way back to offer.
      // Once the answer runs out of the view there is, and what is being read has not moved for any of it.
      // (On a wide screen the longest note is two lines.)
      if (mobile) {
        await open(p, `ses_state_${name}_short`);
        // (Wide file names wrap to many lines, and are a brief note all the same.)
        await wall('say', { text: `I’ll check ${[1, 2, 3, 4].map(i => 'MW'.repeat(17) + i).join(' ')}.` });
        await p.waitFor(`document.querySelector('${T} .work-note:not([hidden])')?.textContent.includes('MW4')`);
        await sleep(400);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: -40 - await p.eval(foot) });
        await sleep(400);
        const read = `document.querySelector('${T} .turn-fold.live .work-head').getBoundingClientRect().top`, stood = await p.eval(read), offers = [await p.eval(ways)];
        for (const text of ['Done.', '\n\n' + long]) {
          await wall('answer', { text });
          await p.waitFor(`${t}.textContent.includes(${JSON.stringify(text.slice(-40).trim())})`);
          await sleep(300);
          offers.push(await p.eval(ways));
        }
        const stays = await p.eval(read);
        check(offers.join() === '1,0,1' && Math.abs(stays - stood) <= 1, `${name}: the way back is there exactly while something is out of view below, and nothing moves for the reader`, { offers, stood, stays });
        await wall('finish');
        await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      }

      // At the end of a long reply that goes on. Down to its last line is down to the end, with the empty space under that
      // still to go: what comes next is followed. A short way up leaves it at once, also when the finger rolls back a little
      // as it lifts.
      await open(p, `ses_state_${name}_near`);
      const wheel = (dy) => p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: Math.round(dy) });
      const writes = async (from, to) => {
        await wall('answer', { text: Array.from({ length: to - from }, (_, i) => para(from + i)).join('') });
        await p.waitFor(`${t}.textContent.includes('Paragraph ${to - 1}.')`);
        await sleep(300);
      };
      await writes(0, 20);
      await p.click('.pane.focused .jump-latest');
      await p.waitFor(`${gap} <= 1 && !${ways}`);
      await sleep(300);
      const empty = await p.eval(foot);
      await wheel(-300);
      await sleep(400);
      const far = await p.eval(ways);
      await wheel(await p.eval(gap) - empty / 2);
      await p.waitFor(`${gap} < ${empty}`);
      const near = await p.eval(gap), offered = await p.eval(ways);
      await sleep(600);
      const back = [await p.eval(gap)];
      await writes(20, 22);
      back.push(await p.eval(gap));
      check(far === 1 && near > 8 && near < empty && offered === 0 && back.every((g) => g <= 1) && await p.eval(ways) === 0, `${name}: scrolled down to the last line, ${Math.round(near)} px before the page's end, the reply is followed again`, { empty, far, near, offered, back, ways: await p.eval(ways) });
      await wheel(-empty * 0.7);
      await wheel(5);
      await sleep(500);
      const up = await p.eval(gap), stood = await p.eval(`${t}.scrollTop`);
      await writes(22, 24);
      check(up > 20 && up < empty && Math.abs(await p.eval(`${t}.scrollTop`) - stood) <= 1 && await p.eval(gap) > up + 100 && await p.eval(ways) === 1, `${name}: up a little and a finger's width back, it stays there and the reply goes on under it`, { up, stood, top: await p.eval(`${t}.scrollTop`), gap: await p.eval(gap), ways: await p.eval(ways) });
      // Nor is a finger's width down the way back, for who went up and stopped there.
      const latest = async () => {
        if (await p.eval(ways)) await p.click('.pane.focused .jump-latest');
        await p.waitFor(`${gap} <= 1 && !${ways}`);
        await sleep(300);
      };
      await latest();
      await wheel(-empty * 0.9);
      await sleep(400);
      await wheel(10);
      await sleep(500);
      const nudged = await p.eval(gap);
      await writes(24, 26);
      check(nudged > 8 && nudged < empty && await p.eval(gap) > nudged + 100, `${name}: up, and then ten pixels down, is no way back to the end (${Math.round(nudged)} px before it)`, { empty, nudged, gap: await p.eval(gap) });
      // A finger that brought the last line into view rolls back a little as it lifts: it is there all the same.
      if (mobile) {
        const finger = (type, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: at.x, y }] });
        await latest();
        await wheel(-300);
        await sleep(400);
        let y = at.y + 180;
        await finger('touchStart', y);
        for (let k = 0; k < 80 && await p.eval(gap) > empty / 2; k++) await finger('touchMove', y -= 8);
        for (let k = 0; k < 4; k++) await finger('touchMove', ++y);
        await sleep(200);
        const lifted = await p.eval(gap);
        await finger('touchEnd');
        await sleep(600);
        const back = [await p.eval(gap)];
        await writes(26, 28);
        back.push(await p.eval(gap));
        check(lifted > 2 && lifted < empty && back.every((g) => g <= 1), `${name}: a finger's way down to the last line counts, also when it rolls back as it lifts (${Math.round(lifted)} px)`, { empty, lifted, back });
        // Down to the end and up again without lifting, on something that scrolls by itself and stands at its own end (code,
        // a step's output): the chat scrolls, and isn't told that the turn is its own.
        await latest();
        await wheel(-90);
        await sleep(400);
        const own = `(window.__own ??= [...${t}.querySelectorAll('.msg-assistant p')].findLast((n) => n.getBoundingClientRect().top < ${at.y}))`;
        await p.eval(`(() => { const e = ${own}; e.style.cssText = 'height:' + e.offsetHeight + 'px;overflow-y:auto'; e.append(Object.assign(document.createElement('span'), { style: 'display:block;height:200px' })); e.scrollTop = 999; })()`);
        await sleep(300);
        const on = await p.eval(`(() => { const r = ${own}.getBoundingClientRect(); return { y: r.top + r.height / 2, inner: ${own}.scrollTop, gap: ${gap} }; })()`);
        y = on.y;
        await finger('touchStart', y);
        for (let k = 0; k < 40 && await p.eval(gap) > 1; k++) await finger('touchMove', y -= 8);
        const bottom = await p.eval(gap);
        for (let k = 0; k < 20; k++) { await finger('touchMove', y += 8); await sleep(16); }
        await sleep(200);
        const pulled = await p.eval(gap);
        await finger('touchEnd');
        await sleep(600);
        const stays = await p.eval(gap);
        check(on.inner > 100 && on.gap > 40 && bottom <= 1 && pulled > 100 && Math.abs(stays - pulled) <= 1, `${name}: down to the end and up again with one finger, on something that scrolls by itself: the chat stays there (${Math.round(pulled)} px before its end)`, { on, bottom, pulled, stays });
        await p.eval(`(() => { const e = ${own}; e.style.cssText = ''; e.lastChild.remove(); })()`);
      }
      // The browser can lose the end it had reached with a line that comes while it still scrolls: the reader didn't.
      await latest();
      await wheel(-200);
      await sleep(400);
      await p.eval(`(() => { const el = ${t}; window.__lost = 0; el.addEventListener('scroll', function at() { if (${gap} > 1) return; el.removeEventListener('scroll', at); requestAnimationFrame(() => { el.scrollTop -= 23; window.__lost = 1; }); }); })()`);
      await wheel(400);
      await p.waitFor('window.__lost');
      await sleep(600);
      const lost = [await p.eval(gap)];
      await writes(28, 30);
      lost.push(await p.eval(gap));
      check(lost.every((g) => g <= 1), `${name}: scrolled down to the end, and moved up from there by the browser, the reply is followed`, lost);
      // With nothing more to come the page is where it was left.
      await wall('finish');
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      await sleep(400);
      const under = await p.eval(`${foot} + ${gap}`);
      await wheel(await p.eval(gap) - under / 2);
      await sleep(600);
      const left = await p.eval(gap);
      check(left > 5 && left < under && await p.eval(ways) === 0, `${name}: in a chat that rests the page stays where it was scrolled to, near its end too`, { under, left, ways: await p.eval(ways) });

      // A short chat's end is near its top: that is no reading of earlier messages, and the end is the end there too.
      await open(p, `ses_state_${name}_brief`, { steps: 1, history: 0 });
      let n = 0;
      const over = `(${t}.scrollHeight - ${t}.clientHeight)`;
      const lines = async (more) => {
        const text = Array.from({ length: more }, () => `Line ${n++}.\n\n`).join('');
        await wall('answer', { text });
        await p.waitFor(`${t}.textContent.includes('Line ${n - 1}.')`);
        await sleep(250);
      };
      while (await p.eval(over) < 90 && n < 60) await lines(n && await p.eval(over) > 0 ? 1 : 3);
      if (await p.eval(ways)) await p.click('.pane.focused .jump-latest');
      await sleep(400);
      const page = await p.eval(over);
      await wheel(-80);
      await sleep(400);
      const higher = await p.eval(gap);
      await wheel(200);
      await sleep(600);
      const ends = [await p.eval(gap)];
      await lines(4);
      ends.push(await p.eval(gap));
      check(page < 200 && higher > 40 && ends.every((g) => g <= 1), `${name}: a chat only ${Math.round(page)} px longer than the view is followed again from its end`, { page, higher, ends });
      await wall('finish');
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);

      // A card that waits stays where it is once its buttons are in view: nothing moves under who reaches for them.
      await open(p, `ses_state_${name}_card`);
      await wall('approve', { command: 'make all' });
      await p.waitFor(`document.querySelector('.pane.focused .need-card')`);
      await sleep(500);
      const below = await p.eval(`${foot} + ${gap}`);
      await wheel(-300);
      await sleep(400);
      await wheel(await p.eval(gap) - below / 2);
      await sleep(600);
      const rest = await p.eval(gap);
      check(rest > 2 && rest < below, `${name}: a card that waits doesn't move once it is in view (${Math.round(rest)} px before the page's end)`, { below, rest });
      await wall('finish');
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);

      // A note stands where the answer will. One that was there when the chat was opened, or when the reader came back to
      // the end, is no part of the answer: that stops at its own first line all the same.
      for (const came of ['opened', 'back']) {
        await open(p, `ses_state_${name}_${came}`, { notes: 1 });
        check(await p.eval(`!!document.querySelector('${T} .work-note:not([hidden])')`), `${name}: (a note is on the page)`);
        if (came === 'back') {
          await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: -600 });
          await p.waitFor(`document.querySelector('.pane.focused .jump-latest')`);
          await sleep(300);
          await p.click('.pane.focused .jump-latest');
          await p.waitFor(`${gap} <= 1 && !document.querySelector('.pane.focused .jump-latest')`);
          await sleep(300);
        }
        await wall('answer', { text: para(0) });
        await p.waitFor(`${t}.textContent.includes('Paragraph 0.')`);
        await sleep(200);
        await wall('answer', { text: long.slice(para(0).length) });
        await p.waitFor(`${t}.textContent.includes('Paragraph 35.')`);
        await sleep(500);
        const stops = await opening(p);
        check(stops?.text.startsWith('Paragraph 0') && atTop(stops) && stops.gap > 100 && stops.ways === 1,
          `${name}: ${came === 'opened' ? 'opened while the agent works' : 'after looking further up and coming back'}, a long answer stops at its first line`, stops);
        await wall('finish');
        await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      }

      // 2. A reply committed in one piece (nothing was streamed): its opening is held like any other.
      await open(p, `ses_state_${name}_direct`);
      await wall('finish', { text: long });
      await p.waitFor(`${t}.textContent.includes('Paragraph 35.')`);
      await sleep(700);
      const direct = await opening(p);
      check(!!direct && direct.text.startsWith('Paragraph 0') && direct.top >= 0 && direct.top <= direct.height - 100,
        `${name}: a reply committed in one piece keeps its opening in view (${direct && Math.round(direct.top)} of ${direct?.height})`, direct);
      check(!!direct && direct.gap > 100 && direct.ways === 1, `${name}: …with the way to its end`, direct);
      // If the reply loses its row box at commit, its text is still here to read.
      // A marker at the bottom of the page cannot stand in for that reading point.
      const directRow = `[...${t}.querySelectorAll('.transcript-inner > .item > .msg-assistant')].at(-1).parentElement`;
      await p.eval(`${directRow}.style.display = 'contents'`);
      await frame(p);
      const unboxed = await opening(p);
      await p.eval(`${directRow}.firstElementChild.style.paddingBottom = '220px'`);
      await frame(p);
      const more = await opening(p);
      check(more?.ways === 1 && more.gap > unboxed.gap + 210 && Math.abs(more.top - unboxed.top) <= 1,
        `${name}: losing the reply row's box never anchors the reader to a growing end marker`, { unboxed, more });
      await p.click('.pane.focused :is(.activity-jump, .jump-latest)').catch(() => {});

      // 3. Steps opened above a short reply: each stays where it was pressed, and so does the page from then on.
      // The reply moves down for them and goes on there, with the way back to its end.
      // (A turn's own line opened there is read from its place: tests/e2e/follow.mjs.)
      await open(p, `ses_state_${name}_open`, { steps: 16, notes: 6 });
      await wall('finish', { text: 'Two repairs are really missing, both in part 10.' });
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop') && document.querySelector('${T} .turn-fold-head:not([hidden])')`);
      await sleep(300);
      const sid = `ses_state_${name}_open`;
      // The turn before it stands open, with the end of the page in view.
      await p.eval(`[...${t}.querySelectorAll('.turn-fold:not(.live) .work-head:not([hidden])')].at(-1).click()`);
      await p.waitFor(`${t}.querySelectorAll('.work-step .tool-head').length > 3`);
      await sleep(300);
      if (await p.eval(ways)) await p.click('.pane.focused .jump-latest');
      await p.waitFor(`${gap} <= 1 && !${ways}`);
      // The next turn's reply, piece by piece.
      const delta = async (text, end) => {
        const r = await ws.rpc('mock_stream_delta', { session_id: sid, ...(text ? { text } : {}), ...(end ? { finish: true } : {}) });
        if (r.error) throw new Error(JSON.stringify(r.error));
      };
      await delta('The second pass is short.\n\nHere are the results.\n\n');
      await p.waitFor(`document.querySelector('${T} .work-stream')`);
      await sleep(700);
      const room = await opening(p);
      check(room?.text === 'The second p' && room.top >= 0 && room.top < room.height && room.ways === 0 && room.gap <= 1, `${name}: a short reply is held in its room at the end`, room);
      await remember(p);
      // Steps of the turn before it, opened: more than the room has left.
      const grown = await p.eval(`(async () => {
        const el = ${t}, before = el.scrollHeight;
        const at = step => step.getBoundingClientRect().top - el.getBoundingClientRect().top;
        window.pressed = { steps: [], now: () => Math.abs(at(pressed.last) - pressed.y), look: () => ({ y: pressed.y, h: pressed.last.offsetHeight, now: at(pressed.last), under: el.getBoundingClientRect().bottom - pressed.last.getBoundingClientRect().bottom }) };
        for (const step of [...el.querySelectorAll('.work-step .tool-head')].slice(-3)) {
          Object.assign(pressed, { last: step, y: at(step) });
          step.click();
          await new Promise(r => setTimeout(r, 300)); // giving way takes it 180 ms
          pressed.steps.push(pressed.look());
        }
        return el.scrollHeight - before;
      })()`);
      await sleep(300);
      const opened = await opening(p), pressed = await p.eval('[...pressed.steps, pressed.look()]');
      // Where it came to rest: from here on nothing may move it.
      await p.eval('pressed.y += pressed.last.getBoundingClientRect().top - document.querySelector(".pane.focused .transcript").getBoundingClientRect().top - pressed.y');
      check(grown > 100, `${name}: steps above it were opened and take their room (${grown} px)`, { grown, opened });
      // It gives way for one reason only, and only that far: less than a few lines of what it opened would be in view (116 px over the way back, which stands over the line's place on a phone).
      // (Pressed from here while it is above the view, as with the keyboard, it comes to its top.)
      const way = await p.eval(`44 + (parseFloat(getComputedStyle(${t}).getPropertyValue('--status')) || 0)`);
      const held = s => Math.abs(s.now - s.y) <= 1 || s.under <= 116 + way + 8 + 1 || (s.y + s.h <= 0 && Math.abs(s.now - 16) <= 1);
      check(pressed.every(held) && opened?.ways === 1 && opened.gap > 1, `${name}: …each where it was pressed, with the way back to the reply (${pressed.map(s => [s.y, s.now].map(Math.round).join(' → ')).join(', ')} px)`, { pressed, opened });
      await delta(long);
      await p.waitFor(`${t}.textContent.includes('Paragraph 35.')`);
      await sleep(300);
      const went = await opening(p);
      const stayed = async o => o?.text === room.text && o.ways === 1 && o.gap > 100 && await p.eval('sameReply() && pressed.now() <= 1');
      check(await stayed(went), `${name}: …and stay there while the reply grows long under them`, { went, moved: await p.eval('pressed.now()') });
      await delta('', true);
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      await frame(p);
      const ended = await opening(p);
      check(await stayed(ended), `${name}: …and when it has ended`, { ended, moved: await p.eval('pressed.now()') });
      await p.click('.pane.focused .jump-latest');
      await p.waitFor(`${gap} <= 1 && !${ways}`);

      // Plain replies have no work line above them. They still have a first line to read,
      // including when the answer lands in a single burst and is then committed.
      await delta(long);
      await p.waitFor(`document.querySelector('${T} .work-stream')?.textContent.includes('Paragraph 35.')`);
      await sleep(500);
      const plain = await opening(p);
      await remember(p);
      check(plain?.ways === 1 && plain.top >= -plain.pixel && plain.top <= plain.height - 100 && plain.gap > 100,
        `${name}: a plain reply without earlier work holds its first paragraph`, plain);
      await delta('', true);
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      await frame(p);
      const saved = await opening(p);
      check(saved?.ways === 1 && Math.abs(saved.top - plain.top) < 1 && await p.eval('sameReply()'),
        `${name}: committing the plain reply keeps its opening and the way back`, { plain, saved });

      // The same handoff while still following. A full history page must not lose its first
      // row when the answer or its controls become part of the saved turn.
      for (const steps of [0, 1]) for (const thinking of ['', 'Compare the two totals.']) {
        await open(p, `ses_state_${name}_plain_${steps}_${Number(!!thinking)}`, { steps });
        await wall('answer', { text: 'The totals agree.\n\nBoth are 42.', thinking });
        await p.waitFor(`document.querySelector('${T} .work-stream p')?.textContent === 'The totals agree.' && ${gap} <= 1`);
        await frame(p);
        await remember(p);
        const before = await opening(p);
        await wall('finish');
        await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
        await frame(p);
        const after = await opening(p), same = await p.eval('sameReply()');
        check(same && before.ways === 0 && after?.ways === 0 && before.gap <= 1 && after.gap <= 1 &&
          before.top >= 0 && before.top < before.height && Math.abs(after.top - before.top) < 1,
          `${name}: following a plain reply with ${steps} action(s) and ${thinking ? 'some' : 'no'} reasoning keeps its opening at commit`, { before, after, same });
      }

      // What the agent says to a message sent into its work stands above the line of that turn, and has the same room: a
      // long one stops at its first line, and nothing moves for the reader when it is part of the history.
      const work = (await ws.rpc('mock_phone_lag', { chats: 1, calls: 6, helpers: 0 })).result.parents[0].id;
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${work}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`document.querySelector('${T} .turn-fold-head') && ${gap} <= 1`);
      await sleep(400);
      const say = async (opts) => { const r = await ws.rpc('mock_stream_delta', { session_id: work, prompt: 'When is it done?', ...opts }); if (r.error) throw new Error(JSON.stringify(r.error)); };
      await say({ text: para(0) });
      await p.waitFor(`document.querySelector('${T} .work-stream') && document.querySelector('${T} .turn-fold.live')`);
      await sleep(700);
      const above = await p.eval(`!!(document.querySelector('${T} .work-stream').compareDocumentPosition(document.querySelector('${T} .item-fold:has(.turn-fold.live)')) & Node.DOCUMENT_POSITION_FOLLOWING)`);
      const begins = await opening(p);
      check(above && begins?.top >= 0 && begins.ways === 0 && begins.gap <= 1, `${name}: an answer in passing begins above its turn's line, in view`, { above, begins });
      await say({ text: long.slice(para(0).length) });
      await p.waitFor(`${t}.textContent.includes('Paragraph 35.')`);
      await sleep(500);
      const passing = await opening(p);
      check(passing?.text.startsWith('Paragraph 0') && atTop(passing) && passing.gap > 100 && passing.ways === 1, `${name}: …and a long one stops at its first line, with the way to its end`, passing);
      await remember(p);
      await say({ finish: true });
      await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
      await sleep(300);
      const passed = await opening(p);
      check(passed?.ways === 1 && Math.abs(passed.top - passing.top) < 1 && await p.eval('sameReply()'), `${name}: …and keeps it once the agent is done`, { passing, passed });

      if (mobile) {
        // 4. A fast reply that begins and ends under a resting finger.
        for (const steps of [6, 0]) {
          await open(p, `ses_state_${name}_finger_${steps}`, { steps });
          const f = await point(p);
          await p.eval(`(() => {
            const el = ${t}, start = el.scrollTop;
            const mark = [...el.querySelectorAll('.msg-assistant p')].findLast(n => n.getBoundingClientRect().top < ${f.y});
            const y = mark.getBoundingClientRect().top;
            const trace = window.rest = { samples: 0, drift: 0, moves: [] };
            function sample() {
              if (trace.done) return;
              trace.samples++;
              const top = el.scrollTop - start, shift = mark.isConnected ? mark.getBoundingClientRect().top - y : Infinity;
              if (Math.max(Math.abs(top), Math.abs(shift)) > trace.drift) trace.moves.push({ top, shift, live: !!el.querySelector('.work-stream'), box: el.clientHeight });
              trace.drift = Math.max(trace.drift, Math.abs(top), Math.abs(shift));
              requestAnimationFrame(sample);
            }
            el.addEventListener('touchend', () => { trace.done = true; }, { once: true, capture: true });
            el.addEventListener('touchstart', sample, { once: true, capture: true });
          })()`);
          await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [f] });
          await wall('answer', { text: long });
          await p.waitFor(`${t}.querySelector('.work-stream')?.textContent.includes('Paragraph 35.')`);
          await remember(p);
          await wall('finish');
          await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
          await sleep(200);
          await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await sleep(700);
          const lifted = await opening(p), rest = await p.eval('rest');
          check(rest.done && rest.samples > 2 && rest.drift <= 1, `${name}: nothing moves under a finger through idle with ${steps} actions`, rest);
          check(lifted?.text.startsWith('Paragraph 0') && atTop(lifted) && await p.eval('sameReply()'),
            `${name}: a reply that ended under a finger with ${steps} actions keeps its opening on lift`, lifted);
          check(!!lifted && lifted.gap > 100 && lifted.ways === 1, `${name}: …with the way to its end`, lifted);
          if (lifted?.ways) await p.click('.pane.focused .jump-latest');
        }

        // 5. The view changes size (the composer grows) while a finger rests on a reply being held.
        await open(p, `ses_state_${name}_resize`);
        await wall('answer', { text: 'Two repairs are really missing, both in part 10. ' });
        await p.waitFor(`document.querySelector('${T} .work-stream')`);
        await sleep(700);
        const held = await opening(p);
        // Rest on the reply. With room for ten lines the middle of a folded
        // phone can hit the disclosure above it and a lift opens the plan.
        const g = await p.eval(`(() => { const b = ${t}.querySelector('.work-stream p').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [g] });
        await p.eval(`(() => { const a = document.querySelector('.pane.focused .composer textarea'); a.value = 'One\\ntwo\\nthree\\nfour\\nfive\\nsix'; a.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await frame(p);
        await sleep(150);
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await sleep(600);
        const after = await opening(p);
        check(!!held && !!after && after.height < held.height - 20, `${name}: the composer grew under the finger and the view is shorter (${held?.height} to ${after?.height})`, { held, after });
        check(!!held && !!after && Math.abs(after.top - held.top) <= 1 && after.ways === 0 && after.gap <= 1,
          `${name}: …the short reply's first line stays where it was, still held with nothing to go back to (moved ${after && held && (after.top - held.top).toFixed(1)}px)`, { held, after });
        await wall('finish');
      }
      check(!p.errors.length, `${name}: no page errors`, p.errors);
    } finally { await p.close(); }
  }
  ws.close();
  finish();
});
