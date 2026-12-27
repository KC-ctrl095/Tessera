// Opt in with E2E_OUT=/fresh/path sh tests/e2e/run.sh chat-showcase on each checkout.
// Same mock history and resting UI on both. No injected markup, styles or scroll offsets.
import fs from 'node:fs';
import path from 'node:path';
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';
import { fence } from '../../dev/answer-fixture.mjs';

const devices = [ // ship-shots CSS viewports, touch and native pixel ratios
  ['fold', 750, 832, true, 2.625], ['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625],
  ['tablet', 1316, 822, true, 2.25], ['win125', 1536, 816, false, 1.25], ['desktop', 1440, 900, false, 1],
];
const ordinary = [
  ['Check every chapter against the parts list and the repair rules, and tell me what is really missing.',
    'Just **part 10, repairs 4 and 6**. Part 11 has no parts list yet.'],
  ['Does the pair rule cover that?', 'Yes, if both come with a nut and a bolt.'],
  ['Which one should I do first?', 'Start with **4**. You’ll need its result for 6.'],
];

// Four nights in a 160-seat room. The grouped bars and the Markdown report use the same counts.
const chart = {
  type: 'bar', title: 'Tickets by night', labels: ['Thu', 'Fri', 'Sat', 'Sun'],
  series: [{ name: '2025', data: [64, 99, 136, 83] }, { name: '2026', data: [78, 116, 160, 76] }],
};
const card = {
  title: 'Winter concerts', value: 430, unit: 'tickets sold', tone: 'good',
  progress: { value: 430, max: 640, label: 'Seats sold' }, left: '210 seats left', right: '67% full',
};
const rich = ['Are ticket sales up from last year?', [
  'We’re **48 tickets ahead**. Saturday sold out, but Sunday is seven behind.',
  fence('card', card), fence('chart', chart),
].join('\n\n')];
const table = `| Show | Seats sold |
| --- | ---: |
| Thursday | 48.8% |
| Friday | 72.5% |
| Saturday | 100.0% |
| Sunday | 47.5% |`;
const code = `capacity = 160
sold = [78, 116, 160, 76]
for n in sold:
    print(f"{n / capacity:.1%}")`;
const report = ['How full is each show? Can I get the Python too?', [
  '**Sunday** has the most room, with 84 of 160 seats left.', table, fence('python', code),
].join('\n\n')];

async function seed(rpc, split) {
  const chat = (title, ...turns) => rpc('mock_session', { title, entries: turns.flatMap(([prompt, text]) => [
    { kind: 'user', text: prompt }, { kind: 'assistant', text },
  ]) });
  // This fixture supplies the first prompt and actual tool calls/results. Let the app fold them.
  const { id } = await rpc('mock_live_wall', { phase: 'seed', steps: 10, elapsed: 24000 });
  await rpc('mock_live_wall', { phase: 'finish', text: ordinary[0][1] });
  await rpc('update_session', { session_id: id, title: 'Handbook repairs' });
  for (const [prompt, text] of ordinary.slice(1)) {
    await rpc('mock_stream_delta', { session_id: id, prompt, text });
    await rpc('mock_stream_delta', { session_id: id, finish: true });
  }
  const sales = await chat('Winter concerts', rich);
  const counts = await chat('Ticket report', report);
  const side = split && await chat('Show times',
    ['When do the doors open?', 'At **7 pm** Thursday through Saturday and **6 pm** on Sunday. Music starts an hour later.'],
    ['What should I tell the volunteers?', 'Please arrive half an hour before doors open. Pick up your badge at the box office and meet me in the lobby.']);
  return { side, scenes: [
    ['ordinary', id, ordinary, '.turn-fold-head'],
    ['rich-reply', sales.id, [rich], '.answer-graph svg[role=img]'],
    ['table-code', counts.id, [report], 'pre code.hljs'],
  ] };
}

// Runs in the page. Include the local scrollers: these particular examples should fit even there.
function measure() {
  const shown = e => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const all = (s, root = document) => [...root.querySelectorAll(s)].filter(shown);
  const pane = document.querySelector('.pane.focused');
  const here = s => all(s, pane);
  const rect = e => e.getBoundingClientRect();
  const boxes = {}, overflow = [], clipped = [];
  const parts = '.bubble, .bubble-text, .turn-fold-head, .turn-fold-sum, .md-answer, .answer-stat, .answer-graph, .answer-plot, .table-wrap, table, .code-block, pre';
  const boxed = all(`.pane, .pane-head, .transcript, .transcript-inner, .msg-assistant, .composer, ${parts}`);
  for (const e of boxed) {
    const r = rect(e), name = e.classList[0] || e.localName;
    (boxes[name] ??= []).push([r.x, r.y, r.width, r.height].map(Math.round));
    const t = e.parentElement.closest('.transcript');
    const b = t ? rect(t) : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    if (!r.width || !r.height || r.left < b.left - 1 || r.right > b.right + 1 || r.top < b.top - 1 || r.bottom > b.bottom + 1) clipped.push(name);
  }
  // The button that enlarges a figure is as big as a finger: it reaches into the panel's own padding, and stays in the
  // panel. Without it everything has to fit its box.
  const enlarge = all('.figure-open');
  for (const e of enlarge) if (rect(e).right > rect(e.closest('.answer-visual')).right) clipped.push('figure-open');
  for (const e of enlarge) e.style.display = 'none';
  for (const e of boxed) if (e.scrollWidth > e.clientWidth + 1) overflow.push([e.classList[0] || e.localName, e.scrollWidth - e.clientWidth]);
  for (const e of enlarge) e.style.display = '';
  // Check the order on screen too. Rectangles that fit individually could still overlap.
  let bottom = 0;
  for (const e of here('.bubble, .turn-fold-head, .md-answer > *')) {
    const r = rect(e);
    if (r.top < bottom - 1) clipped.push(`overlap: ${e.className || e.localName}`);
    bottom = r.bottom;
  }
  const bars = here('.answer-graph svg[role=img] rect').map(rect).sort((a, b) => a.x - b.x);
  const meter = pane.querySelector('.answer-stat [role=progressbar]');
  return {
    boxes, overflow, clipped, page: document.documentElement.scrollWidth - innerWidth,
    theme: document.documentElement.dataset.theme, panes: all('.pane').length, split: !!all('.dual-handle').length,
    prompts: here('.bubble-text').map(e => e.innerText), prose: here('.md-answer > p').map(e => e.innerText),
    folds: here('.turn-fold-head[aria-expanded=false]').map(e => e.innerText), tools: here('.tool-head, .steps-head').length,
    card: here('.answer-stat')[0]?.innerText, meter: [meter?.ariaValueNow, meter?.ariaValueMax],
    graph: here('.answer-graph')[0]?.innerText, summary: pane.querySelector('.answer-graph svg[role=img]')?.ariaLabel,
    bars: bars.map(r => Math.round(r.height)),
    grouped: bars.every((r, i) => r.width > 0 && r.height > 0 && (!i || bars[i - 1].right <= r.left + 1)),
    cells: here('.md-answer table tr').map(r => [...r.cells].map(c => c.innerText)),
    // A plain table on the baseline: nothing is drawn under its amounts.
    scale: here('.md-answer td:last-child').filter(c => getComputedStyle(c, '::after').content !== 'none').length,
    code: here('.md-answer pre code.language-python.hljs')[0]?.innerText.trimEnd(),
  };
}

const json = JSON.stringify;
function verify(file, m, scene, turns, split, theme) {
  check(m.theme === theme && m.panes === (split ? 2 : 1) && (!split || m.split) && m.boxes.composer?.length === m.panes,
    `${file} theme, tiles and composer`, m.boxes);
  check(!m.clipped.length && !m.overflow.length && m.page <= 1, `${file} whole turns in view, no sideways scrolling`,
    { clipped: m.clipped, overflow: m.overflow, page: m.page });
  check(json(m.prompts) === json(turns.map(([q]) => q)) && json(m.prose) === json(turns.map(([, a]) => a.split('\n')[0].replaceAll('**', ''))),
    `${file} questions and answers in order`, { prompts: m.prompts, prose: m.prose });
  if (scene === 'ordinary') {
    check(m.folds.length === 1 && /^Worked for .* · [1-9]\d* actions?$/.test(m.folds[0]) && !m.tools, `${file} finished tool work folded into one line that counts its actions`, m.folds);
  } else if (scene === 'rich-reply') {
    check([card.title, card.value, card.unit, card.left, card.right].every(s => m.card?.includes(s)) && m.meter.join() === '430,640',
      `${file} sales card and capacity`, m.card);
    const values = chart.labels.flatMap((_, i) => chart.series.map(s => s.data[i]));
    const scale = Math.max(...m.bars) / Math.max(...values);
    check(m.grouped && m.bars.length === values.length && values.every((v, i) => Math.abs(m.bars[i] - v * scale) <= 2)
      && m.graph?.includes(chart.title) && chart.labels.every(l => m.graph.includes(l))
      && chart.series.every(s => m.graph.includes(s.name) && s.data.every((n, i) => m.summary?.includes(`${chart.labels[i]} ${n}`))),
      `${file} two series, four pairs and exact values`, { graph: m.graph, bars: m.bars, summary: m.summary });
  } else {
    const cells = table.split('\n').filter((_, i) => i !== 1).map(row => row.slice(2, -2).split(' | '));
    check(json(m.cells) === json(cells) && m.code === code, `${file} complete Markdown table and highlighted Python`, { cells: m.cells, code: m.code });
    check(m.scale === 0, `${file} table stays plain`, m.scale);
  }
}

async function capture([name, w, h, touch, dpr]) {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient('Chat fixtures');
  const split = name === 'fold';
  const open = (id, extra = false) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${json(id)}, ${extra ? '{ beside: true }' : '{ pane: m.workspace.focused() }'}))`);
  try {
    const { side, scenes } = await seed(async (method, params) => {
      const r = await c.rpc(method, params);
      if (r.error) throw Error(`${method}: ${json(r.error)}`);
      return r.result;
    }, split);
    await p.viewport(w, h, touch, dpr);
    await signIn(p, 'Review device');
    // Use the normal compact rail on wide screens, not the mock's unrelated chat list.
    await p.eval(`document.querySelector('.shell > .sidebar [aria-label="Hide sidebar"]')?.click()`);
    if (split) await open(side.id);
    for (const [scene, id, turns, marker] of scenes) {
      await open(id, split && scene === 'ordinary');
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
      // Still photograph a broken fallback and keep collecting the other scenes on a regression.
      await p.waitFor(`document.querySelector('.pane.focused ${marker}') && !document.querySelector('.toast-msg')`, 10000)
        .catch(() => check(false, `${name} ${scene} did not settle on ${marker}`));
      for (const theme of ['dark', 'light']) {
        await p.theme(theme);
        await p.eval('document.fonts.ready.then(() => true)');
        await sleep(300);
        const file = `${scene}-${name}-${theme}.png`;
        await p.shot(path.join(SHOTS, file));
        const m = await p.eval(`(${measure})()`);
        fs.appendFileSync(path.join(SHOTS, 'layout.jsonl'), json({ file, ...m }) + '\n');
        verify(file, m, scene, turns, split, theme);
      }
    }
    check(!p.errors.length, `${name} no browser errors`, p.errors);
  } finally {
    c.close();
    await p.close();
    await p.conn.send('Target.disposeBrowserContext', { browserContextId: p.contextId });
  }
}

run(async () => {
  if (process.env.REAL_TOKEN) throw Error('Run chat-showcase with the mock only');
  if (fs.existsSync(path.join(SHOTS, 'layout.jsonl'))) throw Error('Choose a fresh E2E_OUT for each checkout');
  for (const d of devices) await capture(d);
  finish();
});
