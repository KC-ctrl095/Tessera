// Native blocks are part of assistant prose, not attachments or another tile.
import { check, device, finish, mock, run, signIn, sleep, unfold, wsClient } from './cdp.mjs';
import { answer, card, chart, fence } from '../../dev/answer-fixture.mjs';

const md = '.pane.focused .md-answer';
run(async () => {
  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await mock('/__mock/claude-code?state=ready', {});
  const { session } = await mock('/__mock/visual-chat', { study: true, claude: true });
  await signIn(p, 'Choir phone');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${md} .answer-graph') && document.querySelector('.pane.focused .ivis-frame')`, 20000);
  const probe = await wsClient('Choir reader');
  const entries = (await probe.rpc('get_session', { session_id: session.id })).result;
  const call = entries?.entries?.flatMap(e => e.content ?? []).find(c => c.id === 'call_study');
  const result = entries?.entries?.find(e => e.call_id === 'call_study');
  check(entries?.info?.model?.provider === 'claude-code' && call?.name === 'whiteboard' && result?.details?.board?.inline === true, 'Claude Code history stores the normal board name and inline marker');
  const view = await p.eval(`(() => {
    const a = document.querySelector('${md}');
    const t = a.querySelector('table');
    const f = document.querySelector('.pane.focused .ivis');
    const r = a.getBoundingClientRect();
    // "waiting": a figure shown before its part loaded keeps its frame; the order is what counts here.
    return { order: [...a.children].map(n => n.tagName === 'DIV' ? n.className.replace(' waiting', '') : n.tagName),
      head: getComputedStyle(t.rows[0].cells[1]).textAlign, value: getComputedStyle(t.rows[1].cells[1]).textAlign,
      bodyFace: getComputedStyle(t.rows[0].cells[0]).fontFamily === getComputedStyle(t.rows[1].cells[0]).fontFamily,
      weight: getComputedStyle(t.rows[0].cells[0]).fontWeight,
      summary: a.querySelector('svg[role="img"]').getAttribute('aria-label'),
      fits: document.documentElement.scrollWidth <= innerWidth && t.getBoundingClientRect().right <= r.right + 1,
      board: f.getAttribute('data-board'), panels: f.querySelectorAll('.figure-open').length,
      frame: f.querySelector('iframe').getAttribute('sandbox'), tile: !!document.querySelector('.pane .board-pane') };
  })()`);
  check(view.order.join('|') === 'P|P|table-wrap|answer-visual answer-cards|P|P|answer-visual answer-chart', 'the card, table and chart stay between the same paragraphs', view.order);
  check(view.head === 'right' && view.value === 'right' && view.fits, 'numeric header and values align on the cover without widening the page', view);
  check(view.bodyFace && Number(view.weight) >= 600, 'table headers use the same face as the cells, in semibold', view);
  check(view.summary.includes('Sat 120') && view.summary.includes('(min)'), 'the chart has a text summary', view.summary);
  check(view.board === result?.details?.board?.id && view.panels === 1 && view.frame === 'allow-scripts' && !view.tile, 'Claude Code draws a sandboxed visual with one control and no tile', view);
  const shot = async name => {
    if (!process.env.SHOT_DIR) return;
    await p.eval('document.fonts.ready.then(() => new Promise(r => setTimeout(r, 350)))');
    await p.shot(`${process.env.SHOT_DIR}/${name}.png`);
  };
  const disclosure = `${md} .answer-data`;
  await shot('cover');
  // The board row above the answer is measured first; the answer under it shows when it is (nothing moves).
  await p.waitFor(`document.querySelector('${disclosure} summary')?.checkVisibility({ visibilityProperty: true })`);
  // A drawing's slot takes its own height once when its code has loaded: measure after that.
  await p.waitFor(`!document.querySelector('${md} .answer-visual.waiting')`);
  await sleep(120);
  const toggle = await p.box(`${disclosure} summary`);
  check(toggle.h >= 44 && !await p.eval(`document.querySelector('${disclosure}').open`), 'chart data starts closed with a finger-sized target', toggle);
  const chartBox = await p.eval(`(() => {
    const slot = document.querySelector('${md} .answer-chart');
    const title = slot.querySelector('.answer-chart-title strong');
    const unit = title?.querySelector('span');
    return { extra: slot.clientHeight - 2 * parseFloat(getComputedStyle(slot).paddingTop) - slot.querySelector('.answer-graph').offsetHeight,
      title: title?.textContent, muted: !!unit && getComputedStyle(unit).color !== getComputedStyle(title).color };
  })()`);
  check(Math.abs(chartBox.extra) <= 1, 'the first chart fits its drawing and padding without a spare strip under the legend', chartBox);
  check(chartBox.title === 'Choir time by session (min)' && chartBox.muted, 'the unit follows the chart title in quiet ink', chartBox);
  const at = await p.box(`${disclosure} summary`);
  await p.tap(at.cx, at.cy);
  await p.waitFor(`document.querySelector('${disclosure}[open] table')`);
  await sleep(300);
  // At the end of the chat, too: what was pressed stays under the finger, and the numbers are seen without looking for them.
  const table = await p.eval(`(() => { const box = e => e.getBoundingClientRect(), t = document.querySelector('${disclosure} table'), view = box(t.closest('.transcript'));
    return { pressed: Math.round(box(document.querySelector('${disclosure} summary')).top), under: box(t).top >= box(document.querySelector('${disclosure} summary')).bottom - 1, first: box(t.rows[1]).bottom <= Math.min(view.bottom, innerHeight), heads: [...t.tHead.rows[0].cells].map(c => c.textContent) }; })()`);
  check(Math.abs(table.pressed - at.y) <= 2 && table.under && table.first, 'the numbers open below the finger, which finds its button where it was', { ...table, was: at.y });
  check(/^Day\|.*\bmin\b/.test(table.heads.join('|')), 'the table says what its columns are: the day, and the unit', table.heads);
  const data = await p.eval(`(() => {
    const t = document.querySelector('${disclosure} table');
    const r = t.getBoundingClientRect();
    return { name: t.getAttribute('aria-label'), headers: t.querySelectorAll('[scope=col]').length,
      rows: t.querySelectorAll('[scope=row]').length, value: t.rows[4].cells[1].textContent,
      right: getComputedStyle(t.rows[1].cells[1]).textAlign, fits: r.width > 0 && r.left >= 0 && r.right <= innerWidth };
  })()`);
  check(data.name.includes('(min)') && data.headers === 2 && data.rows === 4 && data.value === '120' && data.right === 'right' && data.fits,
    'one tap reveals a named table with aligned values and associated headers on the cover', data);
  await shot('cover-table');
  // Rows in the DOM can still be hidden behind a fixed-height chart. Check both clipping edges.
  const tableRows = (at = disclosure) => p.eval(`(() => {
    const t = document.querySelector('${at}[open] table');
    if (!t) return [];
    const frame = t.closest('.answer-chart').getBoundingClientRect(), wrap = t.parentElement.getBoundingClientRect();
    return [...t.tBodies[0].rows].map(row => {
      const r = row.getBoundingClientRect();
      return r.height > 0 && r.top >= Math.max(frame.top, wrap.top) - 1 && r.bottom <= Math.min(frame.bottom, wrap.bottom) + 1 &&
        row.checkVisibility({ visibilityProperty: true }) ? row.cells[0].textContent : 'cut';
    });
  })()`);
  const rows = await tableRows();
  check(rows.join() === 'Mon,Tue,Thu,Sat', 'the opened data table shows every row in the answer', rows);
  await p.eval(`document.querySelector('${md} .answer-chart .figure-open').click()`);
  await p.waitFor(`document.querySelector('.inline-full .answer-data[open] table')`);
  const fullRows = await tableRows('.inline-full .answer-data');
  check(fullRows.join() === 'Mon,Tue,Thu,Sat', 'the opened data table shows every row in full view', fullRows);
  check(await p.eval(`document.querySelector('.inline-full .figure-bar .figure-source')?.textContent.includes('Choir time by session')`),
    'the full view names the chart next to Back to chat');
  await p.eval(`document.querySelector('.inline-full .reader-back').click()`);
  // Check the exact text passed to the clipboard, independent of browser focus.
  await p.eval(`navigator.clipboard.writeText = async (text) => { window.copiedAnswer = text; };
    navigator.clipboard.write = async ([item]) => {
      const read = async type => (await item.getType(type)).text();
      window.copiedAs = { types: item.types.join(), text: await read('text/plain'), html: await read('text/html') };
    };
    document.querySelector('.pane.focused [aria-label="Copy response"]').click()`);
  await p.waitFor(`window.copiedAs`);
  const as = await p.eval('window.copiedAs');
  check(!/[*`]|\{"|^#|\|/m.test(as.text) && as.text.includes('Choir time by session') && /^Sat\t/m.test(as.text), 'copy gives the answer as it is read: no marks, a chart as its title and values', as.text);
  check(as.html.split('<table').length - 1 === 2 && !/ class=|<svg|<button/.test(as.html), '…and the same as a document, with its tables', as.html);
  await p.eval(`document.querySelector('.pane.focused .turn-foot .msg-more').click()`);
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
  await sleep(250); // it opens
  await p.clickText('.menu-pop .menu-item', 'Copy as Markdown');
  await p.waitFor(`typeof window.copiedAnswer === 'string'`);
  const copied = await p.eval('window.copiedAnswer');
  check(copied === answer, 'Copy as Markdown keeps the original Markdown and JSON fences');
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  const plan = await mock('/__mock/visual-chat', { study: true, answer: [
    '**Yes.** You’ll reach six hours during Saturday’s session.',
    fence('card', [{ title: 'Goal', value: 6, unit: 'h' }, { title: 'Planned', value: '6 h 15 min' }, { title: 'To spare', value: 15, unit: 'min', tone: 'good' }]),
    fence('chart', {type: 'bar', stacked: true, title: 'Choir time by session', unit: 'min', labels: ['Monday', 'Tuesday', 'Thursday', 'Saturday'],
      series: [{name: 'Warm-up', data: [45, 35, 30, 45]}, {name: 'Practice', data: [30, 40, 30, 45]}, {name: 'Review', data: [15, 15, 15, 30]}]}),
  ].join('\n\n') });
  await p.viewport(1440, 900);
  await p.theme('light');
  await open(plan.session.id);
  await p.waitFor(`document.querySelector('${disclosure} th:nth-child(4)')`);
  await shot('desktop-cards');
  // As above: the answer shows once the board row above it is measured.
  await p.waitFor(`document.querySelector('${disclosure} summary')?.checkVisibility({ visibilityProperty: true })`);
  await p.eval(`document.querySelector('${disclosure} summary').focus()`);
  await p.key('Enter', 'Enter', 0, 13);
  check(await p.eval(`document.querySelector('${disclosure}[open] table')?.rows[4].cells[3].textContent === '30'`),
    'keyboard users can inspect a stacked segment instead of its cumulative height on desktop');
  await shot('desktop-table');
  // Clear of the message box floating over the chat's foot (the board above has its default frame now).
  await p.eval(`document.querySelector('${disclosure} summary').scrollIntoView({ block: 'center' })`);
  await sleep(150);
  await p.click(`${disclosure} summary`);
  check(!await p.eval(`document.querySelector('${disclosure}').open`), 'clicking the same disclosure hides the values again');
  await shot('desktop');
  // One reading edge: prose, key figures, the chart, your own message and the composer line up.
  const edges = () => p.eval(`(() => {
    const pane = document.querySelector('.pane.focused'), answer = [...pane.querySelectorAll('.md-answer')].at(-1);
    const box = e => { const r = e.getBoundingClientRect(); return { l: Math.round(r.left * 2) / 2, r: Math.round(r.right * 2) / 2 }; };
    const ink = e => { const g = document.createRange(); g.selectNodeContents(e); return box(g); };
    const parts = { prose: box(answer.querySelector('p')), words: ink(answer.querySelector('p')), cards: box(answer.querySelector('.answer-cards')), action: box(answer.querySelector('.answer-cards .figure-open')), frame: box(answer.querySelector('.answer-chart')), figures: box(answer.querySelector('.answer-grid')),
      label: ink(answer.querySelector('.answer-stat .answer-label')), chart: box(answer.querySelector('.answer-graph')), heading: ink(answer.querySelector('.answer-chart-title strong')),
      composer: box(pane.querySelector('.composer')), yours: box(pane.querySelector('.msg-user .bubble')) };
    const lefts = ['prose', 'words', 'cards', 'frame'].map(k => parts[k].l), rights = ['prose', 'cards', 'frame', 'yours'].map(k => parts[k].r);
    const insets = [parts.figures.l, parts.label.l, parts.chart.l, parts.heading.l].map(x => x - parts.prose.l)
      .concat(parts.prose.r - parts.chart.r);
    return { parts, aligned: parts.action.r <= parts.cards.r && parts.action.l >= parts.figures.r && parts.action.l - parts.figures.r <= 12 && Math.max(...insets) - Math.min(...insets) <= .5 && insets.every(x => x >= 12 && x <= 20), left: Math.max(...lefts) - Math.min(...lefts), right: Math.max(...rights) - Math.min(...rights),
      composer: [lefts[0] - parts.composer.l, parts.composer.r - rights[0]] };
  })()`);
  const wide = await edges();
  check(wide.aligned && wide.left <= .5 && wide.right <= .5 && wide.composer.every(d => Math.abs(d) <= .5), 'on a desktop the text, frames and composer line up and the figures and titles share their inset', wide);
  await p.viewport(344, 882, true, 2.625);
  await p.theme('dark');
  await sleep(300);
  const narrow = await edges();
  check(narrow.aligned && narrow.left <= .5 && narrow.right <= .5 && narrow.composer.every(d => Math.abs(d) <= .5), 'on a cover screen the answer, its frames and the composer share one left and one right edge', narrow);
  await p.viewport(412, 915, true, 2.625);
  await sleep(300);
  const phone = await edges();
  check(phone.aligned && phone.left <= .5 && phone.right <= .5 && phone.composer.every(d => Math.abs(d) <= .5), 'on a phone the composer keeps to the answer\'s two edges', phone);
  await p.viewport(344, 882, true, 2.625);
  await sleep(200);
  const texts = [
    fence('card', Array.from({length: 5}, () => ({value: 7}))),
    fence('card', '{"value":NaN}'),
    fence('card', '{"value":1e400}'),
    fence('card', {value: 'x'.repeat(41)}),
    fence('card', {value: 7, extra: Array.from({length: 8}).reduce(o => [o], 0)}),
    fence('chart', {type: 'bar', labels: Array(25).fill('Day'), series: [{ data: Array(25).fill(1) }]}),
  ];
  // Stay inside the 40-character value limit so this exercises the native path.
  const literal = '<img src="/example"><b>Choir</b>';
  const DOM = await p.eval(`(async () => {
    const { StreamRenderer } = await __mod('lib/mdstream.ts');
    const add = (answer = true) => {
      const root = document.createElement('div');
      root.className = 'md md-answer';
      root.style.width = '300px';
      document.body.append(root);
      return new StreamRenderer(root, answer);
    };
    const visual = ${JSON.stringify(card)};
    const user = add(false);
    user.update(visual, true);
    const bad = add();
    const fence = kind => '\\x60\\x60\\x60' + kind;
    const big = fence('card') + '\\n{"value":"' + 'a'.repeat(2_000_000) + '"}\\n' + fence('');
    bad.update([...${JSON.stringify(texts)}, big].join('\\n\\n'), true);
    const lit = add();
    lit.update(${JSON.stringify(fence('card', {value: literal}))}, true);
    const stream = add();
    stream.update('Before\\n\\n' + visual.slice(0, -3), false);
    const lead = stream.root.querySelector('p');
    const hold = stream.root.querySelector('.answer-visual');
    const height = hold.clientHeight;
    const hidden = hold.matches('[aria-busy="true"]') && getComputedStyle(hold.firstElementChild).visibility === 'hidden';
    stream.update('Before\\n\\n' + visual + '\\n\\nAfter', false);
    stream.update('Before\\n\\n' + visual + '\\n\\nAfter', true);
    const table = add();
    table.update('| Words | Cash | Share | A very long column | Another long column |\\n|---|---|---|---|---|\\n| 2 | **+$3,000.50** | −5% | Enough | Only here |\\n| Mixed | (€2.30) | +.8% | Next | Keep |', true);
    await new Promise(requestAnimationFrame);
    // The element after the live markdown stands in for content below the answer.
    const stats = add();
    stats.root.style.width = '760px';
    const single = { value: 12 };
    const progress = { title: 'Halfway', value: 15, progress: { value: 15, max: 30 } };
    const note = { title: 'Next session', value: '30', unit: 'min', note: 'Leave enough time to sing the last chorale and go over the entrances.' };
    const statHeights = (root) => [...root.querySelectorAll('.answer-stat')].map(el => {
      const s = getComputedStyle(el);
      const n = (v) => parseFloat(v) || 0;
      const chrome = n(s.paddingTop) + n(s.paddingBottom) + n(s.borderTopWidth) + n(s.borderBottomWidth);
      const content = [...el.children].reduce((h, child) => {
        const cs = getComputedStyle(child);
        return h + child.getBoundingClientRect().height + n(cs.marginTop) + n(cs.marginBottom);
      }, 0);
      return { height: el.getBoundingClientRect().height, natural: content + chrome };
    });
    stats.update([fence('card') + '\\n' + JSON.stringify(single) + '\\n' + fence(''),
      fence('card') + '\\n' + JSON.stringify(progress) + '\\n' + fence(''),
      fence('card') + '\\n' + JSON.stringify([single, progress, note]) + '\\n' + fence('')].join('\\n\\n'), true);
    const heights = statHeights(stats.root);
    const shellsFit = [...stats.root.querySelectorAll('.answer-visual')].every(el =>
      Math.abs(el.clientHeight - 2 * parseFloat(getComputedStyle(el).paddingTop) - el.querySelector('.answer-grid').getBoundingClientRect().height) <= 2);
    const columns = new Set([...stats.root.lastElementChild.querySelectorAll('.answer-stat')].map(el => el.getBoundingClientRect().left)).size;
    const draft = add();
    const below = document.createElement('p');
    below.textContent = 'This paragraph is below the card.';
    draft.root.after(below);
    const singleBody = fence('card') + '\\n' + JSON.stringify(single) + '\\n';
    draft.update(fence('card') + '\\n{', false);
    const rough = draft.root.querySelector('.answer-visual').getBoundingClientRect().height;
    draft.update(singleBody, false);
    const held = draft.root.querySelector('.answer-visual').getBoundingClientRect().height;
    const belowBefore = below.getBoundingClientRect().top;
    draft.update(singleBody + fence(''), true);
    const singleJump = Math.abs(below.getBoundingClientRect().top - belowBefore);
    const resolved = draft.root.querySelector('.answer-visual').getBoundingClientRect().height;
    below.remove();
    const grid = add();
    const marker = document.createElement('span');
    grid.root.after(marker);
    const title = 'Reading \\" { examples }';
    const first = JSON.stringify({value: 2, title, progress: {value: 2}, note: 'Check the final page for the longer explanation. '.repeat(3)});
    const second = JSON.stringify({value: 4, right: 'There is time to go back and repeat two more songs.'});
    const firstPart = fence('card') + '\\n[' + first + ', ';
    grid.update(firstPart, false);
    const one = grid.root.getBoundingClientRect().height;
    const rowGap = parseFloat(getComputedStyle(grid.root.querySelector('.answer-grid')).rowGap);
    const panel = getComputedStyle(grid.root.querySelector('.answer-cards'));
    const chrome = 2 * (parseFloat(panel.paddingTop) + parseFloat(panel.borderTopWidth));
    grid.update(firstPart + '{', false);
    const two = grid.root.getBoundingClientRect().height;
    const gridBody = firstPart + second + ']\\n';
    grid.update(gridBody, false);
    const before = marker.getBoundingClientRect().top;
    grid.update(gridBody + fence(''), true);
    const jump = Math.abs(marker.getBoundingClientRect().top - before);
    const numCards = grid.root.querySelectorAll('.answer-stat').length;
    marker.remove();
    const graph = add();
    const source = ${JSON.stringify(chart)};
    graph.update(source.slice(0, -3), false);
    const chartHold = graph.root.querySelector('.answer-chart').clientHeight;
    graph.update(source + '\\n\\nMore', false);
    const settled = graph.root.querySelector('.answer-data');
    const chartJump = Math.abs(graph.root.querySelector('.answer-chart').clientHeight - chartHold);
    settled.open = true;
    graph.update(source + '\\n\\nMore text', true);
    const kept = settled.open && graph.root.contains(settled);
    settled.open = false;
    const bounds = () => {
      const plot = graph.root.querySelector('.answer-plot').getBoundingClientRect();
      const bar = graph.root.querySelector('.answer-plot rect:last-child').getBoundingClientRect();
      const labels = [...graph.root.querySelectorAll('.answer-plot text, .answer-categories span')].map(n => n.getBoundingClientRect());
      const first = graph.root.querySelector('.answer-plot rect:first-of-type').getBoundingClientRect();
      const step = (bar.left - first.left) / 3;
      const gap = plot.right - bar.right;
      return { rightGap: gap, spans: gap > 0 && gap < step / 2 && bar.width >= step * .55, barWidth: bar.width, height: plot.height, labelsFit: labels.every(r => r.left >= plot.left && r.right <= plot.right) };
    };
    const narrow = bounds();
    graph.root.style.width = '660px';
    const broad = bounds();
    const samples = add();
    samples.root.style.width = '260px';
    const labels = [${JSON.stringify(literal)}, ...Array.from({length: 23}, (_, i) => 'Week ' + (i + 2))];
    const series = Array.from({length: 6}, (_, i) => ({ name: i ? 'Team ' + i : undefined,
      data: [-1.23456789, 0, 1e-9, 1e12, ...Array.from({length: 20}, (_, j) => i - j)] }));
    const charts = ['hbar', 'line', 'area'].map(type => ({ type, stacked: true, labels, series }));
    charts.push({type: 'donut', labels: ['First', 'Last'], series: [{data:[0, 123456.789]}]});
    samples.update(charts.map(c => fence('chart') + '\\n' + JSON.stringify(c) + '\\n' + fence('')).join('\\n\\n'), true);
    const chartsFit = [...samples.root.querySelectorAll('details')].map((d, k) => {
      d.open = true;
      const t = d.querySelector('table');
      const wrap = t.parentElement;
      const c = charts[k];
      const exact = t.rows.length === c.labels.length + 1 && c.labels.every((label, i) =>
        t.rows[i+1].cells[0].textContent === label && c.series.every((s, j) => t.rows[i+1].cells[j+1].textContent === String(s.data[i])));
      return { exact, first: t.rows[0].cells[1].textContent, scrolls: wrap.scrollWidth > wrap.clientWidth && wrap.scrollHeight > wrap.clientHeight };
    });
    const sample = { chartsFit, width: samples.root.scrollWidth, resources: samples.root.querySelectorAll('img, a, script, iframe').length,
      donut: samples.root.querySelector('.answer-parts > div:last-child .answer-part-value').textContent,
      shares: [...samples.root.querySelectorAll('.answer-share')].map(e => e.textContent).join(),
      ringExtras: samples.root.querySelectorAll('.answer-donut text, .answer-graph:has(.answer-donut) details').length };
    samples.root.remove();
    // A ring of whole dollars, a budget in thousands with a total row, and euros whose comma may be a decimal.
    const money = add();
    money.root.style.width = '660px';
    money.update([fence('chart') + '\\n' + JSON.stringify({type: 'donut', unit: '$', labels: ['Hall', 'Food', 'Fun'], series: [{data: [1500, 495, 5]}]}) + '\\n' + fence(''),
      '| Item | Monthly |\\n|---|---|\\n| Hall | $1,500 |\\n| Food | $495 |\\n| **Total** | **$2,000** |',
      '| Item | Cost |\\n|---|---|\\n| Desk | €1,500 |\\n| Chair | €2,000 |\\n| Lamp | €900 |'].join('\\n\\n'), true);
    const words = sel => [...money.root.querySelectorAll(sel)].map(e => e.textContent);
    const ring = money.root.querySelector('.answer-donut svg').getBoundingClientRect(), legend = money.root.querySelector('.answer-parts').getBoundingClientRect();
    const edge = money.root.querySelector('.answer-donut').getBoundingClientRect(), share = money.root.querySelector('.answer-share').getBoundingClientRect();
    const beside = legend.left >= ring.right && Math.abs(share.right - edge.right) < 1 && Math.abs(ring.left - edge.left) < 1;
    money.root.style.width = '300px';
    const ringNarrow = money.root.querySelector('.answer-donut svg').getBoundingClientRect(), legendNarrow = money.root.querySelector('.answer-parts').getBoundingClientRect();
    const tables = [...money.root.querySelectorAll('table')];
    const budget = { whole: words(".answer-donut text"), values: words(".answer-part-value"), shares: words(".answer-share"), table: !!money.root.querySelector('details'),
      beside, stacked: legendNarrow.top >= ringNarrow.bottom && Math.abs(ringNarrow.left + ringNarrow.width / 2 - legendNarrow.left - legendNarrow.width / 2) <= 1 && money.root.scrollWidth <= 300,
      totals: [...tables[0].tBodies[0].rows].map(r => r.matches('.total')), rule: getComputedStyle(tables[0].rows[2].cells[0]).borderBottomColor !== getComputedStyle(tables[0].rows[1].cells[0]).borderBottomColor,
      drawn: tables.flatMap(t => [...t.querySelectorAll('td:last-child')]).filter(c => getComputedStyle(c, '::after').content !== 'none').length, right: [...tables[0].querySelectorAll('td:last-child')].every(c => getComputedStyle(c).textAlign === 'right') };
    money.root.remove();
    const tr = table.root.querySelector('.table-wrap');
    const found = { userCode: !!user.root.querySelector('.code-block') && !user.root.querySelector('.answer-visual'), badCodes: bad.root.querySelectorAll('.code-block').length,
      chartJump, kept, sample, bars: [...graph.root.querySelectorAll('.answer-bar-value')].map(e => e.textContent),
      big: bad.root.querySelector('.code-block:last-child pre').textContent.length,
      literal: lit.root.textContent, resources: lit.root.querySelectorAll('img, a, script, iframe').length,
      hold: hidden, ready: !!stream.root.querySelector('.answer-stat'), height, finalHeight: stream.root.querySelector('.answer-visual').clientHeight,
      budget, grid: { one, two, rowGap, chrome, jump, numCards }, cards: { heights, shellsFit, columns, rough, held, resolved, singleJump }, narrow, broad,
      same: lead === stream.root.querySelector('p'), final: stream.root.lastElementChild.textContent, wide: tr.scrollWidth > tr.clientWidth,
      align: [...tr.querySelectorAll('th')].map(c => getComputedStyle(c).textAlign) };
    for (const r of [user, bad, lit, stream, table, stats, draft, grid, graph]) r.root.remove();
    return found;
  })()`);
  check(DOM.userCode, 'non-answer Markdown keeps its ordinary code block');
  check(DOM.badCodes === 7 && DOM.big > 2_000_000, 'large counts, invalid or nonfinite numbers, long strings, deep nesting and megabytes fall back to code', DOM);
  check(DOM.literal === literal && DOM.resources === 0, 'markup inside valid strings stays text and creates no resources', DOM);
  check(DOM.hold && DOM.ready && DOM.same && DOM.final === 'After' && DOM.height === DOM.finalHeight, 'the streaming placeholder keeps its height and leaves the earlier paragraph in place', DOM);
  const { heights, shellsFit, columns, rough, held: cardHold, resolved, singleJump } = DOM.cards;
  console.log('Card geometry (CSS px):', JSON.stringify(DOM.cards));
  console.log('Chart plot height (CSS px):', DOM.narrow.height, DOM.broad.height);
  const row = heights.slice(2), tallest = Math.max(...row.map(c => c.natural));
  check(heights.length === 5 && columns === 3 && shellsFit && heights.slice(0, 2).every(({ height, natural }) => Math.abs(height - natural) <= 2) && row.every(c => Math.abs(c.height - tallest) <= 2),
    'value-only and progress cards fit their content and padding, and three figures in one panel share the tallest one\'s height', DOM.cards);
  check(Math.abs(rough - resolved) <= 2 && Math.abs(cardHold - resolved) <= 2 && singleJump <= 2, 'the streaming value-only card holds one card of space and moves the paragraph below by at most 2px on close', DOM.cards);
  check(DOM.grid.two >= DOM.grid.one + rough - DOM.grid.chrome + DOM.grid.rowGap - .01 && DOM.grid.numCards === 2 && DOM.grid.jump <= 1, 'the grid reserves each row as it arrives and moving from placeholder to cards shifts following content at most 1px', { ...DOM.grid, rough });
  check(DOM.narrow.spans && DOM.broad.spans && DOM.broad.barWidth > DOM.narrow.barWidth * 2 && DOM.narrow.labelsFit && DOM.broad.labelsFit, 'the chart spans the answer column at both widths without clipping labels', { narrow: DOM.narrow, broad: DOM.broad });
  // (183 px and room for the letters, 2.7 times their 13 px: src/components/chat/AnswerVisual.tsx.)
  check(DOM.narrow.height === DOM.broad.height && Math.abs(DOM.narrow.height - 218.1) < .05, 'the bar chart keeps its 218px plot at both widths', { narrow: DOM.narrow.height, broad: DOM.broad.height });
  check(DOM.chartJump <= 1 && DOM.kept && DOM.bars.join() === '90,90,75,120', 'chart closure keeps its height, exact bar labels and an opened table as more prose arrives', DOM.chartJump);
  const { chartsFit, width, resources, donut, shares, ringExtras } = DOM.sample;
  check(chartsFit.length === 3 && chartsFit.every(c => c.exact) && chartsFit[0].first === 'Series 1' && !resources && donut === '123456.789',
    'all chart types retain full literal labels and exact signed, zero, fractional and large values, not stack totals', DOM.sample);
  check(shares === '0%,100%' && ringExtras === 0, 'a ring lists each exact value with its share once, without a second table or a rounded fractional total', DOM.sample);
  const b = DOM.budget;
  check(b.whole.join() === 'Total,$2,000' && b.values.join() === '$1,500,$495,$5' && b.shares.join() === '75%,25%,<1%' && !b.table, 'a ring of whole dollars names its exact total and never rounds a sliver to 0%', b);
  check(b.beside && b.stacked, 'the ring starts on the figure\'s inner left edge and its legend ends on the right one, and in a 300px tile the legend sits under a centred ring without widening it', b);
  check(b.totals.join() === 'false,false,true' && b.rule && b.right && b.drawn === 0, 'a wholly bold row is ruled off as the total, amounts sit right aligned and nothing is drawn under them', b);
  check(width <= 260 && chartsFit.slice(0, 3).every(c => c.scrolls), '24 by 6 tables scroll within a narrow tile instead of widening it', DOM.sample);
  check(DOM.wide && DOM.align.join() === 'left,right,right,left,left', 'a wide table scrolls by itself; money and percentages align while mixed columns do not', DOM);
  // (It looked something up first: a turn that only drew has nothing to open.)
  const dial = await mock('/__mock/visual-chat', { altitude: true, step: true });
  const id = dial.boards[0];
  await open(dial.session.id);
  const placed = `${md} [data-board="${id}"]`;
  const ready = `document.querySelector('${placed} .ivis-frame-box.ready iframe')`;
  await p.waitFor(ready, 20000);
  const layout = () => p.eval(`(() => {
    const f = document.querySelector('${placed}');
    const slot = f.parentElement;
    return { prev: slot.previousElementSibling?.textContent, next: slot.nextElementSibling?.textContent,
      count: document.querySelectorAll('.pane.focused .ivis').length,
      moved: document.querySelectorAll('.pane.focused .ivis-moved').length,
      toolSpot: !!document.querySelector('.pane.focused [data-visual-call="call_study"]'),
      controls: f.querySelectorAll('button[aria-label="Enlarge visual"]').length,
      sandbox: f.querySelector('iframe')?.getAttribute('sandbox') };
  })()`);
  const folded = await layout();
  console.log('Trail high point card height (CSS px):', await p.eval(`document.querySelector('${md} .answer-stat').getBoundingClientRect().height`));
  check(folded.prev?.startsWith('Drag the slider') && folded.next?.startsWith('The sample starts'), 'the custom visual sits between its two paragraphs', folded);
  check(folded.count === 1 && !folded.moved && !folded.toolSpot && folded.controls === 1 && folded.sandbox === 'allow-scripts', 'the folded turn draws only the placed visual with its sandbox and one enlargement action', folded);
  const heads = await p.eval(`[...document.querySelectorAll('.pane.focused .turn-fold-head')].map(h => [h.ariaExpanded, h.hidden, h.innerText])`);
  const lines = await unfold(p), opened = await layout();
  check(lines === 1 && opened.count === 1 && !opened.toolSpot, 'opening the finished turn does not restore its tool visual', { heads, lines, ...opened });
  await p.reload(1500);
  await p.waitFor(`document.querySelector('.workspace')`);
  await open(dial.session.id);
  await p.waitFor(ready, 20000);
  check(JSON.stringify(await layout()) === JSON.stringify(folded), 'reload places the same visual in the folded answer from history');

  const streamChat = await mock('/__mock/visual-chat', { study: true });
  const sid = streamChat.session.id;
  const own = streamChat.boards[0];
  await open(sid);
  const original = `.pane.focused [data-visual-call="call_study"]`;
  const board = `figure.ivis[data-board="${own}"]`;
  const reply = `${md}.streaming`;
  const slot = `${reply} [aria-busy="true"] > ${board}`;
  const placedLive = `${reply} ${board}`;
  await p.eval(`(() => {
    window.visualGeometry = (v) => {
      const box = v?.querySelector('.ivis-body');
      const caption = v?.querySelector('figcaption');
      if (!box || !caption || document.fonts.status !== 'loaded') return null;
      const body = box.getBoundingClientRect().height;
      // A size message makes the frame ready before the height transition ends.
      if (Math.abs(body - parseFloat(box.style.height)) > 0.01) return null;
      return { body, total: v.getBoundingClientRect().height, caption: caption.querySelector('span').textContent,
        captionHeight: caption.getBoundingClientRect().height + parseFloat(getComputedStyle(caption).marginBottom),
        chrome: 2 * (parseFloat(getComputedStyle(v).paddingTop) + parseFloat(getComputedStyle(v).borderTopWidth)),
        frame: !!box.querySelector('iframe'), ready: !!box.querySelector('.ivis-frame-box.ready') };
    };
    const sample = () => {
      window.maxBoardFrames = Math.max(window.maxBoardFrames, document.querySelectorAll('${board} iframe').length);
    };
    window.maxBoardFrames = 0;
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, subtree: true });
    window.stopFrameCount = () => observer.disconnect();
    sample();
  })()`);
  // The tool row's first showing has the default frame; drawing it remembers the board's height,
  // and every later frame of this board at about this width starts at that height.
  await p.waitFor(`(() => {
    const g = window.visualGeometry(document.querySelector('${original}'));
    return g?.frame && g.ready;
  })()`, 20000);
  const start = await p.eval(`window.visualGeometry(document.querySelector('${original}'))`);
  const knownFrame = `__mod('lib/frameMemory.ts').then(m => {
    const v = document.querySelector('${original}'), w = v?.querySelector('.ivis-body')?.clientWidth ?? 0;
    const h = m.knownHeight(${JSON.stringify(own)}, w);
    return h ? Math.min(h, m.capFor(v.closest('.transcript').clientHeight)) : null;
  })`;
  await p.waitFor(knownFrame, 10000);
  const remembered = await p.eval(knownFrame);
  check(!await p.eval(`!!document.querySelector('${md} ${board}')`), 'an unplaced visual still appears at the tool call', start);
  const notFound = ['wb_samplemissing', id, '<b>not an id</b>', '{"id":"' + own + '","extra":true}'];
  const delta = async (text, finish = false) => {
    const ack = await probe.rpc('mock_stream_delta', { session_id: sid, text, finish, prompt: 'Put the diagram in your answer.' });
    if (!ack.result?.ok) throw new Error(`Could not advance the mock reply: ${JSON.stringify(ack.error)}`);
  };
  // Hold at a split closing line. No closing token or second fence can arrive until we send it.
  await delta('Use the diagram:\n\n' + fence('visual', own).slice(0, -1));
  await p.waitFor(`window.visualGeometry(document.querySelector('${slot}'))`, 15000);
  const held = await p.eval(`({ ...window.visualGeometry(document.querySelector('${slot}')), atTool: !!document.querySelector('${original} iframe') })`);
  check(!held.frame && held.atTool && held.chrome >= 24 && held.chrome <= 40 && held.caption === start.caption && Math.abs(held.body - remembered) <= 1 &&
    remembered !== 280 && Math.abs(held.total - held.body - held.captionHeight - held.chrome) <= 1,
  'the open fence holds the remembered frame plus its caption without making a second frame', { held, start, remembered });

  await delta('`\n\nThat is the whole plan.');
  await p.waitFor(`(() => {
    const v = document.querySelector('${placedLive}');
    return window.visualGeometry(v)?.ready && v.parentElement.nextElementSibling?.textContent.includes('whole plan');
  })()`, 15000);
  const close = await p.eval(`(() => {
    const v = document.querySelector('${placedLive}');
    return { ...window.visualGeometry(v), atTool: !!document.querySelector('${original}'),
      frames: document.querySelectorAll('${board} iframe').length, maxFrames: window.maxBoardFrames };
  })()`);
  // The answer belongs to a new question: the place in the turn before keeps its drawing.
  check(close.frame && close.atTool && close.frames === 2 && close.maxFrames === 2,
    'each turn draws the board once, one frame each, throughout the streaming handoff', close);
  check(Math.abs(held.total - close.total) <= 1, 'closing the fence changes the full visual height by at most 1 CSS px', { held, close });
  console.log('Placed visual geometry (CSS px)', { held: held.total, closed: close.total, body: close.body, caption: close.captionHeight, maxFrames: close.maxFrames });
  await delta('\n\n' + [fence('visual', { id: own }), ...notFound.map(s => fence('visual', s)), 'That is all.'].join('\n\n'), true);
  await p.waitFor(`document.querySelector('${md}:not(.streaming) ${board}') && document.querySelector('.pane.focused .turn-foot:last-of-type') && !document.querySelector('${reply}')`, 20000);
  await p.eval('window.stopFrameCount()');
  const cases = await p.eval(`(() => {
    const answer = document.querySelector('${md} [data-board="${own}"]').closest('.md-answer');
    return { text: [...answer.querySelectorAll('pre code')].map(c => c.textContent.trim()),
      pointers: [...answer.querySelectorAll('.ivis-moved')].map(n => n.textContent), count: answer.querySelectorAll('.ivis').length };
  })()`);
  check(cases.count === 1 && !cases.pointers.length, 'the first of two fences draws it and the second draws nothing', cases);
  check(cases.text.join() === '<b>not an id</b>', 'an unknown or foreign board id leaves nothing behind; what is no id stays what the agent wrote', cases.text);
  await probe.rpc('delete_board', { id: own });
  await p.waitFor(`!document.querySelector('${md} [data-board="${own}"]')`);
  check(!(await p.eval(`document.querySelector('.pane.focused .transcript').innerText`)).includes(own), 'deleting the board removes its frame and leaves no raw id');

  check(!p.errors.length, 'no browser errors', p.errors);
  probe.close();
  await p.close();
  await focusPaths();
  finish();
});

