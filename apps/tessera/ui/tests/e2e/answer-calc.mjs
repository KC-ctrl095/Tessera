import path from 'node:path';
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const fence = obj => '```calc\n' + JSON.stringify(obj) + '\n```';
const trailer = {
  title: 'Trailer load estimate',
  inputs: [
    { type: 'range', id: 'crates', label: 'Crates', min: 1, max: 120, value: 53, unit: 'pc' },
    { type: 'choice', id: 'size', label: 'Crate size', options: [{ label: 'Small', value: 4 }, { label: 'Medium', value: 8 }, { label: 'Large', value: 16 }], value: 4 },
    { type: 'choice', id: 'bed', label: 'Trailer length', options: [16, 24, 32, 80].map(value => ({ label: `${value} ft`, value })), value: 32 },
  ],
  outputs: [
    { label: 'Estimated length', id: 'used', expr: 'crates * size / 8 + 3', unit: 'ft', tone: [['crates*size/8+3 <= bed', 'good'], ['1', 'bad']] },
    { label: 'Left over', expr: 'bed - used', unit: 'ft' },
  ],
  bar: { max: 'bed', unit: 'ft', parts: [{ label: 'Crates', expr: 'used - 3' }, { label: 'Reserved', expr: '3' }] },
  verdict: [{ when: 'used <= bed', tone: 'good', text: 'Fits on the trailer' }, { tone: 'bad', text: 'Exceeds the trailer' }],
  note: 'Includes 3 ft for the straps and the tail lift. The actual length varies with how they are stacked.',
};
const loan = {
  title: 'Fixed-rate mortgage',
  inputs: [
    { type: 'range', id: 'principal', label: 'Loan amount', min: 50000, max: 800000, step: 5000, value: 300000, prefix: '$' },
    { type: 'range', id: 'apr', label: 'Annual interest rate', min: 0, max: 12, step: .05, value: 6, unit: '%' },
    { type: 'choice', id: 'years', label: 'Loan term', options: [15, 20, 30].map(value => ({ label: `${value} years`, value })), value: 30 },
  ],
  outputs: [
    { label: 'Monthly payment', id: 'payment', expr: 'pmt(apr/1200, years*12, principal)', digits: 2, prefix: '$' },
    { label: 'Total interest', expr: 'payment*years*12-principal', digits: 0, prefix: '$' },
  ],
  note: 'Principal and interest only. Taxes and insurance are not included.',
};
const converter = {
  title: 'Distance converter',
  inputs: [
    { type: 'number', id: 'miles', label: 'One-way distance', min: 0, max: 10000, step: .01, value: 12.5, unit: 'mi' },
    { type: 'toggle', id: 'both', label: 'Include the return trip', value: true },
  ],
  outputs: [{ label: 'Total distance', expr: 'miles * (both ? 2 : 1) * 1.609344', unit: 'km' }],
};
const basic = { inputs: [trailer.inputs[0]], outputs: [{ label: 'Result', expr: 'crates' }] };
const invalid = [
  { ...basic, outputs: [{ label: 'Unknown', expr: 'other' }] },
  { ...basic, inputs: [{ ...basic.inputs[0], id: 'constructor' }], outputs: [{ label: 'Name', expr: 'constructor' }] },
  { ...basic, inputs: [...basic.inputs, ...Array.from({ length: 8 }, (_, i) => ({ type: 'toggle', label: 'Toggle', id: 't' + i, value: true }))] },
  { ...basic, inputs: [...basic.inputs, { ...trailer.inputs[1], value: 6 }] },
  { ...basic, inputs: [{ ...basic.inputs[0], value: '53' }] },
];
const examples = [
  ['trailer', 'Trailer load', 'Will 53 crates fit on a 32 ft trailer?', 'With small crates, you have **2.5 ft to spare**. Try a different crate size or trailer below.', trailer],
  ['loan', 'Mortgage payments', 'How much would I pay on a $300,000 loan?', 'Compare shorter terms to see how much interest you could save.', loan],
  ['converter', 'Trip distance', 'How many kilometers is this trip?', 'Enter the distance in miles and choose whether to count the trip home.', converter],
  ['invalid', 'Invalid examples', 'Show the invalid examples.', 'These should stay as code.', null],
];
const md = '.pane.focused .md-answer';

