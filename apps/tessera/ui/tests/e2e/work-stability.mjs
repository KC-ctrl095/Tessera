// Observe the actual work log, including the gaps between a stream ending, its
// entry arriving and the session going idle. Don't turn off motion or following.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const prompt = 'Go through every dependency and tell me which three to upgrade first. Check the advisories, the changelogs and what blocks the next compiler, and keep a work log as you go.';

function observe() {
  const saved = new Map();
  const out = window.reading = {
    shifts: [], lines: 0, maxShift: 0, samples: 0, frames: 0, mutations: 0, painted: 0, scrolls: 0,
    // The line: its words, its height, its places on the page, its clock.
    labels: 0, heads: [], places: [], collisions: [], fades: 0, lineSamples: 0, both: 0, clock: [],
    // The closed plan: the steps it named, how far along it said it was.
    now: [], progress: [], wrong: [],
    // The latest words: how far under the row above them they stand.
    notes: 0, slots: [], leaks: [], besideText: false,
    report: false, returned: false, streamed: false, ink: [],
    answer: null, finished: null, drift: 0, missing: false, held: 0, folded: false, done: false, room: null,
  };
  // How far the view moved, paint by paint, from the last one before the answer row
  // existed until its first line could be read.
  let lastTop, beforeAnswer, room;
  // Painted at all: a row kept invisible while the view makes room is not yet readable.
  function shown(el) {
    for (let n = el; n; n = n.parentElement) {
      const css = getComputedStyle(n);
      if (css.display === 'none' || css.visibility !== 'visible' || Number(css.opacity) === 0) return false;
    }
    return true;
  }
  // A departing label can be an aria-hidden sibling, not part of the status
  // span. Check every painted text node and every opacity in its ancestor chain.
  function painted(slot) {
    const words = [];
    const walker = document.createTreeWalker(slot, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node; (node = walker.nextNode());) {
      if (!node.data.trim()) continue;
      let alpha = 1;
      for (let el = node.parentElement; el; el = el.parentElement) {
        const css = getComputedStyle(el);
        alpha *= Number(css.opacity);
        if (css.display === 'none' || css.visibility !== 'visible') alpha = 0;
      }
      range.selectNodeContents(node);
      if (alpha > 0 && range.getBoundingClientRect().width > 0) words.push([node.data, alpha]);
    }
    if (words.length > 1 && out.collisions.length < 4) out.collisions.push(words);
    return words[0]?.[0];
  }
  const add = (list, value) => { if (!list.includes(value)) list.push(value); };
  const page = () => document.querySelector('.pane.focused .transcript-inner');
  const doneSteps = (content) => content.querySelectorAll('.plan-bar i[data-state="done"]').length;
  /** The answer's first line once it can be read. */
  const opening = (content) => {
    const msg = [...content.querySelectorAll('.msg-assistant')].find(e => { const t = e.textContent.trim(); return t && (t.startsWith('Upgrade') || 'Upgrade these three first:'.startsWith(t)); });
    return msg && shown(msg) ? msg.querySelector('p') : null;
  };
  let action, note, end, both = 0;
  function sample(labelsOnly = false) {
    const content = page();
    const turn = content?.querySelector('.turn-fold');
    if (!turn && !out.samples) return;
    out.samples++;
    if (!content) { out.missing = true; return; }
    const count = doneSteps(content);
    // The saved answer moves once on the page as what stands above it folds. Start its second stability
    // interval in that very mutation, not a frame later.
    const folded = !!content.querySelector('.turn-fold-sum') && !!content.querySelector('.turn-foot.last');
    if (folded && !out.folded) {
      out.folded = true;
      for (const key of saved.keys()) if (key !== 'prompt') saved.delete(key);
    }
    // (Drawn from the moment it has something to stand for.)
    const line = [...content.querySelectorAll('.turn-fold.live .work-head')].find(e => e.getClientRects().length);
    if (line) {
      out.lineSamples++;
      add(out.heads, line.getBoundingClientRect().height);
      const words = painted(line.querySelector('.turn-fold-now'));
      // Even if the machine misses an entire frame, reject any cross-fade in
      // progress between text nodes. The little activity mark has no text.
      if (line.getAnimations({ subtree: true }).some(a => a.effect?.target?.textContent && a.effect.getKeyframes().some(k => 'opacity' in k))) out.fades++;
      if (words && action !== words) { action = words; out.labels++; }
      // One clock, wherever the line is told: here, or above the composer while this one is out of view, or cut in half
      // by its edge. The other takes over a frame or two after that: what counts is how long both can be read.
      const box = content.parentElement.getBoundingClientRect();
      const times = [...content.closest('.chat, .pane').querySelectorAll('.turn-time')].filter(e => { const r = e.getBoundingClientRect(); return r.width && (!content.contains(e) || Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) > .8 * r.height); });
      if (times.length < 2) both = 0;
      else out.both = Math.max(out.both, performance.now() - (both ||= performance.now()));
      const said = line.querySelector('.turn-time')?.textContent;
      if (said && out.clock.at(-1) !== said) out.clock.push(said);
    }
    const text = content.querySelector('.work-stream:not(.work-note)');
    const notes = [...content.querySelectorAll('.work-note')].filter(e => !e.hidden);
    if (notes.length > 1) add(out.leaks, 'the latest words twice');
    if (notes.length && text) out.besideText = true;
    for (const el of notes) {
      const words = painted(el);
      if (words && note !== words) { note = words; out.notes++; }
      const report = content.querySelector('.work-report');
      if (report && report.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) out.returned = true;
    }
    if (labelsOnly) return;
    // The closed plan names one step: the one at hand, never one that has not begun.
    const bar = content.querySelectorAll('.plan-bar i').length, said = content.querySelector('.plan-bar')?.getAttribute('aria-label');
    if (bar) {
      const steps = content.querySelectorAll('.plan-step'), step = steps[0];
      const now = step?.querySelector('.step-name')?.textContent;
      if (now && out.now.at(-1) !== now) out.now.push(now);
      const twice = line?.querySelector('.turn-step')?.textContent;
      if (said) add(out.progress, said);
      if (steps.length !== 1 || step.dataset.state !== (count === bar ? 'done' : 'in_progress') || (said && said !== `step ${count + 1} of ${bar}`) || twice) add(out.wrong, [steps.length, step?.dataset.state, said, twice, count].join('/'));
    }
    const top = content.getBoundingClientRect().top;
    const positions = new Map();
    // Keys do not depend on sibling indexes or a streamed prefix getting longer.
    // Check individual wrapped lines too, not just the outside of the fold.
    function track(key, el) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const ys = [];
      for (const r of range.getClientRects()) {
        if (r.width && !ys.some(y => Math.abs(y - r.top) < 4)) ys.push(r.top);
      }
      for (const [i, y] of ys.entries()) positions.set(`${key}/${i}`, y - top);
    }
    const user = content.querySelector('.msg-user');
    if (user && !user.closest('.enter')) positions.set('prompt', user.getBoundingClientRect().top - top);
    const goal = content.querySelector('.plan-goal'), time = line?.querySelector('.turn-time');
    if (goal) track('goal', goal);
    if (time) {
      out.baseline ??= [line.querySelector('.turn-fold-now'), time].map(e => {
        const marker = document.createElement('span');
        marker.style.display = 'inline-block'; e.prepend(marker);
        const y = marker.getBoundingClientRect().top; marker.remove(); return y;
      });
    }
    // One row for the step at hand, whatever its name: it stays where it is as the plan goes on.
    const step = content.querySelector('.plan-now .step-name');
    if (step) track('step at hand', step);
    // The line makes way once, for the plan that comes in above it. From then on it has its place.
    if (line) {
      const y = line.getBoundingClientRect().top - top;
      add(out.places, Math.round(y));
      if (goal) positions.set('line', y);
    }
    for (const msg of content.querySelectorAll('.msg-assistant')) {
      const text = msg.textContent.trim();
      if (!text || msg.closest('.work-note')) continue;
      const final = text.startsWith('Upgrade') || 'Upgrade these three first:'.startsWith(text);
      const report = text.startsWith('Status') || 'Status so far:'.startsWith(text);
      // (Before the turn has a line its first words stand as its answer: nothing says yet that more is to come.)
      if (!final && !report) { if (line) add(out.leaks, text.slice(0, 24)); continue; }
      out.report ||= report;
      const paragraph = msg.querySelector('p');
      if (paragraph) {
        const css = getComputedStyle(paragraph);
        add(out.ink, [report ? 'report' : 'answer', css.color, css.fontSize, css.fontWeight].join('/'));
      }
      if (final) out.streamed ||= !!msg.closest('.work-stream') && !text.includes('audit.json');
      for (const [i, block] of msg.querySelectorAll('p, li').entries()) track(`${final ? 'answer' : 'report'} ${i}`, block);
    }
    for (const [key, y] of positions) if (!saved.has(key)) saved.set(key, y);
    out.lines = Math.max(out.lines, saved.size);
    // The line and its plan have their own place in the finished turn, with other words.
    for (const [key, original] of saved) {
      const y = positions.get(key);
      if (y == null && folded && key === 'line') continue;
      if (y != null) out.maxShift = Math.max(out.maxShift, Math.abs(y - original));
      if ((y == null || Math.abs(y - original) > 1) && out.shifts.length < 6) out.shifts.push({ key, original, y, count });
    }
  }
  /** What a person sees of the scrolled page, as it is painted. */
  function look() {
    const content = page();
    if (!content || !out.samples) return;
    out.painted++;
    const scroller = content.parentElement, box = scroller.getBoundingClientRect(), at = scroller.scrollTop;
    if (lastTop != null && Math.abs(at - lastTop) > 0.5) out.scrolls++;
    lastTop = at;
    const turn = content.querySelector('.turn-fold'), folded = out.folded, count = doneSteps(content), answer = opening(content);
    // As tall as they are: they always stand at the same distance under the line (or a report), and nothing stands under them.
    const drawn = [...content.children].filter(e => e.getClientRects().length && !e.matches('.transcript-end'));
    for (const el of drawn.filter(e => e.matches('.work-note'))) {
      const over = drawn[drawn.indexOf(el) - 1];
      add(out.slots, (over?.matches('.work-report') ? 'report ' : over?.matches('.item-fold') ? 'line ' : over?.className + ' ') + Math.round(el.getBoundingClientRect().top - over?.getBoundingClientRect().bottom));
      if (drawn.at(-1) !== el) add(out.leaks, 'under the latest words: ' + drawn.at(-1).className);
    }
    // The answer's row can exist a frame before its text is drawn: the plan's last tick tells it from the report.
    const row = count === 4 && content.querySelector('.work-stream');
    if (!room && row) {
      // The move that made room for it: from the paint before, through every one until it can be read.
      const line = parseFloat(getComputedStyle(row).lineHeight);
      room = out.room = { from: beforeAnswer ?? at, steps: [], free: 0, view: scroller.clientHeight, line };
      room.free = Math.round(box.bottom - row.getBoundingClientRect().top - (at - room.from));
      // How far it can move with what was asked still in view, if that is there at all.
      const asked = content.querySelector('.msg-user').getBoundingClientRect().top - box.top + at - room.from;
      room.asked = asked < 0 ? null : Math.max(0, asked - 16);
    }
    if (room && !room.read) { room.steps.push(at); room.read = !!answer; }
    else if (!room) beforeAnswer = at;
    if (answer) {
      const y = answer.getBoundingClientRect().top;
      // (Its place in what the page holds: that can begin lower than the view, so that nothing being read moves.)
      const lead = parseFloat(content.style.marginTop) || 0, seen = { y, at, lead, page: y - box.top + at - lead };
      if (!folded) { out.answer ??= y; out.before = seen; }
      else out.finished ??= seen;
      out.drift = Math.max(out.drift, Math.abs(y - (folded ? out.finished.y : out.answer)));
      if (y < box.top || y >= box.bottom) out.missing = true;
    } else if (out.answer != null) out.missing = true;
    if (out.answer != null && !turn?.classList.contains('live') && content.querySelector('.turn-foot.last')) {
      end ??= performance.now();
      if (!folded || count || content.querySelector('.plan-goal, .work-report, .work-note')) out.missing = true;
      out.held = Math.round(performance.now() - end);
      if (out.held >= 1050) { out.done = true; clearInterval(timer); observer.disconnect(); }
    }
  }
  // Check each animation frame plus an independent timer for busy software renderers. A change is looked at once the
  // task that made it is over: a page drawn in steps is never painted between two of them, and may be right after.
  const settled = new MessageChannel();
  settled.port1.onmessage = () => sample();
  const observer = new MutationObserver(() => { out.mutations++; settled.port2.postMessage(0); });
  observer.observe(document.querySelector('.pane.focused'), { childList: true, subtree: true, characterData: true });
  const timer = setInterval(() => sample(true), 5);
  function frame() { if (!out.done) { out.frames++; sample(); requestAnimationFrame(frame); } }
  frame();
  __paints(() => { look(); return out.done; });
}

