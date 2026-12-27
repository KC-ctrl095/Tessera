// A phone opening the first native drawing in a fresh app. Hold the part
// until the reader has moved to a paragraph below both reservations.
import { check, device, finish, mock, readEarlier, run, signIn, sleep } from './cdp.mjs';
import { fence } from '../../dev/answer-fixture.mjs';

const answer = [
  fence('card', [{ title: 'Sum', value: '$6,000' }, { title: 'Taxes', value: '$1,620' }, { title: 'Income in half a month', value: '$2,190' }]),
  'Here is the monthly budget.',
  fence('chart', {type: 'donut', unit: '$', labels: ['Hall', 'Savings', 'Food', 'Transport', 'Utilities', 'Other'], series: [{data: [2500, 1720, 800, 500, 280, 200]}]}),
  'Your total is $6,000.',
  ...Array.from({length: 30}, (_, i) => `Line ${i} of the budget. Each number is a monthly amount.`),
].join('\n\n');

async function cold(w, h) {
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(w, h, true, 2.625);
  await signIn(p, `Cold ${w}`);
  await p.send('Fetch.enable', { patterns: [{ urlPattern: '*AnswerVisual.tsx*' }] });
  const { session } = await mock('/__mock/visual-chat', { count: 0, more: [['How much can we spend?', answer]] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelectorAll('.md-answer > .answer-visual.waiting').length === 2`);
  await readEarlier(p);
  await p.eval(`(() => {
    const t = document.querySelector('.pane.focused .transcript');
    const line = [...t.querySelectorAll('.md-answer p')].find(p => p.textContent.startsWith('Line 2 '));
    t.dispatchEvent(new WheelEvent('wheel', { deltaY: 650, bubbles: true }));
    t.scrollTop += line.getBoundingClientRect().top - t.getBoundingClientRect().top - 3;
    window.topLine = () => line.getBoundingClientRect().top - t.getBoundingClientRect().top;
  })()`);
  await sleep(350);
  const before = await p.eval('topLine()');
  await p.send('Fetch.disable');
  await p.waitFor(`document.querySelector('.answer-parts') && document.querySelector('.answer-grid')`);
  await sleep(250);
  const after = await p.eval('topLine()');
  check(Math.abs(before - 3) <= 1 && Math.abs(after - before) <= 1, `${w} keeps the reader's top paragraph within a pixel`, {before, after});
  const sizes = await p.eval(`[...document.querySelectorAll('.md-answer > .answer-visual')].map(slot => {
    const box = slot.getBoundingClientRect();
    const rows = [...slot.querySelectorAll('.answer-stat, .answer-parts > div')];
    const cut = rows.filter(row => {
      const r = row.getBoundingClientRect();
      return !r.height || r.top < box.top - 1 || r.bottom > box.bottom + 1 || r.left < box.left - 1 || r.right > box.right + 1;
    }).map(row => row.innerText);
    return { count: rows.length, last: rows.at(-1)?.innerText, cut, extra: slot.scrollHeight - slot.clientHeight };
  })`);
  for (const [i, count, label, value] of [[0, 3, 'cards', '$2,190'], [1, 6, 'ring labels', '$200']]) {
    const r = sizes[i];
    check(r?.count === count && r.last.includes(value) && !r.cut.length && r.extra <= 1,
      `${w} shows all ${count} ${label} and values without an inner scroll`, r);
  }
  check(!p.errors.length, `${w} no page errors`, p.errors);
  await p.close();
}

/** On a slow line the parts come after the words were shown instead: the drawings still take their place. */
async function late(w, h) {
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(w, h, true, 2.625);
  await signIn(p, `Late ${w}`);
  await p.send('Fetch.enable', { patterns: [{ urlPattern: '*AnswerVisual.tsx*' }, { urlPattern: '*InlineVisual.tsx*' }] });
  const { session } = await mock('/__mock/draw-chat', { title: 'Garden shed', turns: [{
    q: 'What does the shed cost?', steps: [{ show: 'shed', title: 'The shed', html: '<p style="height:120px;margin:0">Four walls and a roof.</p>' }],
    answer: `${fence('card', [{ title: 'Wood', value: '$310' }, { title: 'Glass', value: '$85' }])}\n\nThis is how it stands.\n\n${fence('visual', '{shed}')}\n\nThe door goes on last.`,
  }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${session.id}', { pane: m.workspace.focused() }) })`);
  const chat = `document.querySelector('.pane.focused .transcript')`;
  await p.waitFor(`${chat}?.textContent.includes('The door goes on last.') && ${chat}.querySelector('.md-answer .code-block')`, 15000);
  await sleep(600);
  check(!await p.eval(`/wb_[a-z0-9]{6}/.test(${chat}.textContent)`), `${w} late: the name of a drawing is never shown instead of it`, await p.eval(`${chat}.innerText.slice(0, 400)`));
  await p.send('Fetch.disable');
  await p.waitFor(`${chat}.querySelectorAll('.answer-stat').length === 2 && ${chat}.querySelector('.answer-placed iframe')`, 12000).catch(() => {});
  await sleep(600);
  const now = await p.eval(`({ cards: ${chat}.querySelectorAll('.answer-stat').length, frame: ${chat}.querySelector('.answer-placed iframe')?.getBoundingClientRect().height ?? 0, code: ${chat}.querySelectorAll('.md-answer .code-block').length, order: [...${chat}.querySelectorAll('.md-answer > *')].map(e => e.className.split(' ')[0] || e.tagName) })`);
  check(now.cards === 2 && now.frame > 60 && !now.code, `${w} late: both drawings stand where they belong, and no code is left`, now);
  check(!p.errors.length, `${w} late: no page errors`, p.errors);
  await p.close();
}

run(async () => {
  await cold(412, 915);
  await cold(344, 882);
  await late(412, 915);
  finish();
});