// Run in the page so geometry is sampled synchronously on each input, not after a timeout.
function exercise(root, example) {
  const all = sel => [...root.querySelectorAll(sel)];
  const rect = el => el.getBoundingClientRect();
  const heights = () => all('.calc-row, .calc-range, .answer-stat, .calc-legend, .calc-message, .calc-body').map(el => rect(el).height).join();
  const initial = heights();
  const bounds = rect(root), p = rect(root.parentElement.querySelector('p'));
  const controls = all('input');
  const state = () => ({
    values: all('.answer-value').map(el => el.textContent).join('|'),
    verdict: root.querySelector('.calc-verdict')?.textContent,
    tone: root.querySelector('.answer-stat').className,
    overflow: all('.calc-track.over').some(track => {
      const marker = getComputedStyle(track, '::after');
      const segments = [...track.children].map(s => rect(s).width);
      return parseFloat(marker.width) >= 2 && Math.abs(parseFloat(marker.left) / rect(track).width - 32 / 33) < .01 &&
        segments.every(w => w > 0) && Math.abs(segments.reduce((a, b) => a + b) - rect(track).width) < 1;
    }),
    stable: heights() === initial,
    // The room to press around the enlarge mark goes past the edge, the mark itself stands at it as on a chart.
    cut: [document.documentElement.scrollWidth <= innerWidth ? '' : 'the page', bounds.right - parseFloat(getComputedStyle(root).paddingRight) - rect(root.querySelector('.figure-open svg')).right <= 4 ? '' : 'the enlarge mark stands off the edge',
      ...[root, ...all('div, label, .calc-slider')].filter(el => el.scrollWidth > el.clientWidth + (el.querySelector('.figure-open') ? 11 : 1)).map(el => `${el.className || el.tagName} ${el.scrollWidth} in ${el.clientWidth}`)].filter(Boolean),
  });
  const set = (el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const result = {
    edges: Math.abs(bounds.left - p.left) < 1 && Math.abs(bounds.right - p.right) < 1,
    live: !!root.querySelector('[aria-live="polite"]') && controls.every(el => el.labels.length || el.getAttribute('aria-label')),
    targets: controls.map(el => rect(el.type === 'checkbox' ? el.closest('label') : el).height),
    states: [state()],
  };
  if (example === 'trailer') {
    set(controls[0], 60);
    result.states.push(state());
    all('[role="radiogroup"]')[1].querySelector('input[value="80"]').click();
    result.states.push(state());
    set(controls[0], 53);
    all('[role="radiogroup"]')[1].querySelector('input[value="32"]').click();
  } else if (example === 'loan') {
    set(controls[1], 0);
    result.states.push(state());
    set(controls[1], 6);
  } else {
    set(controls[0], 10);
    result.states.push(state());
    controls[1].click();
    result.states.push(state());
    set(controls[0], '');
    result.states.push(state());
    controls[1].click();
    set(controls[0], 12.5);
  }
  return result;
}

/** A press into the number field is for another number. What isn't allowed says what is, and the result stays the last good one. */
async function fieldChecks(p, root, id, touch) {
  const now = () => p.eval(`(() => { const r = document.querySelector('${root}'), i = r.querySelector('.calc-field input'), a = r.querySelector('.calc-allowed'); return { field: i.value, result: r.querySelector('.answer-value').textContent, says: a?.getClientRects().length ? a.textContent : '' }; })()`);
  const at = await p.eval(`(async () => { const i = document.querySelector('${root} .calc-field input'); i.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 250)); const r = i.getBoundingClientRect(); return { x: r.left + r.width * .8, y: r.top + r.height / 2 }; })()`);
  const before = await now();
  await (touch ? p.tap(at.x, at.y) : p.mouse(at.x, at.y));
  await sleep(150);
  await p.type('6');
  const six = await now();
  check(before.field === '12.5' && six.field === '6' && six.result !== before.result && !six.says, `${id} a press into the number and a 6 make it 6`, { before, six });
  await p.type('000');
  const last = await now();
  await p.type('0');
  const over = await now();
  check(last.field === '6000' && over.field === '60000' && over.says === '0 to 10,000' && over.result === last.result, `${id} too much of it: the row says what is allowed, the result stays the last good one`, { last, over });
  await p.shot(path.join(SHOTS, `${id}-allowed.png`));
  await p.eval(`document.activeElement.select()`);
  await p.key('Backspace', 'Backspace', 0, 8);
  const empty = await now();
  await p.eval(`document.activeElement.blur()`);
  const left = await now();
  check(empty.field === '' && empty.result === last.result && !empty.says && left.field === '6000', `${id} left empty it has its last good number again`, { empty, left });
  await p.eval(`(() => { const i = document.querySelector('${root} .calc-field input'); i.value = '12.5'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}

/** A finger that scrolls past a slider leaves it as it was. One that pulls it sideways, or only presses, sets it, as a mouse does. */
async function fingerChecks(p, c, size) {
  const root = `${md} .answer-calc`, para = 'The barrel stands behind the shed and takes what runs off its roof. ';
  const text = [...Array(8).fill(para.repeat(3)), fence(loan), ...Array(8).fill(para.repeat(3))].join('\n\n');
  const session = await c.rpc('mock_session', { title: 'Past a slider', entries: [{ kind: 'user', text: 'What does it cost?' }, { kind: 'assistant', text }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.result.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${md}')?.textContent.includes('${para.trim()}') && document.querySelector('${root} .calc-slider input')`, 15000);
  await sleep(500);
  const field = `document.querySelector('${root} .calc-slider input')`;
  const now = () => p.eval(`(() => ({ value: ${field}.value, says: document.querySelector('${root} .calc-current').textContent, result: document.querySelector('${root} .answer-value').textContent, top: Math.round(document.querySelector('.pane.focused .transcript').scrollTop) }))()`);
  /** The finger comes down at this share of the slider, goes so far in small steps, and lifts. What was there before, on the way and after. */
  const finger = async (share, dx, dy) => {
    // (A chat that is followed goes back to its end: the wheel comes first.)
    await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 150, y: 400, deltaX: 0, deltaY: -60 });
    await sleep(250);
    const at = await p.eval(`(async () => { ${field}.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 300)); const r = ${field}.getBoundingClientRect(); return { x: r.left + r.width * ${share}, y: r.top + r.height / 2 }; })()`);
    if (!await p.eval(`document.elementFromPoint(${at.x}, ${at.y}) === ${field}`)) throw new Error(`the slider isn't at ${at.x}, ${at.y}`);
    const before = await now(), touch = (type, touchPoints) => p.send('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', [at]);
    await sleep(60);
    const down = await now();
    for (let i = 1; i <= 12 && (dx || dy); i++) { await touch('touchMove', [{ x: at.x + dx * i / 12, y: at.y + dy * i / 12 }]); await sleep(20); }
    await touch('touchEnd', []);
    await sleep(400);
    return { before, down, after: await now() };
  };
  const same = (a, b) => a.value === b.value && a.says === b.says && a.result === b.result;
  for (const [way, dy, share] of [['up', -160, .8], ['down', 160, .3]]) {
    const s = await finger(share, 0, dy);
    check(same(s.down, s.before) && same(s.after, s.before) && Math.abs(s.after.top - s.before.top) > 60, `${size} a finger that comes down on a slider and goes ${way} scrolls the chat, and nothing of the calculation changes`, s);
  }
  const pulled = await finger(.5, 60, 4);
  check(pulled.after.value > 400000 && !same(pulled.after, pulled.before) && Math.abs(pulled.after.top - pulled.before.top) < 2, `${size} pulled sideways it follows the finger`, pulled);
  const pressed = await finger(.2, 0, 0);
  check(pressed.after.value < 250000 && pressed.after.says !== pulled.after.says && pressed.after.result !== pulled.after.result, `${size} a press sets it to that place`, pressed);
}

