import path from 'node:path';
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';
import { fence } from '../../dev/answer-fixture.mjs';

const tree = {
  title: 'Garden water', arrows: false,
  nodes: [
    { id: 'mains', label: 'Rain and mains', shape: 'round' },
    { id: 'pump', label: 'Filter and pump', tone: 'warn' },
    { id: 'split', label: 'Distributor', tone: 'accent' },
    { id: 'terrace', label: 'Valve 1', sub: 'Terrace', tone: 'c2' },
    { id: 'bed', label: 'Valve 2', sub: 'Bed', tone: 'c5' },
    { id: 'hedge', label: 'Valve 3', sub: 'Hedge', tone: 'c3' },
    { id: 'pots', label: 'Planter' }, { id: 'peas', label: 'Peas' }, { id: 'beech', label: 'Beech' },
  ],
  edges: [['mains', 'pump'], ['pump', 'split'], ['split', 'terrace'], ['split', 'bed'], ['split', 'hedge'], ['terrace', 'pots'], ['bed', 'peas'], ['hedge', 'beech']],
  note: 'The distributor feeds all three valves over one hose from the pump.',
};
const pipeline = {
  title: 'Photo workflow', direction: 'down',
  nodes: [
    { id: 'import', label: 'Import originals', detail: 'Copy the full shoot to a dated folder. Keep the card until the backup is complete.' },
    { id: 'backup', label: 'Back up', detail: 'Save a second copy to a separate drive and verify it before clearing the card.' },
    { id: 'select', label: 'Pick the keepers', detail: 'Compare similar frames side by side. Flag the sharpest shot in each group.' },
    { id: 'edit', label: 'Edit', detail: 'Set white balance and exposure on one frame, then sync those settings across the series.' },
    { id: 'proof', label: 'Review', detail: 'Look at the full set together to check that colour and contrast are consistent.' },
    { id: 'export', label: 'Export', tone: 'good', detail: 'Export full-size files for print and smaller copies for the gallery.' },
  ],
  edges: [['import', 'backup'], ['backup', 'select'], ['select', 'edit'], ['edit', 'proof'], ['proof', 'export']],
};
const flow = {
  title: 'Sensor readings', direction: 'right',
  nodes: [{ id: 's', label: 'Sensor', tone: 'c2' }, { id: 'h', label: 'Hub' }, { id: 'db', label: 'Store', tone: 'c5' }, { id: 'ui', label: 'Dashboard', tone: 'accent' }],
  edges: [['s', 'h', 'radio'], ['h', 'db', 'write'], { from: 'db', to: 'ui', label: 'poll', dashed: true }],
  note: 'The dashboard checks for new readings every 30 seconds.',
};
const diamond = {
  title: 'Parallel work', nodes: [{ id: 'a', label: 'Draft', tone: 'accent' }, { id: 'b', label: 'Copy edit' }, { id: 'c', label: 'Fact check' }, { id: 'd', label: 'Publish', tone: 'good' }],
  edges: [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']],
};
const cycle = {
  title: 'Review loop', nodes: [{ id: 'a', label: 'Draft' }, { id: 'b', label: 'Review', tone: 'c3' }, { id: 'c', label: 'Revise' }],
  edges: [['a', 'b'], ['b', 'c'], { from: 'c', to: 'a', label: 'repeat', dashed: true }],
};
const first = { id: 'a', label: 'First' };
const invalid = [{ nodes: [first, first] }, { nodes: [first], edges: [['a', 'b']] },
  { nodes: Array.from({ length: 25 }, (_, i) => ({ id: String(i), label: 'Node' })) },
  { nodes: [{ id: 'a', label: 'x'.repeat(41) }] }];
const cases = [
  ['watering', 'How should I connect the three valves?', 'Use one hose from the pump to the distributor. Give each bed a drip line on its own valve.', [tree]],
  ['pipeline', 'Walk me through a photo shoot after import.', 'Select a step to see what to do.', [pipeline]],
  ['flow', 'How do the readings get to my screen?', 'The hub stores each reading. The dashboard fetches them in batches.', [flow]],
  ['branches', 'How do these two editorial workflows differ?', 'The first splits the work between two editors. The second sends revisions back for another pass.', [diamond, cycle]],
  ['invalid', 'Show me the invalid examples.', 'These four examples stay as code.', invalid],
];
const md = '.pane.focused .md-answer';

// Run in-page. Compare each path with the edges of its actual source and target,
// not just the overall drawing bounds. Sample the interior for box collisions.
function geometry(data) {
  const answer = document.querySelector('.pane.focused .md-answer');
  const prose = answer.querySelector('p').getBoundingClientRect();
  const blocks = [...answer.querySelectorAll('.answer-diagram')];
  return blocks.map((el, i) => {
    const spec = data[i];
    const rect = el.getBoundingClientRect();
    const svg = el.querySelector('.diagram-canvas svg');
    const origin = svg.getBoundingClientRect();
    const nodes = [...el.querySelectorAll('.diagram-node')];
    const boxes = nodes.map(n => n.getBoundingClientRect());
    const box = id => boxes[nodes.findIndex(n => n.firstElementChild.textContent === spec.nodes.find(n => n.id === id).label)];
    const paths = [...svg.querySelectorAll('path')];
    const within = (x, a, b) => x >= a - .5 && x <= b + .5;
    const on = (p, r) => {
      const x = p.x + origin.x, y = p.y + origin.y;
      return within(x, r.left, r.right) && within(y, r.top, r.bottom) &&
        Math.min(...[x - r.left, x - r.right, y - r.top, y - r.bottom].map(Math.abs)) < .5;
    };
    const routed = paths.length === spec.edges.length && paths.every((p, j) => {
      const e = spec.edges[j];
      const length = p.getTotalLength();
      if (!length || !on(p.getPointAtLength(0), box(e.from ?? e[0])) || !on(p.getPointAtLength(length), box(e.to ?? e[1]))) return false;
      for (let k = 1; k < length; k += 3) {
        const pt = p.getPointAtLength(k), x = pt.x + origin.x, y = pt.y + origin.y;
        if (boxes.some(r => x > r.left + .5 && x < r.right - .5 && y > r.top + .5 && y < r.bottom - .5)) return false;
      }
      return p.hasAttribute('stroke-dasharray') === !!e.dashed;
    });
    const labels = [...el.querySelectorAll('.diagram-edge')];
    return {
      aligned: Math.abs(prose.left - rect.left) <= .5 && Math.abs(rect.right - prose.right) <= .5 && !!el.querySelector('.figure-open'),
      neutral: nodes.every(n => {
        const s = getComputedStyle(n);
        return parseFloat(s.borderRadius) <= 6 && [s.backgroundColor, s.borderTopColor].every(c => new Set(c.match(/\d+/g).slice(0, 3)).size === 1);
      }),
      fits: nodes.length === spec.nodes.length && [...nodes, ...labels].every(n => {
        const b = n.getBoundingClientRect();
        return b.width && b.height && within(b.left, rect.left, rect.right) && within(b.right, rect.left, rect.right) &&
          within(b.top, rect.top, rect.bottom) && within(b.bottom, rect.top, rect.bottom) && n.scrollWidth <= n.clientWidth + 1;
      }),
      routed, heads: svg.querySelectorAll('polygon').length, labels: labels.map(l => l.textContent),
      right: boxes[1].left > boxes[0].right, name: el.querySelector('[role="img"], [role="group"]')?.getAttribute('aria-label'),
      targets: [...el.querySelectorAll('button')].every(b => b.getBoundingClientRect().height >= 44),
    };
  });
}

run(async () => {
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Diagram reader');
  const client = await wsClient('Diagrams');
  // The figure code loads with the first figure a device meets. These cases test the diagram's own
  // layout, so one small diagram comes first; a figure shown before its code is figure-frames' case.
  {
    const { result } = await client.rpc('mock_session', { title: 'Warm up', entries: [
      { kind: 'user', text: 'Warm up' }, { kind: 'assistant', text: fence('diagram', { nodes: [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }], edges: [['a', 'b']] }) },
    ] });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', {pane: m.workspace.focused()}))`);
    await p.waitFor(`document.querySelector('${md} .answer-diagram:not([aria-busy])')`, 20000);
  }
  for (const [name, question, intro, data] of cases) {
    const { result } = await client.rpc('mock_session', { title: question, entries: [
      { kind: 'user', text: question }, { kind: 'assistant', text: [intro, ...data.map(d => fence('diagram', d))].join('\n\n') },
    ] });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', {pane: m.workspace.focused()}))`);
    const selector = name === 'invalid' ? '.code-block' : '.diagram-canvas path[d]';
    await p.waitFor(`document.querySelector('${md} p')?.textContent === ${JSON.stringify(intro)} && document.querySelector('${md} ${selector}')`, 20000);
    await p.eval('document.fonts.ready.then(() => true)');
    for (const [size, w, h, touch] of [['desktop', 1440, 900, false], ['phone', 412, 915, true], ['cover', 344, 882, true]]) {
      await p.viewport(w, h, touch);
      for (const theme of ['dark', 'light']) {
        await p.theme(theme);
        await sleep(350);
        const tag = `${name}-${size}-${theme}`;
        check(await p.eval(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('${md}').scrollWidth <= document.querySelector('${md}').clientWidth + 1`), `${tag} page and answer fit`);
        if (name === 'invalid') {
          const codes = await p.eval(`[...document.querySelectorAll('${md} pre code')].map(n => n.textContent.trim())`);
          check(JSON.stringify(codes) === JSON.stringify(invalid.map(d => JSON.stringify(d))), `${tag} all four fences stay literal code`, codes);
        } else {
          const view = await p.eval(`(${geometry})(${JSON.stringify(data)})`);
          check(view.length === data.length && view.every(v => v.fits && v.aligned && v.neutral && (!touch || v.targets)), `${tag} all nodes fit and block shares the text edge`, view);
          check(view.every((v, i) => v.routed && v.heads === (data[i].arrows === false ? 0 : data[i].edges.length) && v.name?.includes(' to ')), `${tag} named connections hit the correct edges without crossing boxes`, view);
          if (name === 'flow') check(view[0].right === !touch && view[0].labels.join() === 'radio,write,poll', `${tag} labelled flow switches direction`, view);
          if (name === 'pipeline') {
            const selected = i => p.eval(`document.querySelector('${md} .diagram-copy').textContent === ${JSON.stringify(pipeline.nodes[i].detail)} && document.querySelector('${md} [aria-pressed=true]').textContent === ${JSON.stringify(pipeline.nodes[i].label)}`);
            if (size === 'desktop' && theme === 'dark') check(await selected(0), 'first step selected on mount');
            await p.click(`${md} .diagram-rank:nth-of-type(3) button`);
            check(await selected(2), `${tag} clicking a step updates its detail`);
            await p.click(`${md} .diagram-next`);
            check(await selected(3), `${tag} Next updates selection and detail`);
            if (size === 'desktop' && theme === 'dark') {
              await p.eval(`document.querySelector('${md} .diagram-prev').focus()`);
              await p.key('Enter', 'Enter', 0, 13);
              check(await selected(2), 'keyboard Previous returns to the prior step');
              await p.eval(`document.querySelector('${md} .diagram-rank:nth-of-type(4) button').focus()`);
              await p.key('Enter', 'Enter', 0, 13);
              check(await selected(3), 'a step can be selected from the keyboard');
              await p.eval('document.activeElement.blur()');
            }
          }
        }
        await p.shot(path.join(SHOTS, tag + '.png'));
      }
    }
  }
  // Three nodes with no edges, then the explanation and a second diagram: nothing below
  // the first one may stay hidden, and neither the prose nor the later figure may move.
  {
    const loose = { title: 'Three stores', nodes: [{ id: 'a', label: 'Corner shop' }, { id: 'b', label: 'Market' }, { id: 'c', label: 'Bakery' }] };
    const after = 'All three are open until eight.';
    const { result } = await client.rpc('mock_session', { title: 'Loose nodes', entries: [
      { kind: 'user', text: 'Which stores are near?' },
      { kind: 'assistant', text: ['These three are within a short walk.', fence('diagram', loose), after, fence('diagram', cycle), 'That is the whole list.'].join('\n\n') },
    ] });
    // The folded phone, as the loop above ends: the probe below measures a slot against this width.
    await p.viewport(344, 882, true);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', {pane: m.workspace.focused()}))`);
    await p.waitFor(`document.querySelectorAll('${md} .answer-diagram').length === 2 && document.querySelector('${md} .diagram-canvas path[d]')`, 20000);
    await sleep(400);
    const seen = await p.eval(`(() => {
      const answer = document.querySelector('${md}');
      const shown = el => !!el && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
      const kids = [...answer.children];
      const foot = answer.closest('.item')?.nextElementSibling;
      return { all: kids.every(shown), count: kids.length, hidden: kids.filter(k => !shown(k)).map(k => k.className || k.tagName),
        nodes: [...answer.querySelectorAll('.answer-diagram')[0].querySelectorAll('.diagram-node')].every(shown),
        foot: !foot?.classList.contains('item-foot') || getComputedStyle(foot).visibility !== 'hidden' };
    })()`);
    check(seen.all && seen.count >= 5 && seen.nodes && seen.foot, 'a diagram without edges and everything after it are shown', seen);
  }
  const probe = await p.eval(`(async () => {
    const { drawDiagram } = await __mod('components/chat/AnswerDiagram.tsx');
    const { reserveShape } = await __mod('components/chat/AnswerVisual.tsx');
    const nodes = [{ id: 'a', label: '<img src=x>' }, { id: 'b', label: 'B' }];
    const bad = [null, {}, { nodes: [] }, { nodes, direction: 'left' }, { nodes, arrows: 1 },
      ...[{ label: '  ' }, { tone: 'c7' }, { id: 'a/b' }, { shape: 'square' }, { sub: false }, { detail: 'x'.repeat(401) }]
        .map(n => ({ nodes: [{ ...nodes[0], ...n }] })),
      ...[['a', 'a'], ['a', 'b', 'a'.repeat(25)], ['a', 'b', null], { from: 'a', to: 'b', dashed: 1 }]
        .map(e => ({ nodes, edges: [e] })), { nodes, edges: Array(41).fill(['a', 'b']) }];
    const slot = document.createElement('div');
    const sentinel = document.createTextNode('untouched');
    slot.append(sentinel);
    const untouched = bad.every(d => !drawDiagram(slot, d) && slot.childNodes.length === 1 && slot.firstChild === sentinel);
    slot.className = 'answer-visual answer-diagram';
    slot.style.width = '300px';
    const wide = Array.from({ length: 22 }, (_, i) => ({ id: 'n' + i, label: 'Long'.repeat(10) }));
    reserveShape(slot, 'diagram', JSON.stringify({ nodes: [...nodes, ...wide], edges: [['a', 'b']], extra: 1 }));
    document.body.append(slot);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const region = slot.querySelector('[role=region]');
    const result = { untouched, moved: slot.querySelector('path')?.getTotalLength() > 0,
      safe: slot.textContent.includes('<img src=x>') && !slot.querySelector('img'),
      wide: region.tabIndex === 0 && region.scrollWidth > 1000 && region.clientWidth === slot.clientWidth - 2 * parseFloat(getComputedStyle(slot).paddingLeft) && slot.offsetWidth === 300 && slot.scrollWidth === slot.clientWidth,
      static: !!slot.querySelector('[role=img]') && !slot.querySelector('.diagram-detail') };
    slot.remove();
    return result;
  })()`);
  check(probe.untouched, 'invalid data never mutates the supplied element');
  check(probe.moved && probe.safe && probe.static, 'detached preview survives the move with literal text and no panel', probe);
  check(probe.wide, 'a 24-node diagram scrolls inside a focusable 300px region', probe);
  check(!p.errors.length, 'no browser errors', p.errors);
  client.close();
  await p.close();
  finish();
});
