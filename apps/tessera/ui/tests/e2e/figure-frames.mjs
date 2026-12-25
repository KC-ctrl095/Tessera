// A figure never hides or moves what comes after it.
//
// Every figure (a placed board, a board in a tool row, an answer diagram) gets
// its frame when its slot is made and keeps it (a drawing of the app's own settles
// once to its own height when its code arrives): whatever happens to its own
// content (a page that never reports its size, a chunk that never arrives, a
// diagram that is never measured, a figure mounted again), the lines after it
// in its answer and every later row are visible from the moment they are on the
// page and stay where they first appeared. One case per way a figure can wait:
//   · the page's frame never reports;
//   · the reader scrolls away before the figure is measured, and back;
//   · a background tab (long timers never fire);
//   · reduced motion;
//   · ten figures in history;
//   · the figure's code never arrives;
//   · a diagram that is never measured;
//   · a figure mounted again (another chat and back).
import fs from "node:fs";
import path from "node:path";
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
async function openChat(p, sid) {
  await ws(p, `m.openSession('${sid}', { pane: m.workspace.focused() })`);
  return ws(p, `return m.workspace.order().find(id => m.workspace.panes[id].content.sessionId === '${sid}')`);
}

const opening = 'The opening paragraph says what the figure below is about before it shows.';
const under = 'This paragraph sits under the figure and has to stay readable where it first appeared.';
const closing = 'A last paragraph closes the answer, well after the figure and its frame.';
const placed = [opening, '```visual\n{board}\n```', under, closing].join('\n\n');
/** Two later turns; the last question names the case, so only its own chat is followed. */
const laterFor = (label) => [
  ['A later question that has nothing to do with the figure.', 'A later answer that must be readable as soon as the chat opens, whatever the figure above it does.'],
  [`Last question of the chat (${label}).`, 'The last answer of the chat, also readable at once and never moved by a figure above it.'],
];
// A page without a laid-out body draws nothing.
const silent = '<style>body{display:none}</style><p>This page never says how tall it is.</p>';

/**
 * In the page: follow every line after the first figure matching `fig` (answer
 * paragraphs and list items, user messages), each measured from the nearest
 * figure above it (what a figure's frame can move), and every such figure's
 * height; sampled on each animation frame and every 5 ms, once the chat whose
 * last question holds `marker` is shown. A line counts from its first sample
 * with a box; `hidden` counts samples where it had a box but was not visible.
 */
