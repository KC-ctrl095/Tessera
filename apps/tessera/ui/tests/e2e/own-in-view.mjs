// What one has sent is in view until its answer begins, however long it is and however low the view: the unfolded phone with its
// keyboard open, small tiles. The answer then begins under it, and nothing jumps for that. While an answer to what was asked
// before is still being written out of view, the chat says so: over the message box, or in its header where that has room for it.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused', t = `document.querySelector('${pane} .transcript')`;
const SHORT = 'And how much does the gravel cost?';
const LONG = Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of what I want to know about the lower bed.`).join('\n');
const parts = (n, from = 0) => Array.from({ length: n }, (_, i) => `Part ${from + i + 1}. The lower bed gets water from three places at once, and the drainage was planned for one.\n\n`).join('');
/** The height the keyboard takes comes last. */
const SIZES = [
  ['phone', 412, 915, true, 2.625, 1, 340], ['cover', 344, 882, true, 2.625, 1, 340], ['Fold', 693, 769, true, 2.625, 1, 340], ['Fold, a high keyboard', 693, 769, true, 2.625, 1, 430],
  ['Fold, two tiles', 693, 769, true, 2.625, 2, 340], ['desktop, six tiles', 1440, 900, false, 1, 6, 0], ['laptop, four tiles', 1316, 640, false, 1.25, 4, 0],
];

/** From here on, frame by frame: how much of the last message is in view and where it begins, whether anything written is in
 *  view, whether its answer has begun and how much there is of it, and what the line over the message box says. */
const film = (p, first) => p.eval(`(() => {
  const film = window.__film = [], from = performance.now(), pane = document.querySelector('${pane}'), t = pane.querySelector('.transcript'), range = document.createRange();
  __paints(() => {
    const box = t.getBoundingClientRect(), own = [...t.querySelectorAll('.msg-user')].findLast((e) => e.textContent.includes(${JSON.stringify(first)}));
    if (own) {
      const r = own.getBoundingClientRect(), after = [...t.querySelectorAll('.msg-assistant')].filter((e) => own.compareDocumentPosition(e) & 4), walk = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
      let words = false;
      for (let n; !words && (n = walk.nextNode());) if (n.data.trim()) { range.selectNodeContents(n); words = [...range.getClientRects()].some((b) => b.height && b.bottom > box.top + 4 && b.top < box.bottom - 4); }
      const s = { own: Math.round(Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top)), all: Math.round(r.height), top: Math.round(r.top - box.top), words, answer: after.reduce((n, e) => n + e.textContent.trim().length, 0), says: pane.querySelector('.activity')?.textContent ?? '' };
      if (Object.keys(s).some((k) => s[k] !== film.at(-1)?.[k])) film.push({ t: Math.round(performance.now() - from), ...s });
    }
    return window.__film !== film;
  });
})()`);

run(async () => {
  await mock('/__mock/reset');
  const { rpc, close } = await wsClient('Another device'), only = process.env.ONLY?.split(';');
  for (const [name, w, h, touch, dpr, tiles, keyboard] of SIZES) {
    if (only && !only.includes(name)) continue;
    await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w, h, touch, dpr);
      // (The keyboard makes the window lower, not the screen: an opened foldable keeps its tiles.)
      const typing = (on) => on ? p.send('Emulation.setDeviceMetricsOverride', { width: w, height: h - keyboard, screenWidth: w, screenHeight: h, deviceScaleFactor: dpr, mobile: touch }) : p.viewport(w, h, touch, dpr);
      await signIn(p, `Own ${name}`);
      await p.theme(touch ? 'dark' : 'light');
      const chat = async (title) => { const r = await rpc('mock_session', { title, entries: [{ kind: 'user', text: 'Is the lower bed dry?' }, { kind: 'assistant', text: parts(12) }] }); return (r.result ?? r).id; };
      const show = async (id, beside) => {
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', ${beside ? '{ beside: true }' : '{ pane: m.workspace.focused() }'}))`);
        await p.waitFor(`__mod('lib/workspace.ts').then(m => m.paneSession(m.workspace.focused())?.info.id === '${id}' && m.paneSession(m.workspace.focused()).loaded)`);
        await p.waitFor(`${t}?.textContent.includes('Part 12.')`);
      };
      for (let i = 0; i < tiles - 1; i++) await show(await chat(`Tile ${i + 1}`), i > 0);
      let first = true;
      for (const [how, text] of [['a short message', SHORT], ['a long one', LONG]]) for (const writing of [false, true]) {
        const at = `${name}, ${how}${writing ? ' while an answer is being written' : ''}`, id = await chat('Lower bed');
        await show(id, first && tiles > 1);
        first = false;
        if (writing) {
          await rpc('mock_stream_delta', { session_id: id, prompt: 'Explain why the lower bed stays wet.', text: parts(6) });
          await p.waitFor(`${t}.querySelector('.work-stream')?.textContent.includes('Part 6.')`);
        }
        await sleep(500);
        await p.eval(`document.querySelector('${pane} .composer textarea').focus()`);
        if (keyboard) { await typing(true); await sleep(500); }
        // (Written in one piece: the keyboard's own way in has its own suites.)
        await p.eval(`(() => { const e = document.querySelector('${pane} .composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await sleep(300);
        await film(p, text.split('\n')[0]);
        if (touch) await p.click(`${pane} .send-btn:not(.stop)`); else await p.key('Enter', 'Enter', 0, 13);
        await sleep(1300);
        const line = await p.eval(`['.activity', '.pane-head .state-line'].map((says) => document.querySelector('${pane} ' + says)?.textContent ?? '').join(' ').trim()`);
        await p.shot(`${SHOTS}/own-${at.replace(/[ ,]+/g, '-')}.png`);
        await sleep(writing ? 500 : 1700);
        const frames = await p.eval(`(() => { const f = window.__film; window.__film = null; return f; })()`);
        // (A frame stands until the next one that differs. In the first ones the message box is still giving its room back.)
        const before = frames.filter((f, i) => !f.answer && !(frames[i + 1]?.t < 250)), whole = before.every((f) => f.own >= Math.min(f.all, 48));
        check(before.length && before.every((f) => f.words) && whole, `${at}: it is in view until its answer begins, or its last lines are`, before);
        if (writing) {
          check(/^Writing/.test(line), `${at}: the line over the message box says that it is still writing, or the header does`, line);
          await rpc('mock_stream_delta', { session_id: id, finish: true });
        } else {
          // (With room for only a few lines under it the page goes on with the first of them.)
          const begun = frames.find((f) => f.answer), last = before.at(-1), room = await p.eval(`${t}.clientHeight`) - (last?.top + last?.all);
          if (room > 200) check(begun && Math.abs(begun.top - last.top) <= 1, `${at}: nothing jumps as its answer begins`, { last, begun });
        }
        if (keyboard) await typing(false);
      }
      check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 2));
    } finally {
      await p.close();
    }
  }
  close?.();
  finish();
});