async function extraChecks(p) {
  const bad = [
    ...invalid, null, [], { ...basic, title: 42 }, { ...basic, inputs: [...basic.inputs, ...basic.inputs] },
    { ...basic, outputs: [{ label: 'Forward', expr: 'next' }, { label: 'Next', id: 'next', expr: '4' }] },
    { ...basic, outputs: [{ label: 'Self', id: 'self', expr: 'self' }] },
    { ...basic, outputs: [{ ...basic.outputs[0], tone: [['future', 'warn']] }] },
    { ...basic, bar: { max: 'unknown', parts: [{ label: 'a', expr: '1' }] } },
    { ...basic, verdict: [{ text: 'Yes' }, { text: 'No', when: '1+' }] },
    { ...basic, outputs: [{ ...basic.outputs[0], digits: 7 }] },
    { ...basic, inputs: [{ ...basic.inputs[0], step: 0 }] },
  ];
  const extras = await p.eval(`(async () => {
    const { drawCalc } = await __mod('components/chat/AnswerCalc.tsx');
    const { reserveShape } = await __mod('components/chat/AnswerVisual.tsx');
    const slot = document.createElement('div'), marker = document.createTextNode('keep');
    slot.append(marker);
    const untouched = ${JSON.stringify(bad)}.every(b => !drawCalc(slot, b) && slot.firstChild === marker && slot.childNodes.length === 1);
    const literal = '<img src=x onerror=alert(1)>';
    const ok = drawCalc(slot, { ...${JSON.stringify(basic)}, title: literal, outputs: [{ label: 'Oops', expr: '1/0', unit: 'km', prefix: '$' }] });
    const safe = ok && !slot.querySelector('img') && slot.querySelector('strong').textContent === literal;
    const dash = slot.querySelector('.answer-value').textContent;
    reserveShape(slot, 'calc', JSON.stringify(${JSON.stringify(trailer)}));
    const moved = document.createElement('div');
    moved.append(...slot.childNodes);
    const field = moved.querySelector('input');
    field.value = '40';
    field.dispatchEvent(new Event('input'));
    const tile = document.createElement('div');
    tile.className = 'md md-answer';
    tile.style.width = '300px';
    const calc = document.createElement('div');
    calc.className = 'answer-visual answer-calc';
    tile.append(calc);
    document.body.append(tile);
    const options = Array.from({ length: 6 }, (_, i) => ({ label: 'Option ' + i, value: i }));
    drawCalc(calc, {
      inputs: [{ type: 'choice', id: 'x', value: 0, label: 'Six options', options }],
      outputs: [{ label: 'Large number', expr: 'x * 200000000', digits: 6, prefix: '$', unit: 'USD' }],
      verdict: [{ when: 'x', tone: 'warn', text: 'A longer message that needs more than one line on a very narrow tile.' }, { text: 'Ready' }],
    });
    const labels = calc.querySelectorAll('label');
    const wrapped = labels[5].offsetTop > labels[0].offsetTop;
    const before = calc.offsetHeight;
    labels[5].click();
    const value = calc.querySelector('.answer-value');
    const stable = before === calc.offsetHeight && value.scrollWidth <= value.clientWidth + 1 && calc.scrollWidth <= 300;
    tile.remove();
    return { untouched, safe, dash, wrapped, stable, moved: moved.querySelector('.answer-value').textContent };
  })()`);
  check(extras.untouched, `${bad.length} invalid structures leave the slot unchanged`, extras);
  check(extras.safe && extras.dash === '–', 'markup is literal and undefined results show only an en dash', extras);
  check(extras.moved === '23 ft', 'moved preview children still respond to input', extras);
  check(extras.wrapped && extras.stable, 'six choices wrap and long amounts and verdicts hold their height at 300px', extras);
}