function followAfter(fig, marker) {
  const out = window.after = { lines: {}, frame: null, frames: {}, samples: 0, done: false };
  const visible = (e) => e.checkVisibility({ visibilityProperty: true });
  function sample() {
    const content = document.querySelector('.pane.focused .transcript-inner');
    const figs = content ? [...content.querySelectorAll(fig)] : [];
    if (!figs.length) return;
    const rows = [...content.querySelectorAll('.msg-user, .md-answer p, .md-answer li')];
    // The chat shown before this one is not followed.
    if (!rows.some((el) => el.matches('.msg-user') && el.textContent.includes(marker))) return;
    out.samples++;
    const boxes = figs.map((f) => f.getBoundingClientRect());
    // What the reader can see: a figure off the screen may take its own height, the page keeps its place.
    const view = content.closest('.transcript').getBoundingClientRect();
    const seenNow = (b) => b.bottom > view.top && b.top < view.bottom;
    figs.forEach((f, i) => {
      if (!boxes[i].height) return;
      const key = f.dataset.visualCall ?? f.dataset.board ?? `#${i}`;
      const t = out.frames[key] ??= { h: boxes[i].height, dh: 0 };
      if (!seenNow(boxes[i])) { t.h = null; return; }
      t.h ??= boxes[i].height;
      t.dh = Math.max(t.dh, Math.abs(boxes[i].height - t.h));
    });
    out.frame = Object.values(out.frames)[0] ?? null;
    if (out.frame) out.frame = { ...out.frame, dh: Math.max(...Object.values(out.frames).map((t) => t.dh)) };
    // The same words can come back (a repeated answer): the nth of them is its own line.
    const seen = new Map();
    for (const el of rows) {
      let at = -1;
      for (let i = figs.length - 1; i >= 0; i--) if (!figs[i].contains(el) && figs[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) { at = i; break; }
      if (at < 0 || figs.some((f) => f.contains(el))) continue;
      const text = el.textContent.trim();
      if (text.length < 16) continue;
      const r = el.getBoundingClientRect();
      if (!r.height) continue;
      const n = (seen.get(text) ?? 0) + 1;
      seen.set(text, n);
      const key = `${text.slice(0, 40)}${n > 1 ? ` #${n}` : ''}`;
      const t = out.lines[key] ??= { content: r.top - boxes[at].top, dContent: 0, hidden: 0, seen: 0 };
      t.seen++;
      if (!visible(el)) t.hidden++;
      if (!seenNow(boxes[at])) { t.content = null; continue; }
      t.content ??= r.top - boxes[at].top;
      t.dContent = Math.max(t.dContent, Math.abs(r.top - boxes[at].top - t.content));
    }
  }
  const timer = setInterval(sample, 5);
  (function frame() { if (!out.done) { sample(); requestAnimationFrame(frame); } else clearInterval(timer); })();
}
const startFollowing = (m, fig, marker) => m.eval(`(${followAfter.toString()})(${JSON.stringify(fig)}, ${JSON.stringify(marker)})`);
const stopFollowing = (m) => m.eval(`(() => { window.after.done = true; return window.after; })()`);
const worst = (o, k) => Math.max(0, ...Object.values(o).map((v) => v[k] ?? 0));
const hidden = (r) => Object.fromEntries(Object.entries(r.lines).filter(([, v]) => v.hidden));
const movedLines = (r) => Object.fromEntries(Object.entries(r.lines).filter(([, v]) => v.dContent > 1));

/**
 * The lines after the figure: all seen, none ever hidden; the ones in `need` (its own answer
 * and the turns after it) never moved relative to it; the figure's frame kept its height.
 */
function expectCalm(label, r, need) {
  const keys = Object.keys(r.lines);
  check(r.samples > 40 && need.every((n) => keys.some((k) => k.startsWith(n.slice(0, 40)))),
    `${label}: the figure and the lines after it are followed`, { samples: r.samples, keys });
  check(worst(r.lines, 'hidden') === 0, `${label}: no line after the figure is ever hidden`, hidden(r));
  const near = { ...r, lines: Object.fromEntries(Object.entries(r.lines).filter(([k]) => need.some((n) => k.startsWith(n.slice(0, 40))))) };
  check(worst(near.lines, 'dContent') <= 1, `${label}: no line after the figure moves`, movedLines(near));
  check(!!r.frame && r.frame.dh <= 1, `${label}: the figure keeps the frame it first showed with`, r.frames);
}

/**
 * A drawing of the app's own (a diagram, cards, a chart): while its code loads its slot holds an
 * estimate, and when it draws the slot takes the drawing's own height, once (it is never cut). The
 * lines after it are never hidden and move only as far as that one settle.
 */
function expectSettled(label, r, need) {
  const keys = Object.keys(r.lines);
  check(r.samples > 40 && need.every((n) => keys.some((k) => k.startsWith(n.slice(0, 40)))),
    `${label}: the figure and the lines after it are followed`, { samples: r.samples, keys });
  check(worst(r.lines, 'hidden') === 0, `${label}: no line after the figure is ever hidden`, hidden(r));
  const near = Object.entries(r.lines).filter(([k]) => need.some((n) => k.startsWith(n.slice(0, 40))));
  const dh = r.frame?.dh ?? -1;
  check(!!r.frame && near.every(([, l]) => Math.abs(l.dContent - dh) <= 1),
    `${label}: the lines after the figure move only as far as its slot settled`, { dh, lines: Object.fromEntries(near.map(([k, l]) => [k.slice(0, 24), l.dContent])) });
}

const laterLines = (label) => laterFor(label).flat();
/** A fresh phone, signed in; `before` runs before the app's first page. */
async function phone(name, before) {
  const m = await device();
  await before?.(m);
  await m.viewport(412, 915, true, 2.625);
  await signIn(m, name);
  await m.theme('dark');
  await m.eval('document.fonts.ready.then(() => true)');
  return m;
}
/** Open `session` (its last question names `label`), follow the lines after `fig` for `ms`. */
async function openAndFollow(m, session, fig, ms, label) {
  await startFollowing(m, fig, `(${label})`);
  const P = await openChat(m, session);
  await sleep(ms);
  return { r: await stopFollowing(m), P };
}
const placedChat = (label, html = silent) => mock('/__mock/visual-chat', { study: true, title: 'Quiet page', html, answer: placed, more: laterFor(label) });

run(async () => {
  await mock('/__mock/reset');

  // ── the page's frame never reports ─────────────────────────────────────
  console.log('— a page that never reports its size');
  let m = await phone('Frames quiet');
  await m.eval(`Promise.all([document.fonts.ready, __mod('components/board/InlineVisual.tsx')]).then(() => true)`);
  let s = await placedChat('quiet');
  let { r, P } = await openAndFollow(m, s.session.id, '.md-answer .ivis', 7000, 'quiet');
  // It gives its empty frame back once: the lines after it come up by that much, together.
  expectSettled('a page that draws nothing', r, [under, closing, ...laterLines('quiet')]);
  const inside = await m.eval(`(() => { const f = document.querySelector('[data-pane-id="${P}"] .md-answer .ivis'); const n = f?.querySelector('.ivis-line');
    return { line: !!n && n.checkVisibility({ visibilityProperty: true }) && n.innerText.replace(/\\s+/g, ' '), h: f?.getBoundingClientRect().height ?? 0 }; })()`);
  check(/^Nothing was drawn\. Try again$/.test(inside.line) && inside.h > 40 && inside.h <= 72, '…and is a line with a way to try again, not an empty frame', inside);

  // ── a figure mounted again ─────────────────────────────────────────────
  console.log('— the same figure mounted again');
  const other = await mock('/__mock/visual-chat', { count: 0, more: [['Something else entirely.', 'A chat without figures, opened in between.']] });
  await openChat(m, other.session.id);
  await sleep(600);
  ({ r } = await openAndFollow(m, s.session.id, '.md-answer .ivis', 3000, 'quiet'));
  expectCalm('mounted again', r, [under, closing, ...laterLines('quiet')]);

  // ── scrolled away before it was measured, and back ─────────────────────
  console.log('— scrolled away and back before it was measured');
  const pad = Array.from({ length: 8 }, (_, i) => [`Earlier question number ${i + 1}, asked well before the figure.`, `Earlier answer number ${i + 1}. ` + 'It is long enough to fill a good part of a phone screen on its own. '.repeat(6)]);
  const long = await mock('/__mock/visual-chat', { study: true, title: 'Quiet page', html: silent, answer: placed, more: [...laterFor('away'), ...pad] });
  await startFollowing(m, '.md-answer .ivis', '(away)');
  P = await openChat(m, long.session.id);
  await sleep(500);
  const t = `[data-pane-id="${P}"] .transcript`;
  for (const to of ['fig', 'end', 'fig', 'end', 'fig']) {
    await m.eval(`(() => { const t = document.querySelector('${t}'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      if (${JSON.stringify(to)} === 'end') t.scrollTop = t.scrollHeight; else document.querySelector('${t} .md-answer .ivis').scrollIntoView({ block: 'start' }); })()`);
    await sleep(to === 'fig' ? 700 : 300);
  }
  await sleep(1500);
  r = await stopFollowing(m);
  expectSettled('scrolled away and back', r, [under, closing, ...laterLines('away')]);
  console.log('quiet errors:', m.errors);
  check(!m.errors.length, 'no page errors (quiet page)');
  await m.close();

  // ── a background tab: long timers never fire ───────────────────────────
  console.log('— a background tab');
  m = await phone('Frames background', (p) => p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    // A throttled background tab: timers of a second or more never fire while the test looks.
    const set = window.setTimeout; window.setTimeout = (f, ms, ...a) => (ms >= 1000 ? 0 : set(f, ms, ...a)); })()` }));
  s = await placedChat('background');
  ({ r } = await openAndFollow(m, s.session.id, '.md-answer .ivis', 4000, 'background'));
  expectCalm('a background tab', r, [under, closing, ...laterLines('background')]);
  await m.close();

  // ── reduced motion ─────────────────────────────────────────────────────
  console.log('— reduced motion');
  m = await phone('Frames still', (p) => p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }));
  s = await placedChat('still');
  ({ r } = await openAndFollow(m, s.session.id, '.md-answer .ivis', 4000, 'still'));
  expectSettled('reduced motion', r, [under, closing, ...laterLines('still')]);
  await m.close();

  // ── ten figures in history ─────────────────────────────────────────────
  console.log('— ten figures in history');
  m = await phone('Frames ten');
  s = await mock('/__mock/visual-chat', { count: 10, kinds: ['compare', 'line', 'kpi', 'notes', 'picture'], more: laterFor('ten') });
  // The first figure of the chat and everything after it, as the chat opens at its end.
  ({ r } = await openAndFollow(m, s.session.id, '.ivis', 4500, 'ten'));
  // Nobody has touched the chat: the one on the screen takes its own height, once, and the lines after it go with it.
  expectSettled('ten figures', r, laterLines('ten'));
  const frames = await m.eval(`[...document.querySelectorAll('.pane.focused .ivis-body')].map(b => Math.round(b.getBoundingClientRect().height))`);
  check(frames.length >= 2 && frames.every((h) => h > 60), '…every figure on the page has a frame', frames);
  await m.close();

  // ── the figure's code never arrives ────────────────────────────────────
  console.log('— the figure\'s code never arrives');
  // Every request for the figure's module waits for good (nobody answers the paused request), from
  // before the app starts: it is loaded ahead of need.
  m = await phone('Frames no chunk', (p) => p.send('Fetch.enable', { patterns: [{ urlPattern: '*InlineVisual*' }] }));
  s = await placedChat('no code', '<p style="padding:12px">A page that would draw at once.</p>');
  ({ r, P } = await openAndFollow(m, s.session.id, '.md-answer > :is(.answer-placed, [data-hold-rest])', 7000, 'no code'));
  expectCalm('the code never arrives', r, [under, closing, ...laterLines('no code')]);
  const slot = await m.eval(`(() => { const s = document.querySelector('[data-pane-id="${P}"] .md-answer > :is(.answer-placed, [data-hold-rest])'); return s ? { h: s.getBoundingClientRect().height, text: getComputedStyle(s, '::before').content, name: s.textContent.trim() } : null; })()`);
  await m.shot(path.join(SHOTS, 'figure-frames', 'no-code.png'));
  check(!!slot && slot.h > 100 && slot.text === '"Still loading"' && !slot.name, '…its frame says so once the wait is over, and never its name', slot);
  await m.close();

  // ── a diagram that is never measured ───────────────────────────────────
  console.log('— a diagram that is never measured');
  m = await phone('Frames diagram', (p) => p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    // The diagram's width probe never reports (an observer that never fires for it).
    const R = window.ResizeObserver;
    window.ResizeObserver = class extends R { observe(el, o) { if (el?.classList?.contains('diagram-width')) return; super.observe(el, o); } }; })()` }));
  const diagram = JSON.stringify({ title: 'From question to answer', nodes: [{ id: 'q', label: 'Question' }, { id: 'w', label: 'Work' }, { id: 'a', label: 'Answer' }], edges: [['q', 'w', 'starts'], ['w', 'a', 'ends']] });
  s = await mock('/__mock/visual-chat', { count: 0, more: [['How does a turn go?', [opening, '```diagram\n' + diagram + '\n```', under, closing].join('\n\n')], ...laterFor('diagram')] });
  ({ r } = await openAndFollow(m, s.session.id, '.md-answer .answer-diagram', 4000, 'diagram'));
  expectSettled('a diagram never measured', r, [under, closing, ...laterLines('diagram')]);
  await m.close();

  await measuredBoards();
  await ticking();
  await pictures();
  await overlays();
  await history();
  await heldBoard();
  finish();
});