// A turn without a plan: its one line at the head, results and the answer below it, nothing after the
// answer's own row. Sampled every frame and after every change, from the line's first appearance to a
// second after the turn ends.
function observeBare() {
  const out = window.bare = { samples: 0, head: null, headView: null, headDrift: 0, viewDrift: 0, swapped: false, hidden: 0,
    labels: [], answer: null, answerDrift: 0, card: null, cardDrift: 0, swap: 0, order: true, after: [], done: false, held: 0, ended: false };
  let node, end, cardNode, placeholder;
  const visible = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  function sample() {
    const content = document.querySelector('.pane.focused .transcript-inner');
    const head = content?.querySelector('.item-fold .work-head');
    if (!head && !node) return;
    out.samples++;
    const top = content.getBoundingClientRect().top;
    if (!node) node = head;
    if (head !== node) out.swapped = true;
    // (Drawn from the moment it has something to stand for, and from then on.)
    if (!visible(node) || !node.isConnected) { if (out.head != null) out.hidden++; return; }
    const r = node.getBoundingClientRect();
    out.head ??= r.top - top; out.headView ??= r.top;
    out.headDrift = Math.max(out.headDrift, Math.abs(r.top - top - out.head));
    out.viewDrift = Math.max(out.viewDrift, Math.abs(r.top - out.headView));
    const label = node.querySelector('.turn-fold-now, .turn-fold-sum').textContent.trim().replace(/ · \d.*$/, '');
    if (out.labels.at(-1) !== label) out.labels.push(label);
    // Results and the answer: rows after the line's own row, outside the turn's work.
    // The page itself, once drawn (its short placeholder card is the inline view's own, recorded as `swap`).
    const card = content.querySelector(':scope > .item :is(.ivis, .inline-web)');
    const early = content.querySelector(':scope > .item .board-card');
    if (visible(early) && !card) placeholder = early.getBoundingClientRect().top;
    if (visible(card)) {
      const y = card.getBoundingClientRect().top;
      if (cardNode && card !== cardNode) out.cardDrift = Infinity;
      cardNode = card;
      out.card ??= y;
      if (placeholder != null) out.swap = Math.round(y - placeholder);
      out.cardDrift = Math.max(out.cardDrift, Math.abs(y - out.card));
    }
    const answer = [...content.querySelectorAll(':scope > .item:not(.item-fold) .msg-assistant')].find(e => e.textContent.trim() && visible(e));
    const first = answer?.querySelector('p, li');
    if (first) {
      const y = first.getBoundingClientRect().top;
      out.answer ??= y;
      out.answerDrift = Math.max(out.answerDrift, Math.abs(y - out.answer));
    }
    const fold = node.closest('.item-fold');
    const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (card && !follows(fold, card)) out.order = false;
    if (answer && !follows(fold, answer)) out.order = false;
    if (card && answer && !follows(card, answer)) out.order = false;
    const finished = !content.querySelector('.turn-fold.live') && content.querySelector('.turn-foot.last');
    if (finished) {
      end ??= performance.now();
      out.ended = true;
      // Nothing visible after the answer's own row (its copy and model line).
      const rows = [...content.children];
      const foot = rows.findLastIndex(e => e.matches('.item-foot'));
      out.after = rows.slice(foot + 1).filter(e => !e.matches('.transcript-end') && visible(e) && e.getBoundingClientRect().height > 0).map(e => e.className);
      out.held = Math.round(performance.now() - end);
      if (out.held >= 1050) { out.done = true; observer.disconnect(); }
    }
  }
  const settled = new MessageChannel();
  settled.port1.onmessage = sample;
  const observer = new MutationObserver(() => settled.port2.postMessage(0));
  observer.observe(document.querySelector('.pane.focused'), { childList: true, subtree: true, characterData: true });
  function frame() { if (!out.done) { sample(); requestAnimationFrame(frame); } }
  frame();
}

