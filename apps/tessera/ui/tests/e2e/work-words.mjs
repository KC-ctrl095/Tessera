// The running turn opened by its line reads like a diary (it was a turn
// with a focus box, bare icons with numbers and wide uneven gaps): each note with what was done close
// under it, a row in words for every step, the same space between entries, one left edge, a
// header that says what is really happening, a ring only for the keyboard, and nothing that moves
// while it is read.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const pane = '.pane.focused';
const T = 'mcp__tessera__';
const TURN = [
  { think: 'The order comes from the export.', say: 'I’ll look at how the beds are read and where the order is lost.', calls: [['Bash', { command: 'ls src' }], [`${T}read`, { path: 'src/beds.ts' }], ['Bash', { command: 'git log' }]] },
  { say: 'The order is right in the plan and wrong on paper.', calls: [[`${T}read`, { path: 'src/print/layuot.ts' }, 'No such file']] },
  { say: 'The printer sorts again.', calls: [['Edit', { file_path: 'src/print/layout.ts' }], ['mcp__calendar__list_events', {}]] },
];
const wall = body => mock('/__mock/live-wall', body);

run(async () => {
  for (const [label, w, h, touch] of [['cover', 344, 882, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Work words ${label}`);
    await p.theme('dark');
    const head = `document.querySelector('${pane} .work-head')`;
    /** What the turn's line says: the words, and the clock beside them. */
    const said = () => p.eval(`['.turn-fold-now', '.turn-time'].map(s => document.querySelector('${pane} .work-head ' + s)?.textContent ?? '').join(' | ')`);
    // Every row of the opened turn, thoughts and steps in the words they are told in.
    const rowsOf = `[...document.querySelectorAll('${pane} .work-history')]`;
    const words = `(e => (e.querySelector('.step-words, .thinking-preview, .md-answer').textContent.trim() + (e.querySelector('.step-failed') ? ' · ' + e.querySelector('.step-failed').textContent : '')))`;
    const open = async (id, more) => {
      const f = await wall({ phase: 'seed', id, claude: true, elapsed: 192000, ...more });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${f.id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`!!${head} && !!document.querySelector('${pane} .turn-fold-now')`);
      await sleep(700);
    };
    const hit = async expr => {
      const [x, y] = await p.eval(`(() => { const r = ${expr}.getBoundingClientRect(); return [r.left + 24, r.top + 12]; })()`);
      await (touch ? p.tap(x, y) : p.mouse(x, y));
      await sleep(250);
    };

    // ── the header ──
    await open('ses_words_first', { turn: [], between: true });
    check(/^Working \| (\d+s)?$/.test(await said()), `${label}: before anything came, the agent is working all the same, as every list says (${await said()})`);
    await open('ses_words', { turn: TURN, between: true });
    check(/^Working \| 3m \d+s$/.test(await said()), `${label}: between two steps the agent is working, for as long as the turn (${await said()})`);

    // ── the diary ──
    await hit(head);
    await p.waitFor(`${rowsOf}.length === 10`);
    const page = await p.eval(`(() => {
      const box = e => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, b: r.bottom, h: r.height }; };
      const text = e => { const r = document.createRange(); r.selectNodeContents(e); return box(r); };
      const seen = e => e.getClientRects().length && getComputedStyle(e).opacity !== '0';
      return ${rowsOf}.map(e => {
        const step = e.matches('.work-step'), said = e.querySelector('.step-words, .thinking-preview, .md-answer'), head = e.querySelector('.tool-head, .thinking-head');
        // The words' own line, whatever its letters are: a command is set smaller than a sentence.
        return { step, words: ${words}(e), at: step ? { ...box(said), x: text(said).x } : text(said), hit: head && box(head),
          marks: [...e.querySelectorAll('svg')].filter(seen).map(box) };
      });
    })()`);
    const steps = page.filter(r => r.step), notes = page.filter(r => !r.step);
    check(page.map(r => r.words).join(' | ') === 'The order comes from the export. | I’ll look at how the beds are read and where the order is lost. | ls src | Read beds.ts | git log | The order is right in the plan and wrong on paper. | Couldn’t read layuot.ts | The printer sorts again. | Edited layout.ts | Used calendar, list events',
      `${label}: what was thought, said and done has a row each, in words and in order`, page.map(r => r.words));
    check(steps.every(r => r.marks.length === 1 && r.marks[0].b > r.at.y && r.marks[0].y < r.at.b && r.words.length > 4) && !notes.some(r => r.marks.length), `${label}: one icon beside the words of what was done, no bare icons and no numbers`, steps.map(r => [r.words, r.marks.length]));
    // From a note to the first thing done after it, and from the last thing done to the next note.
    const near = page.flatMap((r, i) => r.step && i && !page[i - 1].step ? [r.at.y - page[i - 1].at.b] : []), apart = page.flatMap((r, i) => !r.step && page[i - 1]?.step ? [r.at.y - page[i - 1].at.b] : []);
    check(near.length === 3 && near.every(g => g >= 0 && g <= 13) && apart.length === 3 && apart.every(g => g >= 14 && g <= 32) && Math.max(...near) < Math.min(...apart), `${label}: what was done sits close to its note, the space is between the entries`, { near, apart });
    check(Math.max(...apart) - Math.min(...apart) <= 1.5 && Math.max(...near) - Math.min(...near) <= 1.5, `${label}: …and it is the same everywhere`, { near, apart });
    check([...notes.map(r => r.at), ...steps.map(r => r.hit)].every(b => Math.abs(b.x - notes[0].at.x) < 1) && steps.every(r => Math.abs(r.at.x - steps[0].at.x) < 1), `${label}: one left edge, and one more for the words beside the icons`, page.map(r => [r.words.slice(0, 12), r.hit?.x, r.at.x]));
    // Side by side the rows share what a finger needs: there is no gap to miss them in.
    if (touch) check(steps.every(r => r.hit.h >= 36) && page.every((r, i) => !r.step || !page[i - 1]?.step || Math.abs(r.hit.y - page[i - 1].hit.b) < .5), `${label}: the rows of steps lie side by side under a finger, 36 px each`, steps.map(r => r.hit));
    await p.shot(`${SHOTS}/work-words-${label}.png`);
    // At no width "…searched the files", and the chevron alone below it.
    const alone = await p.eval(`[...document.querySelectorAll('${pane} .work-step .tool-head')].flatMap(head => {
      const words = head.querySelector('.step-words'), bad = [];
      for (let w = 150; w <= 460; w++) {
        Object.assign(head.style, { flex: 'none', width: w + 'px' });
        const line = words.getBoundingClientRect(), middle = line.top + line.height / 2;
        const parts = [...head.querySelectorAll('.step-icon, .step-failed, .tool-time, .chev')].filter(c => c.getClientRects().length).map(c => c.getBoundingClientRect());
        // One line at any width: the words are cut, never the mark, the time or the chevron.
        if (parts.length < 3 || parts.some(r => r.top > middle || r.bottom < middle || r.right > head.getBoundingClientRect().right + .5) || head.scrollWidth > w || line.width < 24) bad.push(w);
      }
      head.style.flex = head.style.width = '';
      return bad.length ? [words.textContent, bad.length, bad.slice(0, 6)] : [];
    })`);
    check(!alone.length, `${label}: at every width a step stays on one line with its time and its chevron`, alone);

    // ── the ring is for the keyboard ──
    const ring = () => p.eval(`(() => { const a = document.activeElement; const on = e => getComputedStyle(e).outlineStyle !== 'none'; return { on: on(a) || [...a.querySelectorAll('*')].some(on), at: a.className }; })()`);
    // The volume key of a screenshot, the back gesture, a shortcut: any key after the tap.
    for (const [sel, name] of [[head, 'the header'], [`document.querySelector('${pane} .work-step .tool-head')`, 'a step'], [`document.querySelector('${pane} .thinking-head')`, 'a thought']]) {
      await hit(sel);
      await p.key('AudioVolumeDown', 'AudioVolumeDown', 0, 182);
      await p.key('Shift', 'ShiftLeft', 0, 16);
      const after = await ring();
      check(!after.on && /head/.test(after.at), `${label}: a key pressed after a ${touch ? 'tap' : 'click'} on ${name} draws no box around it`, after);
      await hit(sel);
    }
    await p.eval(`document.querySelector('${pane} .composer button').focus()`);
    await p.key('Shift', 'ShiftLeft', 0, 16);
    const elsewhere = await ring();
    check(!elsewhere.on && await p.eval(`document.activeElement.matches('.composer button:focus-visible')`), `${label}: …nor on anything else in the app`, elsewhere);
    await p.eval(`${head}.focus()`);
    await p.key('Tab', 'Tab', 0, 9);
    const keyed = await ring();
    check(keyed.on, `${label}: moving with the keyboard still shows where it is`, keyed);

    // ── nothing jumps ──
    if (await p.eval(`${head}.getAttribute('aria-expanded')`) !== 'true') await hit(head);
    await p.waitFor(`${rowsOf}.length === 10`);
    await p.eval(`(() => {
      const rows = ${rowsOf}, first = rows.map(e => e.getBoundingClientRect().top);
      window.moved = { up: 0, down: 0 }; window.kept = () => rows.every(e => e.isConnected);
      __paints(() => {
        const by = rows.map((e, i) => e.getBoundingClientRect().top - first[i]), low = Math.min(...by), high = Math.max(...by);
        moved.up = Math.max(moved.up, -low); moved.down = Math.max(moved.down, high);
        return window.looked;
      });
    })()`);
    await wall({ phase: 'step' });
    await sleep(400);
    await wall({ phase: 'step' });
    await sleep(400);
    await wall({ phase: 'say', text: 'Now the whole set.' });
    await sleep(400);
    await wall({ phase: 'prepare' });
    await sleep(700);
    const still = await p.eval(`(looked = true, { moved, under: document.querySelector('${pane} .transcript').getBoundingClientRect().bottom - ${rowsOf}.at(-1).getBoundingClientRect().bottom, kept: kept(), open: ${head}.getAttribute('aria-expanded'), cards: document.querySelectorAll('${pane} .work-history :is(.tool.open, .steps, .tool-name)').length, came: ${rowsOf}.slice(10).map(${words}) })`);
    check(still.moved.up <= 1 && still.moved.down <= 1 && still.under >= 0 && still.kept && still.open === 'true', `${label}: new steps and notes move nothing that is being read`, still);
    check(still.cards === 0 && still.came.length >= 4 && still.came.includes('Now the whole set.') && still.came.every(w => w.length > 4), `${label}: …and arrive as rows in words, not as opened steps`, still);

    // Steps in it were opened and closed again on the way. The line that closes it stays in view all the same.
    await wall({ phase: 'step', n: 14 });
    await sleep(600);
    const line = await p.eval(`${head}.getBoundingClientRect().top - document.querySelector('${pane} .transcript').getBoundingClientRect().top`);
    check(line >= 15 && line <= 17, `${label}: however many come, the opened line goes up to the top of the view and no further`, line);

    // ── the way back is for something out of view, never over an empty page ──
    const ways = () => p.eval(`document.querySelectorAll('${pane} .jump-latest').length`);
    await open('ses_words_short', { turn: TURN, between: true });
    await hit(head);
    await sleep(400);
    check(await p.eval(`${head}.getAttribute('aria-expanded')`) === 'true' && await ways() === 0, `${label}: an opened turn that is all in view offers no way to "Latest"`);
    for (let i = 0; i < 9; i++) await wall({ phase: 'say', text: `Bed ${i + 1} prints in its place now. I’ll look at the next one and compare it with the plan before I go on.` });
    await p.waitFor(`document.querySelectorAll('${pane} .jump-latest').length === 1`);
    check(true, `${label}: …and does as soon as a line is out of view below`);
    await hit(`document.querySelector('${pane} .jump-latest')`);
    await sleep(500);
    check(await ways() === 0, `${label}: …until the reader is back at it`);

    // ── the clock of the line at the top is the step's while one runs; its words stay a moment longer, without one; then it is the turn's ──
    await open('ses_words_clock', { turn: [...TURN, { say: 'Now the whole set.', calls: [['Bash', { command: 'npm test' }]] }] });
    const heard = [], after = async ms => { await sleep(ms); heard.push(await said()); };
    await after(1500);
    await wall({ phase: 'call', call: ['Agent', { description: 'Check the export', prompt: 'Check the export', run_in_background: false }] });
    await after(2600);
    await wall({ phase: 'call' });
    await after(900);
    await after(3000);
    check([/^Running the tests \| [1-4]s$/, /^Waiting for Check the export \| [1-4]s$/, /^Waiting for Check the export \| $/, /^Working \| 3m \d+s$/].every((w, i) => w.test(heard[i])), `${label}: a step has its own time beside it while it runs, and what comes after it the turn's`, heard);

    // ── the step that is running now ──
    await open('ses_words_now', { turn: TURN, between: true });
    await wall({ phase: 'say', text: 'Now the whole set, because the export uses the same layout.' });
    await wall({ phase: 'call' });
    await hit(head);
    const last = () => p.eval(`(() => { const all = ${rowsOf}, e = all.at(-1), was = window.lastRow; window.lastRow = e; return { words: ${words}(e), h: e.getBoundingClientRect().height, rows: all.length, same: e === was }; })()`);
    let was = await last();
    // Each has a row of its own: it says what runs, then in the same place that it ran.
    for (const [call, now] of [[['Bash', { command: 'npm test' }], 'Running the tests'], [null, 'Ran the tests'], [['Bash', { command: 'npm test -- --all' }], 'Running the tests'], [null, 'Ran the tests'], [['Bash', { command: 'ls' }], 'ls'], [null, 'ls']]) {
      await wall({ phase: 'call', call });
      await sleep(250);
      const row = await last();
      check(row.words === now && row.same === !call && row.rows === was.rows + (call ? 1 : 0) && Math.abs(row.h - was.h) < .5, `${label}: ${call ? 'a step gets a row that says what runs now' : '…and the same row says that it ran, no taller and no shorter'} (${row.words})`, [was, row]);
      was = row;
    }

    // ── a step opened: what it ran and gave stands close under its row, and the next row close under that ──
    await open('ses_words_rows', { turn: TURN, between: true });
    await hit(head);
    await hit(`document.querySelector('${pane} .work-step .tool-head')`);
    await sleep(500);
    const list = await p.eval(`(() => {
      const row = document.querySelector('${pane} .work-step:has(.tool.open)'), body = row.querySelector('.tool-body').getBoundingClientRect(), box = e => e.getBoundingClientRect();
      return { shown: row.querySelector('.tool-body').innerText.replace(/\\s+/g, ' '), above: body.top - box(row.querySelector('.tool-head')).bottom, below: box(row.nextElementSibling.querySelector('.tool-head')).top - body.bottom,
        edge: body.left - box(row.querySelector('.step-words')).left, wide: body.right - box(row).right };
    })()`);
    check(list.shown.includes('$ ls src') && list.shown.includes('Done') && list.above >= 0 && list.above <= 12 && list.below >= 0 && list.below <= 12 && list.edge < 0 && list.wide < 1, `${label}: an opened step shows its command and output close under its row, and the next row close under them`, list);
    await p.shot(`${SHOTS}/work-words-opened-${label}.png`);

    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