// A board the agent drew and the next message did not place: it was held back while that message was
// written, so it shows under what was read meanwhile. The answer stays where it first appeared.
async function heldBoard() {
  console.log('— a board the answer did not place');
  const m = await phone('Held board');
  const chat = (await mock('/__mock/visual-chat', { study: true, title: 'Chart', html: '<p style="padding:12px">Balance</p>', answer: under })).session;
  // The mock's real entries, with the answer still being written.
  await m.eval(`__mod('lib/store.ts').then(async ({ state, setState, ensureLoaded }) => {
    const id = '${chat.id}';
    await ensureLoaded(id);
    const entries = JSON.parse(JSON.stringify(state.sessions[id].entries));
    const answer = entries.at(-1);
    const put = (...args) => setState('sessions', id, ...args);
    put('info', 'status', 'running');
    put('entries', entries.slice(0, -1));
    put('streaming', { content: answer.content, startedAt: Date.now(), model: answer.model, ended: false });
    window.finishRow = () => { put('entries', entries); put('streaming', null); put('info', 'status', 'idle'); };
  })`);
  await openChat(m, chat.id);
  const line = `[...document.querySelectorAll('.pane.focused .md-answer p')].find(p => p.textContent.includes('${under}'))`;
  await m.waitFor(`!!${line}`);
  await sleep(500);
  const before = await m.eval(`[...document.querySelectorAll('.pane.focused .ivis')].filter(f => f.offsetHeight && f.checkVisibility({ visibilityProperty: true, opacityProperty: true })).length`);
  check(before === 0, 'while the answer is written the board is held back', { before });
  await m.eval(`(() => {
    const stats = window.rowStats = { seen: 0, drift: 0, missing: 0 };
    function sample() {
      if (stats.done) return;
      const p = ${line};
      if (!p?.offsetHeight || !p.checkVisibility({ visibilityProperty: true })) stats.missing++;
      else {
        const y = p.getBoundingClientRect().top - p.closest('.transcript-inner').getBoundingClientRect().top;
        stats.y ??= y;
        stats.seen++;
        stats.drift = Math.max(stats.drift, Math.abs(stats.y - y));
      }
      requestAnimationFrame(sample);
    }
    sample();
    finishRow();
  })()`);
  await m.waitFor(`document.querySelector('.pane.focused .ivis .ready iframe')`, 8000).catch(() => {});
  await sleep(600);
  const r = await m.eval(`(() => {
    rowStats.done = true;
    const figures = [...document.querySelectorAll('.pane.focused .ivis')].filter(f => f.offsetHeight && f.checkVisibility({ visibilityProperty: true }));
    const p = ${line};
    return { ...rowStats, figures: figures.length, drawn: !!figures[0]?.querySelector('.ready iframe'),
      under: figures[0] ? figures[0].getBoundingClientRect().top - p.getBoundingClientRect().bottom : null };
  })()`);
  check(r.seen > 2 && !r.missing && r.drift <= 1, 'a board the answer did not place: the answer stays where it first appeared', r);
  check(r.figures === 1 && r.drawn && r.under >= 0, '…and the board shows once, under the answer', r);
  check(!m.errors.length, 'no page errors with a held board', m.errors);
  await m.close();
}