// ── the keyboard around an enlarged figure ──────────────────────────────────────
// One way back for focus: to the figure's opener, only while the enlarged view
// still has it. Where `inert` is missing (an older engine), Tab still never
// reaches the covered chat or its composer.
async function focusPaths() {
  const p = await device();
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete HTMLElement.prototype.inert;' });
  await p.viewport(1440, 900);
  await signIn(p, 'Keyboard reader');
  const probe = await wsClient('Keyboard');
  const open = async (title) => {
    const { result } = await probe.rpc('mock_session', { title, entries: [{ kind: 'user', text: 'How much did I sing?' }, { kind: 'assistant', text: ['Here is the week.', chart, 'That is above your goal.'].join('\n\n') }] });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('${md} .answer-chart .figure-open')`, 20000);
    await p.eval(`document.querySelector('${md} .answer-chart .figure-open').click()`);
    await p.waitFor(`document.querySelector('.inline-full .reader-back')`);
  };
  await open('Keyboard one');
  check(await p.eval(`!('inert' in HTMLElement.prototype)`), 'this browser has no inert');
  const escaped = [];
  for (let i = 0; i < 14; i++) {
    await p.key('Tab', 'Tab', 0, 9);
    const where = await p.eval(`(() => { const a = document.activeElement; return a && a !== document.body && !a.closest('.inline-full') ? (a.className || a.tagName) : null; })()`);
    if (where) escaped.push(where);
  }
  check(!escaped.length, 'without inert, Tab stays inside the enlarged figure', escaped);
  await p.eval(`document.querySelector('.inline-full .reader-back').click()`);
  await sleep(200);
  check(await p.eval(`!document.querySelector('.inline-full') && document.activeElement?.matches('${md} .answer-chart .figure-open')`), 'Back returns focus to the figure\'s own Enlarge');
  await open('Keyboard two');
  await p.eval(`(() => { const i = document.createElement('input'); i.id = 'elsewhere'; i.setAttribute('aria-label', 'Elsewhere'); document.body.append(i); i.focus(); return true; })()`);
  await p.eval(`document.querySelector('${md} .answer-chart').remove()`);
  await sleep(300);
  check(await p.eval(`!document.querySelector('.inline-full') && document.activeElement?.id === 'elsewhere'`), 'a figure replaced while focus is elsewhere closes its view and leaves focus where it is');
  check(!p.errors.length, 'no browser errors (keyboard)', p.errors);
  probe.close();
  await p.close();
  await shortTouch();
}

// A phone in split screen (or a tile of an unfolded one) is a short, narrow touch screen:
// the calculator tightens, but what a finger presses keeps 44 px.
async function shortTouch() {
  const p = await device();
  await p.viewport(412, 700, true, 2.625);
  await signIn(p, 'Phone in split screen');
  const probe = await wsClient('Short touch');
  const loan = { title: 'Fixed-rate mortgage', inputs: [
    { type: 'range', id: 'principal', label: 'Loan amount', min: 50000, max: 800000, step: 5000, value: 300000, prefix: '$' },
    { type: 'choice', id: 'years', label: 'Loan term', options: [15, 20, 30].map(value => ({ label: `${value} years`, value })), value: 30 },
  ], outputs: [{ label: 'Monthly payment', expr: 'pmt(0.005, years*12, principal)', digits: 2, prefix: '$' }] };
  const { result } = await probe.rpc('mock_session', { title: 'Loan', entries: [{ kind: 'user', text: 'What would I pay a month?' }, { kind: 'assistant', text: ['About this much:', fence('calc', loan)].join('\n\n') }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${md} .answer-calc .calc-slider input')`, 20000);
  await sleep(300);
  const sizes = await p.eval(`(() => {
    const root = document.querySelector('${md} .answer-calc');
    return { narrow: root.getBoundingClientRect().width < 490, slider: root.querySelector('.calc-slider input').getBoundingClientRect().height,
      segments: [...root.querySelectorAll('.calc-segments span')].map(s => s.getBoundingClientRect().height) };
  })()`);
  check(sizes.narrow && sizes.slider >= 44 && sizes.segments.length === 3 && sizes.segments.every(h => h >= 44), 'a short touch screen keeps the calculator\'s controls at 44 px', sizes);
  check(!p.errors.length, 'no browser errors (short touch)', p.errors);
  probe.close();
  await p.close();
}