// Leave the first line on its own until it can be read. A fast stream can
// otherwise fit the whole reply into the move that makes room for it.
async function checkRoom(p, w) {
  const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
  const t = `document.querySelector('.pane.focused .transcript')`;
  // Four wide file names wrap even on desktop, still a brief note before a call.
  const files = [1, 2, 3, 4].map(i => 'MW'.repeat(17) + i).join(' ');
  for (const long of [false, true]) for (const lines of [3, 10, 40]) {
    const id = `ses_room_${w}_${long}_${lines}`;
    await wall('seed', { id, steps: 3, notes: 0, history: 6 });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
    // (The first chat of all is there before the part that draws a turn at work: what is said until then began elsewhere.)
    await p.waitFor(`${t}.querySelector('.turn-fold.live .turn-fold-now')?.textContent`);
    // (What is there with a chat's first layout did not begin in front of the reader either: the page opens at its end.)
    await p.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve))))`);
    await wall('say', { text: `I'll check ${long ? files : 'the keys'}.` });
    await p.waitFor(`${t}.querySelector('.work-note')?.textContent.includes("I'll check")`);
    await p.eval(`document.fonts.ready`);
    await sleep(400); // the room for what comes next is made with the note
    await p.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = ${t}, n = el.querySelector('.work-note p'), at = n.getBoundingClientRect();
      const path = window.path = { note: Math.round(at.height / parseFloat(getComputedStyle(n).lineHeight)), stood: at.top - el.getBoundingClientRect().top, from: el.scrollTop, drift: 0, missed: false };
      __paints(() => {
        const row = [...el.querySelectorAll('.item > .msg-assistant')].at(-1);
        const first = row?.querySelector('p');
        if (first?.textContent.startsWith('Line 1') && Number(getComputedStyle(row.parentElement).opacity)) {
          const r = first.getBoundingClientRect(), box = el.getBoundingClientRect(), y = r.top - box.top;
          path.line = parseFloat(getComputedStyle(first).lineHeight);
          path.lines = Math.round(r.height / path.line);
          path.start ??= y;
          path.room ??= box.bottom - r.top;
          path.move ??= el.scrollTop - path.from;
          if (path.lines <= 10) path.drift = Math.max(path.drift, Math.abs(y - path.start));
          if (y < -1 || y >= box.height || y > (path.y ?? y) + 1) path.missed = true;
          path.y = y;
          path.gap = el.scrollHeight - el.scrollTop - el.clientHeight;
          path.jump = !!el.parentElement.querySelector('.jump-latest');
        } else if (path.start != null) path.missed = true;
        return path.done;
      });
      resolve(true);
    })))`);
    let sent = 0;
    for (const n of [1, 3, 10, 20, 36, 40].filter(n => n <= lines)) {
      let text = '';
      while (sent < n) text += (sent ? '  \n' : '') + `Line ${++sent}.`;
      await wall('answer', { text });
      await p.waitFor(`path.lines === ${n}`);
    }
    await wall('finish');
    await p.waitFor(`!${t}.querySelector('.turn-fold.live') && ${t}.querySelector('.turn-foot.last')`);
    const end = await p.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => { path.done = true; resolve(path); })))`);
    console.log(w, long, lines, JSON.stringify(end));
    check((long ? end.note >= 3 : end.note === 1) && Math.abs(end.start - end.stood) < 1 && !end.move && end.room >= Math.min(12 * end.line, 250) && !end.missed && end.drift < 1 && end.lines === lines &&
      (lines === 40 ? Math.abs(end.y) < 1 && end.gap > 1 && end.jump : !end.jump && end.gap <= 1),
      `${w} ${lines} lines of answer after a ${long ? 'long' : 'short'} note: they begin where that stood, hold through ten and to the end of the turn, then stop at the opening`, end);
  }
}