run(async () => {
  for (const [size, w, h, touch] of [['desktop', 1440, 900, false], ['phone', 412, 915, true], ['cover', 344, 882, true]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, 'Calculator');
    const c = await wsClient('Calculator');
    for (const [example, title, prompt, lead, data] of examples) {
      const text = [lead, ...(data ? [fence(data)] : invalid.map(fence))].join('\n\n');
      const session = await c.rpc('mock_session', { title, entries: [{ kind: 'user', text: prompt }, { kind: 'assistant', text }] });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.result.id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(data ? `document.querySelector('${md} .answer-calc strong')?.textContent === ${JSON.stringify(data.title)}`
        : `document.querySelectorAll('${md} .code-block').length === ${invalid.length}`, 15000);
      await p.eval('document.fonts.ready.then(() => true)');
      await sleep(350);
      for (const theme of ['dark', 'light']) {
        await p.theme(theme);
        await sleep(240);
        const id = `${example}-${size}-${theme}`;
        await p.shot(path.join(SHOTS, `${id}.png`));
        if (!data) {
          const codes = await p.eval(`[...document.querySelectorAll('${md} pre code')].map(el => el.textContent.trim())`);
          check(codes.join('\n') === invalid.map(b => JSON.stringify(b)).join('\n') && !await p.eval(`!!document.querySelector('${md} .answer-calc')`), `${id} all five stay literal code`, codes);
          continue;
        }
        const selector = `${md} .answer-calc`;
        const panel = await p.eval(`(${exercise})(document.querySelector('${selector}'), '${example}')`);
        const { states, live, targets, edges } = panel;
        check(edges && states.every(s => !s.cut.length && s.stable), `${id} paragraph edges, no overflow or row jumps`, panel);
        check(live && (!touch || targets.every(h => h >= 44)), `${id} labelled controls, live results and touch targets`, panel);
        const [a, b, d, e] = states;
        if (example === 'trailer') {
          check(a.values === '29.5 ft|2.5 ft' && a.tone.endsWith('good') && a.verdict === 'Fits on the trailer', `${id} exact initial length`, a);
          check(b.values === '33 ft|-1 ft' && b.overflow && b.tone.endsWith('bad') && b.verdict === 'Exceeds the trailer', `${id} slider flips the verdict and marks 32 of 33 ft without losing a segment`, b);
          check(d.values === '33 ft|47 ft' && !d.overflow && d.verdict === a.verdict, `${id} a longer trailer flips it back`, d);
          await p.eval(`document.querySelector('${selector} input[type=radio]:checked').focus()`);
          await p.key('ArrowRight', 'ArrowRight', 0, 39);
          check(await p.eval(`document.querySelector('${selector} .answer-value').textContent === '56 ft'`), `${id} arrow key selects medium`);
          await p.click(`${selector} .figure-open`);
          const reader = '.inline-full.whole';
          await p.waitFor(`document.querySelector('${reader} .answer-value')?.textContent === '56 ft'`);
          await p.key('Escape', 'Escape', 0, 27);
          check(await p.eval(`!document.querySelector('${reader}') && document.querySelector('${selector} .answer-value').textContent === '56 ft' && document.activeElement === document.querySelector('${selector} .figure-open')`), `${id} the estimate survives enlargement and focus returns to the opener`);
          await p.eval(`document.querySelector('${selector} input[type=radio]:checked').focus()`);
          await p.key('ArrowLeft', 'ArrowLeft', 0, 37);
          await p.eval('document.activeElement.blur()');
        } else if (example === 'loan') {
          check(a.values === '$1,798.65|$347,515' && b.values === '$833.33|$0', `${id} pmt uses full precision and formats dollars`, states);
        } else {
          if (theme === 'dark') await fieldChecks(p, selector, id, touch);
          check(a.values === '40.23 km' && b.values === '32.19 km' && d.values === '16.09 km' && e.values === d.values, `${id} number, switch, and an emptied field keeps the last result`, states);
        }
      }
    }
    if (!touch) await extraChecks(p);
    else await fingerChecks(p, c, size);
    check(!p.errors.length, `${size} no browser errors`, p.errors);
    c.close();
    await p.close();
  }
  finish();
});
