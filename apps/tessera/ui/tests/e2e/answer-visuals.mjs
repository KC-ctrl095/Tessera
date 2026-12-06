// Native blocks are part of assistant prose, not attachments or another tile.
import { check, device, finish, mock, run, signIn, unfold, wsClient } from './cdp.mjs';
import { answer, card, chart, fence } from '../../dev/answer-fixture.mjs';

const md = '.pane.focused .md-answer';
run(async () => {
  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await mock('/__mock/claude-code?state=ready', {});
  const { session } = await mock('/__mock/visual-chat', { study: true, claude: true });
  await signIn(p, 'Study phone');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${md} .answer-graph') && document.querySelector('.pane.focused .ivis-frame')`, 20000);
  const probe = await wsClient('Study reader');
  const entries = (await probe.rpc('get_session', { session_id: session.id })).result;
  const call = entries?.entries?.flatMap(e => e.content ?? []).find(c => c.id === 'call_study');
  const result = entries?.entries?.find(e => e.call_id === 'call_study');
  check(entries?.info?.model?.provider === 'claude-code' && call?.name === 'whiteboard' && result?.details?.board?.inline === true, 'Claude Code history stores the normal board name and inline marker');
  const view = await p.eval(`(() => {
    const a = document.querySelector('${md}');
    const t = a.querySelector('table');
    const f = document.querySelector('.pane.focused .ivis');
    const r = a.getBoundingClientRect();
    return { order: [...a.children].map(n => n.tagName === 'DIV' ? n.className : n.tagName),
      head: getComputedStyle(t.rows[0].cells[1]).textAlign, value: getComputedStyle(t.rows[1].cells[1]).textAlign,
      bodyFace: getComputedStyle(t.rows[0].cells[0]).fontFamily === getComputedStyle(t.rows[1].cells[0]).fontFamily,
      weight: getComputedStyle(t.rows[0].cells[0]).fontWeight,
      summary: a.querySelector('svg[role="img"]').getAttribute('aria-label'),
      fits: document.documentElement.scrollWidth <= innerWidth && t.getBoundingClientRect().right <= r.right + 1,
      board: f.getAttribute('data-board'), panels: document.querySelectorAll('.ivis-tools button').length,
      frame: f.querySelector('iframe').getAttribute('sandbox'), tile: !!document.querySelector('.pane .board-pane') };
  })()`);
  check(view.order.join('|') === 'P|P|table-wrap|answer-visual answer-cards|P|P|answer-visual answer-chart', 'the card, table and chart stay between the same paragraphs', view.order);
  check(view.head === 'right' && view.value === 'right' && view.fits, 'numeric header and values align on the cover without widening the page', view);
  check(view.bodyFace && Number(view.weight) >= 600, 'table headers use the same face as the cells, in semibold', view);
  check(view.summary.includes('Sat 120') && view.summary.includes('(min)'), 'the chart has a text summary', view.summary);
  check(view.board === result?.details?.board?.id && view.panels === 1 && view.frame === 'allow-scripts' && !view.tile, 'Claude Code draws a sandboxed visual with one control and no tile', view);
  // Check the exact text passed to the clipboard, independent of browser focus.
  await p.eval(`navigator.clipboard.writeText = async (text) => { window.copiedAnswer = text; };
    document.querySelector('.pane.focused [aria-label="Copy response"]').click()`);
  await p.waitFor(`typeof window.copiedAnswer === 'string'`);
  const copied = await p.eval('window.copiedAnswer');
  check(copied === answer, 'copy response keeps the original Markdown and JSON fences');
  const texts = [
    fence('card', Array.from({length: 5}, () => ({value: 7}))),
    fence('card', '{"value":NaN}'),
    fence('card', '{"value":1e400}'),
    fence('card', {value: 'x'.repeat(41)}),
    fence('card', {value: 7, extra: Array.from({length: 8}).reduce(o => [o], 0)}),
    fence('chart', {type: 'bar', labels: Array(25).fill('Day'), series: [{ data: Array(25).fill(1) }]}),
  ];
  // Stay inside the 40-character value limit so this exercises the native path.
  const literal = '<img src="/example"><b>Study</b>';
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
    const note = { title: 'Next session', value: '30', unit: 'min', note: 'Leave enough time to read the last chapter and go over the questions.' };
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
      Math.abs(el.getBoundingClientRect().height - el.firstElementChild.getBoundingClientRect().height) <= 2);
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
    const second = JSON.stringify({value: 4, right: 'There is time to go back and revise two more pages.'});
    const firstPart = fence('card') + '\\n[' + first + ', ';
    grid.update(firstPart, false);
    const one = grid.root.clientHeight;
    grid.update(firstPart + '{', false);
    const two = grid.root.clientHeight;
    const gridBody = firstPart + second + ']\\n';
    grid.update(gridBody, false);
    const before = marker.getBoundingClientRect().top;
    grid.update(gridBody + fence(''), true);
    const jump = Math.abs(marker.getBoundingClientRect().top - before);
    const numCards = grid.root.querySelectorAll('.answer-stat').length;
    marker.remove();
    const graph = add();
    graph.update(${JSON.stringify(chart)}, true);
    const bounds = () => {
      const plot = graph.root.querySelector('.answer-plot').getBoundingClientRect();
      const bar = graph.root.querySelector('.answer-plot rect:last-child').getBoundingClientRect();
      const labels = [...graph.root.querySelectorAll('.answer-plot text')].map(n => n.getBoundingClientRect());
      return { rightGap: plot.right - bar.right, barWidth: bar.width, height: plot.height, labelsFit: labels.every(r => r.left >= plot.left && r.right <= plot.right) };
    };
    const narrow = bounds();
    graph.root.style.width = '660px';
    const broad = bounds();
    const tr = table.root.querySelector('.table-wrap');
    const found = { userCode: !!user.root.querySelector('.code-block') && !user.root.querySelector('.answer-visual'), badCodes: bad.root.querySelectorAll('.code-block').length,
      big: bad.root.querySelector('.code-block:last-child pre').textContent.length,
      literal: lit.root.textContent, resources: lit.root.querySelectorAll('img, a, script, iframe').length,
      hold: hidden, ready: !!stream.root.querySelector('.answer-stat'), height, finalHeight: stream.root.querySelector('.answer-visual').clientHeight,
      grid: { one, two, jump, numCards }, cards: { heights, shellsFit, columns, rough, held, resolved, singleJump }, narrow, broad,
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
  check(heights.length === 5 && columns === 3 && shellsFit && heights.every(({ height, natural }) => Math.abs(height - natural) <= 2), 'value-only, progress and three-column grid cards fit their content and padding', DOM.cards);
  check(Math.abs(rough - resolved) <= 2 && Math.abs(cardHold - resolved) <= 2 && singleJump <= 2, 'the streaming value-only card holds one card of space and moves the paragraph below by at most 2px on close', DOM.cards);
  check(DOM.grid.two >= DOM.grid.one + rough && DOM.grid.numCards === 2 && DOM.grid.jump <= 1, 'the grid reserves each row as it arrives and moving from placeholder to cards shifts following content at most 1px', DOM.grid);
  check(DOM.narrow.rightGap < 18 && DOM.broad.rightGap < 24 && DOM.broad.barWidth > DOM.narrow.barWidth * 2 && DOM.narrow.labelsFit && DOM.broad.labelsFit, 'the chart spans the answer column at both widths without clipping labels', { narrow: DOM.narrow, broad: DOM.broad });
  check(DOM.narrow.height === 218 && DOM.broad.height === 218, 'the bar chart keeps its 218px plot at both widths', { narrow: DOM.narrow.height, broad: DOM.broad.height });
  check(DOM.wide && DOM.align.join() === 'left,right,right,left,left', 'a wide table scrolls by itself; money and percentages align while mixed columns do not', DOM);
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  const dial = await mock('/__mock/visual-chat', { altitude: true });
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
      controls: f.querySelectorAll('button[aria-label="Visual options"]').length,
      sandbox: f.querySelector('iframe')?.getAttribute('sandbox') };
  })()`);
  const folded = await layout();
  console.log('Trail high point card height (CSS px):', await p.eval(`document.querySelector('${md} .answer-stat').getBoundingClientRect().height`));
  check(folded.prev?.startsWith('Drag the slider') && folded.next?.startsWith('The sample starts'), 'the custom visual sits between its two paragraphs', folded);
  check(folded.count === 1 && !folded.moved && !folded.toolSpot && folded.controls === 1 && folded.sandbox === 'allow-scripts', 'the folded turn draws only the placed visual with its usual frame and options', folded);
  check(await unfold(p) === 1 && (await layout()).count === 1 && !(await layout()).toolSpot, 'opening the finished turn does not restore its tool visual');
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
      const box = v?.querySelector('.ivis-frame-box');
      const caption = v?.querySelector('figcaption');
      if (!box || !caption || document.fonts.status !== 'loaded') return null;
      const body = box.getBoundingClientRect().height;
      // A size message makes the frame ready before the height transition ends.
      if (Math.abs(body - parseFloat(box.style.height)) > 0.01) return null;
      return { body, total: v.getBoundingClientRect().height, caption: caption.textContent,
        captionHeight: caption.getBoundingClientRect().height + parseFloat(getComputedStyle(caption).marginTop),
        frame: !!box.querySelector('iframe'), ready: box.classList.contains('ready') };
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
  await p.waitFor(`(() => {
    const g = window.visualGeometry(document.querySelector('${original}'));
    return g?.frame && g.ready && g.body !== 280;
  })()`, 20000);
  const start = await p.eval(`window.visualGeometry(document.querySelector('${original}'))`);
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
  check(!held.frame && held.atTool && held.caption === start.caption && Math.abs(held.body - start.body) <= 1 &&
    Math.abs(held.total - held.body - held.captionHeight) <= 1,
  'the open fence holds the remembered frame plus its caption without making a second frame', { held, start });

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
  check(close.frame && !close.atTool && close.frames === 1 && close.maxFrames === 1,
    'only one frame for this board is mounted throughout the streaming handoff', close);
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
  check(cases.count === 1 && cases.pointers.length === 1 && cases.pointers[0].includes('appears earlier'), 'the first of two fences draws it and the second is a quiet pointer', cases);
  check(JSON.stringify(cases.text) === JSON.stringify(notFound), 'unknown and foreign board ids, markup and malformed JSON remain ordinary code', cases.text);
  await probe.rpc('delete_board', { id: own });
  await p.waitFor(`[...document.querySelectorAll('${md} pre code')].some(n => n.textContent.trim() === '${own}')`);
  check(!await p.eval(`!!document.querySelector('${md} [data-board="${own}"]')`), 'deleting the board removes its frame and leaves the fence as code');

  check(!p.errors.length, 'no browser errors', p.errors);
  probe.close();
  await p.close();
  finish();
});