// The app asks for the chat again when it comes to the front and after a lost connection. That can be in the
// middle of an answer: its words, its row, its place and the way it is followed stay as they are.
async function checkReturn(p) {
  const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
  const t = `document.querySelector('.pane.focused .transcript')`;
  // Every copy of a chat the server sends is counted, and can be held back on its way.
  await p.eval(`__mod('lib/backend.ts').then(({ backend }) => {
    const call = backend.call.bind(backend);
    window.copies = { come: 0 };
    backend.call = async (req, ...rest) => {
      const got = await call(req, ...rest);
      if (req.method !== 'get_session') return got;
      if (copies.hold) await new Promise(go => { copies.held = go; });
      copies.come++;
      return got;
    };
  })`);
  const upTo = (n, from = 0) => Array.from({ length: n - from }, (_, i) => (from + i ? '  \n' : '') + `Line ${from + i + 1}.`).join('');
  const shows = n => p.waitFor(`back.now?.at(-1) === ${n}`);
  for (const [name, how, lines, at] of [
    ['to the front as a short answer begins', 'front', 10, 1],
    ['to the front in a short answer', 'front', 10, 3],
    ['to the front in a long answer', 'front', 40, 10],
    ['with the connection gone and back', 'line', 40, 3],
    ['with words arriving before the copy asked for', 'late', 40, 3],
  ]) {
    const id = `ses_return_${how}_${lines}_${at}`;
    await wall('seed', { id, steps: 3, notes: 0, history: 6 });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
    await wall('say', { text: `I'll check the keys.` });
    await p.waitFor(`${t}.querySelector('.work-note')?.textContent.includes("I'll check")`);
    // A chat just opened asks once or twice more: let those copies arrive first.
    await p.eval(`(async () => { for (let n = -1; n !== copies.come;) { n = copies.come; await new Promise(r => setTimeout(r, 900)); } })()`);
    await p.eval(`(() => {
      const el = ${t}, back = window.back = { gone: 0, rows: 0, wrong: [], drift: 0 };
      let mine;
      __paints(() => {
        const row = [...el.querySelectorAll('.item > .msg-assistant')].at(-1), first = row?.querySelector('p');
        if (first?.textContent.startsWith('Line 1') && Number(getComputedStyle(row.parentElement).opacity)) {
          if (row !== mine) {
            // Which row it was before, and whether that one is still there.
            (back.others ??= []).push([first.textContent.length, mine && (mine.parentElement?.className ?? '') + (mine.isConnected ? '' : ' (gone)'), row.parentElement.className]);
            mine = row; back.rows++;
          }
          const now = [...first.textContent.matchAll(/Line (\\d+)\\./g)].map(m => +m[1]), y = first.getBoundingClientRect().top - el.getBoundingClientRect().top;
          // Every line once, in order, and none taken back.
          if ((now.some((n, i) => n !== i + 1) || now.length < (back.now?.length ?? 0)) && back.wrong.length < 4) back.wrong.push(now.join());
          back.now = now;
          back.start ??= y; back.y = y;
          if (now.length <= 10) back.drift = Math.max(back.drift, Math.abs(y - back.start));
        } else if (mine) back.gone++;
        back.jump = !!el.parentElement.querySelector('.jump-latest');
        return back.done;
      });
    })()`);
    const came = await p.eval(`copies.come`);
    let sent = 0;
    for (const n of [1, 3, 10, 20, 40].filter(n => n <= lines)) {
      if (n <= sent) continue;
      await wall('answer', { text: upTo(n, sent) });
      await shows(sent = n);
      if (n !== at) continue;
      if (how === 'line') {
        // What is written while the connection is gone comes with the copy.
        await mock('/__mock/drop?hard=1&for=600');
        await p.waitFor(`__mod('lib/store.ts').then(m => m.state.conn.state !== 'connected')`);
        await wall('answer', { text: upTo(sent = 10, n) });
      } else {
        if (how === 'late') await p.eval(`copies.hold = true`);
        await p.eval(`window.dispatchEvent(new Event('focus'))`);
        if (how === 'late') {
          await p.waitFor(`copies.held`);
          await wall('answer', { text: upTo(sent = 10, n) });
          await shows(10);
          await p.eval(`copies.hold = false; copies.held()`);
        }
      }
      await p.waitFor(`copies.come > ${came}`, 15000);
      await shows(sent);
      await sleep(400);
    }
    await wall('finish');
    await p.waitFor(`!${t}.querySelector('.turn-fold.live') && ${t}.querySelector('.turn-foot.last')`);
    const end = await p.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => { back.done = true; back.now = back.now.length; resolve(back); })))`);
    check(!end.gone && end.rows === 1 && !end.wrong.length && end.now === lines, `back ${name}: the answer stays on the page, the same row, every line once`, end);
    check(end.drift < 1 && (lines === 40 ? Math.abs(end.y) < 1 && end.jump : !end.jump), `back ${name}: ${lines === 40 ? 'its first line stays while it fits and stops at the top of the view' : 'its first line stays where it is to the end of the turn'}`, end);
  }
}
run(async () => {
  for (const [w, h, touch] of [[344, 882, true], [412, 915, true], [1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w, h, touch, touch ? 2.625 : 1);
      await signIn(p, 'Check answer placement');
      await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
      await checkRoom(p, w);
      if (w === 412) await checkReturn(p);
      check(!p.errors.length, `${w} no browser errors during placement`, p.errors);
    } finally { await p.close(); }
  }
  for (const [w, h, touch] of [[412, 915, true], [1920, 1080, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device(), c = await wsClient('Work stability');
    try {
      await p.viewport(w, h, touch, touch ? 2.625 : 1);
      await signIn(p, 'Check line positions');
      await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
      const { result } = await c.rpc('create_session', { title: 'A stable plan' });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${result.id}']?.loaded)`);
      // Warm lazy chunks, not transcript state. A cold Vite transform can block
      // the browser thread for longer than the interval we're measuring.
      await p.eval(`Promise.all([document.fonts.ready, __mod('components/chat/LiveNotes.tsx'), __mod('lib/liveToolLabel.ts'), __mod('components/board/BoardCards.tsx')]).then(() => true)`);
      await p.waitFor(`!!document.querySelector('.pane.focused')`);
      // Start from an idle chat. The sign-in and pane transitions aren't part of
      // the measured turn and can occupy the software renderer for several frames.
      await p.eval(`new Promise(resolve => setTimeout(() => requestIdleCallback(() => resolve(true)), 1200))`);
      await p.eval(`(${observe.toString()})()`);
      const say = text => c.rpc('send', { session_id: result.id, content: [{ type: 'text', text }] });
      await say(prompt);
      await p.waitFor('reading.done', 100000);
      const r = await p.eval('reading');
      console.log(w, JSON.stringify(r));
      check(r.lineSamples > 200 && r.labels > 5 && r.mutations && !r.collisions.length && !r.fades, `${w} the line shows one set of words at every sample, never two at once`, { samples: r.lineSamples, labels: r.labels, collisions: r.collisions, fades: r.fades });
      const slot = touch ? 44 : 38;
      check(r.heads.length === 1 && r.heads[0] === slot, `${w} the line is ${slot} px ${touch ? 'under a finger' : 'for a pointer'} from its first word to its last`, r.heads);
      const clock = r.clock.map(t => /^(?:(\d+)m )?(\d+)s$/.exec(t)).map(m => m && (m[1] ?? 0) * 60 + +m[2]);
      check(r.both < 150 && clock.length > 10 && clock.every((n, i) => n != null && (!i || n > clock[i - 1])), `${w} one clock for the whole turn, and it only goes forward`, { both: r.both, clock: r.clock });
      // As long as they are: with nothing under them, no length of theirs moves anything.
      check(r.notes >= 6 && !r.leaks.length && r.slots.sort().join() === 'line 8,report 16', `${w} the latest words, one at a time, stand in one place under the line (or the report it gave since), with nothing under them`, { notes: r.notes, slots: r.slots, leaks: r.leaks });
      const want = await p.eval(`(() => {
        const e = document.createElement('span'); document.body.append(e);
        const inks = ['--text-2','--text'].map(token => { e.style.color = 'var(' + token + ')'; return getComputedStyle(e).color; });
        e.remove(); return inks;
      })()`);
      check(r.ink.length === 2 && r.ink[0].startsWith('report/' + want[0] + '/') && r.ink[1].startsWith('answer/' + want[1] + '/') && r.ink[0].split('/').slice(2).join() === r.ink[1].split('/').slice(2).join(), `${w} the report starts and stays in secondary ink and only the answer uses primary ink`, r.ink);
      check(Math.abs(r.baseline?.[0] - r.baseline?.[1]) <= 1, `${w} for how long the turn runs stands on the baseline of what the line says`, r.baseline);
      check(r.now.length === 4 && !r.wrong.length && r.progress.join() === 'step 1 of 4,step 2 of 4,step 3 of 4,step 4 of 4', `${w} the closed plan names the one step at hand, each in its turn, and its bar agrees on which one that is, alone`, { now: r.now, progress: r.progress, wrong: r.wrong });
      check(r.report && r.returned && !r.besideText, `${w} the latest words give way to a report and to the answer, and go on under the report`, { report: r.report, returned: r.returned, beside: r.besideText });
      check(r.lines >= 15 && !r.shifts.length && r.places.length === 2, `${w} no line already being read moved more than one pixel, but for the line that made way for the plan, once`, { places: r.places, shifts: r.shifts });
      check(r.streamed && !r.missing && r.drift < 1 && r.held >= 1000 && r.folded && r.painted > 200, `${w} first answer line steady before and after the idle fold`, { drift: r.drift, missing: r.missing, streamed: r.streamed, folded: r.folded, held: r.held, painted: r.painted });
      // The plan and the report fold away above the answer, and there is room for all that is left: the chat stands whole in the
      // view then, from the question on and with no gap over it (stays-whole.mjs). The answer goes up for that, once (above).
      const gone = r.before.page - r.finished.page;
      check(gone > 0 && !r.finished.at && !r.finished.lead && r.finished.y < r.before.y, `${w} the chat stands whole when the turn folds, and the answer goes up with what folds away over it`, { gone, before: r.before, finished: r.finished });
      const tops = [r.room?.from ?? 0, ...(r.room?.steps ?? [])];
      const moves = tops.slice(1).map((t, i) => t - tops[i]).filter(d => Math.abs(d) >= 1);
      const moved = tops.at(-1) - tops[0];
      if (touch) {
        // Subpixel steps aren't a scroll. A page that still fits, or has twelve lines free, is left alone. What was
        // asked never leaves the view for it, unless not even four lines would fit under that.
        const twelve = 12 * r.room.line, most = r.room.asked == null ? Infinity : r.room.free + r.room.asked;
        const room = r.room.from <= 1 || r.room.free >= twelve ? r.room.free : Math.min(r.room.view, twelve + 68);
        const need = room > most && most >= 4 * r.room.line ? most : room;
        check(moves.length === (need > r.room.free ? 1 : 0) && Math.abs(r.room.free + moved - need) <= 2, `${w} the view makes room for twelve lines and the controls, as far as the question stays in it, in one move before the answer can be read, or does not move`, { ...r.room, moved, moves, need });
        const fit = await p.eval(`(() => {
          const t = document.querySelector('.pane.focused .transcript');
          const answer = [...t.querySelectorAll('.item > .msg-assistant')].at(-1).parentElement;
          const bottom = t.querySelector('.turn-foot.last').getBoundingClientRect().bottom, view = t.getBoundingClientRect();
          return { gap: t.scrollHeight - t.clientHeight - t.scrollTop, fits: answer.getBoundingClientRect().top >= view.top && bottom <= view.bottom };
        })()`);
        check(fit.fits && fit.gap <= 1, `${w} the whole answer and its controls are in view at the end`, fit);
      } else check(r.scrolls === 0 && moved === 0, `${w} the view never scrolls when the answer fits`, { scrolls: r.scrolls, free: r.room?.free, view: r.room?.view });
      const view = '.pane.focused .transcript-inner';
      const summary = await p.eval(`document.querySelector('${view} .turn-fold-sum')?.innerText`);
      check(/^Done · 4 of 4 · (\d+m )?\d+s · audit\.py changed$/.test(summary), `${w} the finished line has the completed count, the time and what came out`, summary);
      // One tap: everything the turn said and did, as its history has it, a row each and in that order.
      const story = () => p.eval(`__mod('lib/store.ts').then(async m => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const s = m.state.sessions['${result.id}'], words = t => 'said ' + t.trim().replace(/\\s+/g, ' ').slice(0, 14), want = [], ticks = [];
        for (const e of s.entries.slice(0, s.entries.findLastIndex(e => e.kind === 'assistant' && e.content.some(p => p.type === 'text' && p.text.startsWith('Upgrade'))) + 1)) if (e.kind === 'assistant') for (const part of e.content) {
          if (part.type === 'text' && part.text.trim()) want.push(words(part.text));
          else if (part.type === 'thinking') want.push('thought');
          else if (part.type === 'tool_call') part.name === 'task' ? ticks.push(e.ts) : want.push('did');
        }
        want.pop(); // the answer, below them
        // Rows out of view are not painted: read their words, not what is drawn of them.
        const rows = [...document.querySelectorAll('${view} > :is(.work-history, .work-report)')];
        const got = rows.map(e => !e.matches('.work-step') ? words(e.textContent) : e.querySelector('.thinking') ? 'thought' : 'did');
        const at = want.findIndex((row, i) => row !== got[i]);
        return { rows: want.length, same: want.join('|') === got.join('|'), differs: at < 0 ? got.slice(want.length) : [at, want.slice(at, at + 3), got.slice(at, at + 3)],
          told: rows.filter(e => e.matches('.work-step')).every(e => e.querySelector('.step-words, .thinking-preview')?.textContent.trim()),
          done: document.querySelectorAll('${view} .plan-stop[data-state="done"]').length,
          // A step says how long it took where that was a second or more (the plan's first four changes are its steps' ends).
          times: [...document.querySelectorAll('${view} .plan-stop .step-time')].map(e => !!e.innerText), took: ticks.slice(1).map((t, i) => t - ticks[i] >= 1000) };
      })`);
      await p.eval(`document.querySelector('${view} .work-head').click()`);
      const opened = await story();
      check(opened.rows >= 30 && opened.same && opened.told, `${w} one tap on the line shows every message and every action, a row each, in the order they happened`, opened);
      check(opened.done === 4 && opened.times.length === 4 && opened.times.some(Boolean) && opened.times.join() === opened.took.join(), `${w} above them the plan with its four ticks, and the time of every step that took a second or more`, opened);
      const work = shown => p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('work', '${shown}'))`);
      await p.eval(`document.querySelector('${view} .work-head').click()`);
      await work('hidden');
      check(await p.eval(`!document.querySelector('${view} .item-fold').getClientRects().length && document.querySelector('${view}').innerText.includes('Upgrade these three')`), `${w} work that is hidden in chats is gone once it is done, not the answer`);
      await work('line');
      check(await p.eval(`document.querySelector('${view} .turn-fold-sum')?.innerText`) === summary, `${w} restoring work brings back the same finished line`);
      await say('Thank you');
      await p.waitFor(`document.querySelector('${view}').innerText.includes('Thank you')`);
      check(await p.eval(`document.querySelector('${view} .turn-fold-sum').innerText === ${JSON.stringify(summary)} && !document.querySelector('${view} .plan-stop')`), `${w} next message leaves the finished line unchanged`);
      await p.eval(`document.querySelector('${view} .work-head').click()`);
      const again = await story();
      check(again.done === 4 && again.rows === opened.rows && again.same && again.told, `${w} and it still opens to the same story`, again);
      // ── turns without a plan: one line at the head, results and the answer below, nothing after the answer ──
      // The trails page is shown and then answered about (a bare "show me example.com" now ends at its picture).
      for (const [name, ask, card] of [['page', 'Show me trails.example.com', true], ['tests', 'run the tests of the server crate', false]]) {
        const s = (await c.rpc('create_session', { title: `Bare ${name}` })).result;
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.id}', { pane: m.workspace.focused() }))`);
        await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${s.id}']?.loaded)`);
        await p.eval(`new Promise(resolve => setTimeout(() => requestIdleCallback(() => resolve(true)), 600))`);
        await p.eval(`(${observeBare.toString()})()`);
        await c.rpc('send', { session_id: s.id, content: [{ type: 'text', text: ask }] });
        await p.waitFor('bare.done', 60000);
        const b = await p.eval('bare');
        console.log(w, name, JSON.stringify(b));
        check(b.samples > 20 && !b.swapped && !b.hidden && b.headDrift < 0.5 && b.viewDrift < 0.5, `${w} ${name}: the line stays at the head of the turn, the same line from its first step to a second after the end`, b);
        check(b.labels.length >= 2 && /^Worked for /.test(b.labels.at(-1)), `${w} ${name}: …it says what it does, then "Worked for" in place`, b.labels);
        check(b.order && b.answer != null && b.answerDrift < 1 && (!card || (b.card != null && b.cardDrift < 1)), `${w} ${name}: ${card ? 'the page and ' : ''}the answer arrive below it, in order, and do not move once drawn`, { order: b.order, answerDrift: b.answerDrift, cardDrift: b.cardDrift, card: b.card });
        check(b.ended && b.held >= 1000 && !b.after.length, `${w} ${name}: nothing under the answer's own row`, b.after);
      }
      check(!p.errors.length, `${w} no browser errors`, p.errors);
    } finally { c.close(); await p.close(); }
  }
  finish();
});