// The first useful report fits a board to its page while nobody has touched the chat,
// also with text or later messages under it (shown.mjs holds what a reader sees).
async function measuredBoards() {
  const m = await phone('Measured boards');
  const end = [opening, '```visual\n{board}\n```'].join('\n\n');
  for (const [label, height, answer, more] of [
    ['last', 387, end, []], ['short', 126, end, []], ['wide', 134, end, []],
    ['prose', 387, placed, []], ['later', 387, end, laterFor('later')],
  ]) {
    const s = await mock('/__mock/visual-chat', { study: true, title: label, html: `<div style="height:${height}px;width:${label === 'wide' ? '900px' : '100%'}">Measured page</div>`, answer, more });
    const f = `.pane.focused .md-answer .ivis[data-board="${s.boards[0]}"]`;
    await openChat(m, s.session.id);
    await m.waitFor(`document.querySelector('${f} .ivis-frame-box.ready')`);
    await sleep(300);
    const shown = await m.eval(`(() => {
      const v = document.querySelector('${f}');
      const note = v.querySelector('.ivis-line');
      return { h: v.querySelector('.ivis-body').clientHeight, drawn: v.querySelector('.ready iframe')?.checkVisibility({ visibilityProperty: true }),
        w: v.querySelector('iframe').getBoundingClientRect().width, col: v.querySelector('.ivis-body').clientWidth,
        note: note?.textContent ?? null, more: v.querySelector('.ivis-more')?.textContent.trim() ?? null };
    })()`);
    if (label === 'wide') {
      check(shown.drawn && !shown.note && Math.abs(shown.w - shown.col) <= 1 && Math.abs(shown.h - height * shown.col / 900) <= 1,
        'a last overwide page is drawn smaller, whole, in a frame of its own height', shown);
    } else {
      check(shown.drawn && !shown.note && !shown.more && Math.abs(shown.h - height) <= 1, `${label}: the first report of a chat just opened fits the board to its own height`, shown);
    }
  }
  check(!m.errors.length, 'no page errors (measured boards)', m.errors);
  await m.close();
}
// ── a page whose text changes every frame is not rescanned at that pace (measure.js) ──
async function ticking() {
  console.log('— a ticking counter');
  const m = await phone('Frames ticking');
  const s = await mock('/__mock/visual-chat', { count: 1, kinds: ['ticker'] });
  const P = await openChat(m, s.session.id);
  const drawn = await waitFor(() => m.eval(`document.querySelector('[data-pane-id="${P}"] .ivis-frame-box.ready') ? true : null`), 10000);
  const ft = drawn ? await waitFor(async () => (await m.conn.send('Target.getTargets')).targetInfos.find((t) => t.type === 'iframe' && t.url.includes(s.boards[0])), 8000) : null;
  let scans = null;
  if (ft) {
    const { sessionId } = await m.conn.send('Target.attachToTarget', { targetId: ft.targetId, flatten: true });
    const inner = { eval: async (expr) => (await m.conn.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value };
    await inner.eval(`(() => { window.__scans = 0; const make = Document.prototype.createRange; Document.prototype.createRange = function () { window.__scans++; return make.call(this); }; return true; })()`);
    await sleep(3000);
    scans = await inner.eval('window.__scans');
    await m.conn.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
  check(!!drawn && typeof scans === 'number' && scans <= 6, 'a counter whose text changes every frame is not rescanned many times a second (scans in 3 s)', { scans, drawn: !!drawn, frame: !!ft });
  console.log('ticking errors:', m.errors);
  check(!m.errors.length, 'no page errors (ticking)');
  await m.close();
}

// ── a page's large picture: kept only near the screen; a bad decode is a passing failure ───
const waitFor = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  return null;
};
const previewCalls = async () => (await (await fetch(`${MOCK}/__mock/page-preview`)).json()).calls;
async function showPage(probe, m, text = 'show me example.com') {
  const chat = (await probe.rpc('create_session', {})).result;
  const P = await openChat(m, chat.id);
  await probe.rpc('send', { session_id: chat.id, content: [{ type: 'text', text }] });
  await waitFor(async () => (await probe.rpc('get_session', { session_id: chat.id })).result?.info?.status === 'idle', 20000);
  return { chat, P };
}
const card = (m, P) => m.eval(`(() => { const v = document.querySelector('[data-pane-id="${P}"] .inline-web'), shot = v?.querySelector('.inline-web-shot'), img = shot?.querySelector('img');
  return v ? { state: v.dataset.preview ?? null, shotH: shot ? Math.round(shot.getBoundingClientRect().height) : null, big: !!img && img.src.length > 4000 } : null; })()`);

async function pictures() {
  console.log('— a page picture is kept only near the screen');
  await mock('/__mock/page-preview?delay=0');
  const probe = await wsClient('frames');
  const m = await phone('Pictures near');
  const { P } = await showPage(probe, m);
  const shown = await waitFor(async () => { const c = await card(m, P); return c?.big ? c : null; }, 8000);
  check(!!shown && shown.shotH > 150, 'the large picture is shown in its frame', shown);
  // A long stretch of chat after it: the card is now thousands of pixels above what is seen.
  await m.eval(`(() => { const t = document.querySelector('[data-pane-id="${P}"] .transcript'); const s = document.createElement('div'); s.id = 'far-spacer'; s.style.height = '5000px';
    t.querySelector('.transcript-inner').append(s); t.scrollTop = t.scrollHeight; return true; })()`);
  await sleep(4500);
  const far = await card(m, P);
  check(!!far && !far.big && Math.abs(far.shotH - shown.shotH) <= 1, 'far from the screen the card lets its picture go and keeps its shape', { far, shown });
  await m.eval(`(() => { document.getElementById('far-spacer').remove(); document.querySelector('[data-pane-id="${P}"] .inline-web').scrollIntoView({ block: 'center' }); return true; })()`);
  const back = await waitFor(async () => { const c = await card(m, P); return c?.big ? c : null; }, 5000);
  check(!!back && (await previewCalls()).length === 1, '…back near the screen it shows again, from the chat\'s cache', { back, calls: (await previewCalls()).length });

  console.log('— a picture that fails to decode is asked for again later');
  await mock('/__mock/page-preview?corrupt=1');
  const bad = await showPage(probe, m);
  const stand = await waitFor(async () => { const c = await card(m, bad.P); return c?.state === 'stand-in' ? c : null; }, 8000);
  const again = await m.eval(`Promise.all([__mod('lib/pagePreview.ts'), __mod('lib/store.ts')]).then(([pp, st]) => {
    const s = st.state.sessions[${JSON.stringify(bad.chat.id)}];
    const id = Object.values(s.results).map(r => r.details?.preview?.id).find(Boolean);
    const view = document.querySelector('[data-pane-id="${bad.P}"] .transcript');
    return { id: !!id, retry: pp.retryIn(view, ${JSON.stringify(bad.chat.id)}, id) };
  })`);
  check(!!stand && again.id && typeof again.retry === 'number' && again.retry > 0, 'a picture that could not be decoded is a passing failure: it is asked for again later', { stand, again });
  console.log('pictures errors:', m.errors);
  check(!m.errors.length, 'no page errors (pictures)');
  await m.close();

  // ── one owner for focus ──
  console.log('— a picture brought on a metered link leaves the keyboard where it is');
  await mock('/__mock/page-preview?delay=0');
  const mt = await phone('Pictures metered', (p) => p.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(Navigator.prototype, 'connection', { configurable: true, get: () => ({ saveData: true, type: 'wifi', addEventListener() {} }) });` }));
  const { P: D } = await showPage(probe, mt);
  await waitFor(() => mt.eval(`!!document.querySelector('[data-pane-id="${D}"] button.inline-web-thumb')`), 8000);
  // The keyboard is in the message box; the picture is asked for without taking it (a tap that doesn't focus).
  const kept = await mt.eval(`(async () => { const box = document.querySelector('[data-pane-id="${D}"] textarea, [data-pane-id="${D}"] [contenteditable="true"]'); box.focus();
    document.querySelector('[data-pane-id="${D}"] button.inline-web-thumb').click();
    await new Promise(r => setTimeout(r, 300)); return { inBox: document.activeElement === box, at: document.activeElement?.className ?? '' }; })()`);
  check(kept.inBox, 'bringing the large picture never takes the keyboard from the message box', kept);
  console.log('metered errors:', mt.errors);
  check(!mt.errors.length, 'no page errors (metered)');
  await mt.close();
  probe.close();
}

// ── two overlays over one chat: closing one leaves the other's cover ──
async function overlays() {
  console.log('— two full views over one chat');
  const m = await phone('Overlays');
  const s = await mock('/__mock/visual-chat', { count: 2, kinds: ['compare', 'line'], more: laterFor('overlays') });
  const P = await openChat(m, s.session.id);
  await waitFor(() => m.eval(`document.querySelectorAll('[data-pane-id="${P}"] .ivis .figure-open').length === 2 || null`), 8000);
  // (They have the whole window: all of the app is what they cover.)
  const covered = () => m.eval(`(() => ({ views: document.querySelectorAll('.inline-full.whole').length, open: [...document.querySelectorAll('.shell')].filter(el => !el.inert).map(el => el.className) }))()`);
  await m.eval(`(() => { document.querySelectorAll('[data-pane-id="${P}"] .ivis .figure-open')[0].click(); return true; })()`);
  await waitFor(() => m.eval(`document.querySelectorAll('.inline-full.whole').length === 1 || null`), 4000);
  // A second view opens over the same chat while the first is still there (as the voice view can).
  await m.eval(`(() => { document.querySelectorAll('[data-pane-id="${P}"] .ivis .figure-open')[1].click(); return true; })()`);
  const two = await waitFor(async () => { const c = await covered(); return c.views === 2 ? c : null; }, 4000);
  // The first one closes; the second still covers the chat.
  await m.eval(`(() => { document.querySelector('.inline-full.whole .reader-back').click(); return true; })()`);
  const one = await waitFor(async () => { const c = await covered(); return c.views === 1 ? c : null; }, 4000);
  check(!!two && two.open.length === 0 && !!one && one.open.length === 0, 'closing one of two views over a chat leaves the chat covered by the other', { two, one });
  await m.eval(`(() => { document.querySelector('.inline-full.whole .reader-back').click(); return true; })()`);
  const none = await waitFor(async () => { const c = await covered(); return c.views === 0 ? c : null; }, 4000);
  check(!!none && none.open.length > 0, '…and closing the last one uncovers it', none);
  console.log('overlays errors:', m.errors);
  check(!m.errors.length, 'no page errors (overlays)');
  await m.close();
}

// ── captures: history chats that open with several figures (phone and desktop, dark) ──
async function history() {
  const out = path.join(SHOTS, 'figure-frames');
  fs.mkdirSync(out, { recursive: true });
  const quietPlaced = ['The opening paragraph says what the figure below is about.', '```visual\n{board}\n```', 'This paragraph sits under the figure.', 'A last paragraph closes the answer.'].join('\n\n');
  for (const [name, w, h, touch, dpr] of [['phone', 412, 915, true, 2.625], ['desktop', 1440, 900, false, 1]]) {
    console.log(`— captures: history at ${name}`);
    const m = await device();
    await m.viewport(w, h, touch, dpr);
    await signIn(m, `History ${name}`);
    await m.theme('dark');
    await m.eval('document.fonts.ready.then(() => true)');
    const shot = (label) => m.shot(path.join(out, `history-${label}-${name}.png`));
    const five = await mock('/__mock/visual-chat', { count: 5, kinds: ['compare', 'line', 'kpi', 'notes', 'picture'], more: [['And one more question after all that.', 'A later answer, readable at once under the figures above it.']] });
    await openChat(m, five.session.id);
    await sleep(120);
    await shot('five-at-once');
    await sleep(2500);
    await shot('five-settled');
    await m.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true })); t.scrollTop = Math.max(0, t.scrollHeight / 2 - t.clientHeight / 2); return true; })()`);
    await sleep(1500);
    await shot('five-middle');
    const quiet = await mock('/__mock/visual-chat', { study: true, title: 'Quiet page', html: silent, answer: quietPlaced, more: [['A later question.', 'A later answer, there at once.']] });
    await openChat(m, quiet.session.id);
    await sleep(150);
    await shot('quiet-at-once');
    await sleep(6500);
    await shot('quiet-after-deadline');
    // The five-figure chat again: its frames now at the heights remembered from the first showing.
    await openChat(m, five.session.id);
    await sleep(150);
    await shot('five-again-at-once');
    // The dashboard is the last result. Check the actual drawing, not just that it appeared.
    const probe = await wsClient('history');
    const dash = (await probe.rpc('create_session', {})).result;
    await openChat(m, dash.id);
    await probe.rpc('send', { session_id: dash.id, content: [{ type: 'text', text: 'Draw a dashboard of my server' }] });
    const drawn = await waitFor(() => m.eval(`(() => { const b = document.querySelector('.pane.focused .md-answer .ivis .ivis-frame-box'); return b?.classList.contains('ready') ? b.className : null; })()`), 15000);
    check(drawn === 'ivis-frame-box ready', `${name}: a dashboard taller than its first frame is drawn in it, not noted as not fitting`, drawn);
    await sleep(600);
    const dashboard = await m.eval(`__mod('lib/frameMemory.ts').then(mem => {
      // What is shown of it is its box: the page's own window may be taller (lib/visualFrame.ts, sizeGuard).
      const v = document.querySelector('.pane.focused .md-answer .ivis'), f = v?.querySelector('iframe');
      return f && { shown: f.parentElement.clientHeight, content: mem.knownHeight(v.dataset.board, f.clientWidth) };
    })`);
    check(dashboard?.content > 320 && Math.abs(dashboard.shown - dashboard.content) <= 1,
      `${name}: the complete dashboard fits the first time without an inner scroll`, dashboard);
    await shot('dashboard-first');
    probe.close();
    check(!m.errors.length, `no page errors (captures ${name})`, m.errors);
    await m.close();
  }
}
