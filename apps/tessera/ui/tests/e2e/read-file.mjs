// A file the agent read, opened in its step: the lines beside their numbers and in colour as a diff has them, never
// broken in the middle; what is copied is the file's own text; its name opens it in a tile, a right click copies where
// it is. A part of a file keeps its numbers, and says which lines it has. Claude Code's reads look the same.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const pane = '.pane.focused';
const FILE = [
  '/** When a bed is watered next. */',
  'const DAYS = { herbs: 1, tomatoes: 2, cactus: 14 };',
  '',
  'export function nextWatering(bed, today = new Date()) {',
  '  const last = new Date(bed.lastWatered); // the day it was watered last, in the time zone of the garden, as the sheet has it',
  '  const days = DAYS[bed.kind] ?? 3;',
  '  if (bed.outside && bed.rained) return addDays(today, days);',
  '  return addDays(last, days);',
  '}',
];
const numbered = (lines, first = 1) => lines.map((l, i) => `${first + i}:${l}\n`).join('');
const rule = (n) => `  "bed ${n}": 2,`;
const RULES = `DAYS = {\n${Array.from({ length: 240 }, (_, i) => rule(i + 2)).join('\n')}\n}\n`;
const turn = [
  { say: 'I’ll look at how the days are counted.', calls: [
    ['read', { path: 'src/schedule.js' }, undefined, undefined, `[src/schedule.js#7352] 9 lines\n${numbered(FILE)}`],
    ['read', { path: 'src/schedule.js', offset: 4, limit: 3 }, undefined, undefined, `[src/schedule.js#7352] lines 4-6 of 9\n${numbered(FILE.slice(3, 6), 4)}[… 3 more lines. Continue with offset=7]`],
    ['Read', { file_path: 'HOME/src/deep/down/in/the/garden/watering_rules_for_the_summer.py' }, undefined, undefined, '     1\timport datetime\n     2\t\n     3\tDAYS = 3\n\n<system-reminder>\nOnly for the model.\n</system-reminder>'],
    ['read', { paths: ['README.md', 'gone.md'] }, undefined, undefined, `[README.md#11aa] 2 lines\n${numbered(['# Garden', 'Every bed has its own days, and a bed that got rain since it was watered last waits for as many days again before it is its turn.'])}\n\nNo such file: gone.md`],
    ['edit', { path: 'src/schedule.js' }, undefined, { diff: '--- a/src/schedule.js\n+++ b/src/schedule.js\n@@ -6,2 +6,2 @@\n-  const days = DAYS[bed.kind] ?? 3;\n+  const days = DAYS[bed.kind] ?? 2;\n   if (bed.outside && bed.rained) return addDays(today, days);\n', added: 1, removed: 1 }, 'Edited src/schedule.js'],
    // Two more changes: a file far down in the chat's folder that was written anew, and one that was not made.
    ['Write', { file_path: 'HOME/src/deep/down/in/the/garden/watering_rules_for_the_summer.py', content: RULES }, undefined, { path: 'src/deep/down/in/the/garden/watering_rules_for_the_summer.py', diff: `--- a/x\n+++ b/x\n@@ -88,3 +88,3 @@\n ${rule(88)}\n-  "bed 89": 3,\n+${rule(89)}\n ${rule(90)}\n` }, 'The file was updated.'],
    ['edit', { path: 'src/schedule.js', old: 'cactus: 14', new: 'cactus: 21' }, 'Not found: cactus: 14'],
  ] },
];

/** What a part of the step shows, and where. */
function look(sec) {
  const box = sec.querySelector('.diff'), code = box.querySelector('code'), nos = box.querySelector('.read-nos');
  const rects = (el) => { const r = document.createRange(); r.selectNodeContents(el); const by = new Map(); for (const c of r.getClientRects()) if (c.height) { const y = Math.round(c.top); if (![...by.keys()].some(k => Math.abs(k - y) < 6)) by.set(y, c); } return [...by.keys()].sort((a, b) => a - b); };
  const a = nos && nos.getBoundingClientRect(), b = code.getBoundingClientRect(), head = sec.querySelector('.tool-sec-head'), name = head.querySelector('.read-name');
  getSelection().selectAllChildren(box);
  const chosen = getSelection().toString();
  getSelection().removeAllRanges();
  return {
    head: name.textContent, title: name.title, range: head.querySelector('.read-range')?.textContent ?? '', fits: head.scrollWidth <= head.clientWidth + 1,
    file: name.querySelector('.read-file').scrollWidth <= name.querySelector('.read-file').clientWidth + 1,
    nos: nos?.textContent ?? null, text: code.textContent, chosen, beside: !nos || a.right <= b.left + .5,
    lines: rects(code).length, noLines: nos ? rects(nos).length : 0, off: nos ? Math.abs(nos.getBoundingClientRect().top - box.querySelector('.read-text').getBoundingClientRect().top) : 0,
    colours: new Set([...code.querySelectorAll('span')].map(s => getComputedStyle(s).color)).size, scrolls: box.scrollWidth > box.clientWidth,
    note: [...sec.querySelectorAll('.tool-note')].map(e => e.textContent).join(),
  };
}

run(async () => {
  for (const [name, w, h, touch, dpr] of [['desktop', 1440, 900, false, 1], ['phone', 412, 915, true, 2.625], ['cover', 344, 882, true, 2.625]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Read ${name}`);
    await p.theme(touch ? 'dark' : 'light');
    await p.eval(`navigator.clipboard.writeText = async (text) => { window.copied = text; }`);
    const id = `ses_read_${name}`;
    const home = await p.eval(`__mod('lib/store.ts').then(m => Object.values(m.state.sessions).find(s => s.info.cwd.endsWith('/projects/tessera')).info.cwd)`);
    const mine = JSON.parse(JSON.stringify(turn).replaceAll('HOME', home));
    await mock('/__mock/live-wall', { phase: 'seed', id, title: 'Watering days', ask: 'Why does the herb bed wait two days?', turn: mine, between: true, elapsed: 42000 });
    await mock('/__mock/live-wall', { phase: 'finish', text: 'The herb bed waits because it stood in the rain.' });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('${pane} .turn-fold-head')`);
    await p.click(`${pane} .turn-fold-head`);
    await p.waitFor(`document.querySelectorAll('${pane} .work-step').length === 7`);
    const open = async (i) => {
      await p.eval(`document.querySelectorAll('${pane} .work-step .tool-head')[${i}].scrollIntoView({ block: 'center' })`);
      await p.eval(`document.querySelectorAll('${pane} .work-step .tool-head')[${i}].click()`);
      await p.waitFor(`document.querySelectorAll('${pane} .work-step')[${i}].querySelector('.tool-body .diff')`);
      await sleep(700);
      await p.eval(`document.querySelectorAll('${pane} .work-step')[${i}].scrollIntoView({ block: 'nearest' })`);
      await sleep(200);
      return p.eval(`(() => { const look = ${look.toString()}; return [...document.querySelectorAll('${pane} .work-step')[${i}].querySelectorAll('.tool-body > .tool-sec')].filter(s => s.querySelector('.read')).map(look); })()`);
    };
    const step = (i) => `[...document.querySelectorAll('${pane} .work-step')][${i}]`;

    const [all] = await open(0);
    check(all.head === 'src/schedule.js' && all.title === `${home}/src/schedule.js` && all.range === '' && all.fits, `${name}: a file that was read is headed by its name`, all);
    check(all.text === FILE.join('\n') && all.chosen.replace(/\r/g, '') === FILE.join('\n'), `${name}: its text is the file's own, and so is what is selected in it`, [all.text, all.chosen]);
    check(all.nos === '1\n2\n3\n4\n5\n6\n7\n8\n9' && all.beside && all.noLines === 9 && all.off < .5, `${name}: the numbers stand in a column of their own`, all);
    check(all.lines === FILE.length && (all.scrolls || w > 1000), `${name}: no line is broken: a long one goes on to the side`, [all.lines, all.scrolls]);
    check(all.colours >= 3, `${name}: it is coloured as code`, all.colours);
    check(!(await p.eval(`/#7352|1:\\/\\*\\*/.test(${step(0)}.innerText)`)), `${name}: nothing that is meant for the model stands there`);
    await p.eval(`${step(0)}.querySelector('.tool-sec-head .icon-btn').click()`);
    check((await p.waitFor(`window.copied`)) && (await p.eval(`window.copied`)) === FILE.join('\n'), `${name}: the copy sign copies the file's own text`);
    await p.shot(`${SHOTS}/read-${name}.png`);

    const [some] = await open(1);
    check(some.head === 'src/schedule.js' && some.range === 'lines 4–6 of 9' && some.nos === '4\n5\n6' && some.text === FILE.slice(3, 6).join('\n') && some.fits, `${name}: a part of a file keeps its numbers and says which lines it has`, some);
    const [claude] = await open(2);
    check(claude.head === 'src/deep/down/in/the/garden/watering_rules_for_the_summer.py' && claude.text === 'import datetime\n\nDAYS = 3' && claude.nos === '1\n2\n3', `${name}: Claude Code's reads look the same`, claude);
    check(claude.fits && claude.file, `${name}: a long way there gives in, the file's name stays`, claude);
    const many = await open(3);
    const rest = await p.eval(`${step(3)}.querySelector('.tool-body > .tool-pre')?.textContent`);
    check(many.length === 1 && many[0].head === 'README.md' && many[0].nos === null && many[0].lines >= 2 && !many[0].scrolls && rest === 'No such file: gone.md', `${name}: several files, each under its name; text to read breaks at the edge`, [many, rest]);
    await open(4);
    await p.shot(`${SHOTS}/read-${name}-all.png`);

    // What was changed stands under the file's name too. It opens where the chat has the text: of a file written anew, not
    // of one of which it only has the changed lines.
    const changed = (i) => p.eval(`(() => { const row = ${step(i)}, sec = row.querySelector('.tool-body > .tool-sec:has(.diff)'), head = sec.querySelector('.tool-sec-head'), n = head.querySelector('.read-name'), f = n?.querySelector('.read-file'); return { head: n ? n.textContent : head.textContent, title: n?.title, opens: !!n?.matches('button'), range: head.querySelector('.read-range')?.textContent ?? '', fits: head.scrollWidth <= head.clientWidth + 1 && !!f && f.scrollWidth <= f.clientWidth + 1, copy: head.querySelector('.icon-btn')?.getAttribute('aria-label'), hover: row.querySelector('.step-words').title }; })()`);
    const RULES_AT = 'src/deep/down/in/the/garden/watering_rules_for_the_summer.py';
    const edit = await changed(4);
    check(edit.head === 'src/schedule.js' && edit.title === `${home}/src/schedule.js` && edit.fits && edit.copy === 'Copy changes', `${name}: what was changed is headed by the file, from the chat's folder on, and pointed at by its whole path`, edit);
    check(!edit.opens && edit.hover === 'Edited src/schedule.js', `${name}: a file the chat has no text of is only named, and its step says where it is when pointed at`, edit);
    await open(5);
    const wrote = await changed(5);
    check(wrote.head === RULES_AT && wrote.title === `${home}/${RULES_AT}` && wrote.opens && wrote.fits, `${name}: Claude Code's changes look the same, and one it has the text of opens`, wrote);
    await p.shot(`${SHOTS}/read-${name}-changed.png`);
    await open(6);
    const wanted = await changed(6);
    check(wanted.head === 'src/schedule.js' && wanted.range === 'Wanted change' && wanted.copy === 'Copy wanted change' && wanted.fits, `${name}: a change that was not made says of which file, and that it was only wanted`, wanted);
    await p.shot(`${SHOTS}/read-${name}-wanted.png`);
    const rowMenu = async (i) => {
      await p.eval(`(() => { window.copied = null; const e = ${step(i)}.querySelector('.tool-head'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 12 })); })()`);
      await p.waitFor(`document.querySelector('.menu-pop .menu-label')`).catch(() => {});
      return p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map(e => e.textContent)`);
    };
    const ofRead = await rowMenu(0);
    check(ofRead[0] === 'Open in a tile' && ofRead.includes('Copy path'), `${name}: the menu of a step that read a file opens it`, ofRead);
    await p.key('Escape');
    await sleep(300);
    const ofEdit = await rowMenu(4);
    check(ofEdit.join() === 'Copy path', `${name}: that of a step that changed one has where it is`, ofEdit);
    if (ofEdit.length) {
      await p.clickText('.menu-item', 'Copy path');
      await p.waitFor(`window.copied`);
    }
    check((await p.eval('window.copied')) === `${home}/src/schedule.js`, `${name}: and copies the whole path`, await p.eval('window.copied'));

    // Where it is: the whole path, from the menu under the right button (or a long press).
    await p.eval(`(() => { window.copied = null; const e = ${step(0)}.querySelector('.read-name'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8 })); })()`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-label')`);
    const labels = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map(e => e.textContent)`);
    check(labels[0] === 'Open in a tile' && labels.includes('Copy path'), `${name}: its menu opens it and copies where it is`, labels);
    await p.shot(`${SHOTS}/read-${name}-menu.png`);
    await p.clickText('.menu-item', 'Copy path');
    await p.waitFor(`window.copied`);
    check((await p.eval('window.copied')) === `${home}/src/schedule.js`, `${name}: Copy path copies the whole path`, await p.eval('window.copied'));

    // A part of a file stays in Tessera, where its tile says which part it is.
    await p.eval(`(() => { const e = ${step(1)}.querySelector('.read-name'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8 })); })()`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-label')`);
    const part = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map(e => e.textContent)`);
    check(part[0] === 'Open in a tile' && !part.some(l => /window|Download|Save|app/i.test(l)), `${name}: a part of a file is not handed on as if it were the file`, part);
    await p.key('Escape');
    await sleep(300);
    const tiles = () => p.eval(`[...document.querySelectorAll('.file-tile')].map(t => ({ name: t.querySelector('.pane-head :is(.title-static, .title-text)').textContent, sub: t.querySelector('.board-sub').textContent, first: [...t.querySelectorAll('.cm-lineNumbers .cm-gutterElement')].find(e => getComputedStyle(e).visibility === 'visible')?.textContent ?? '', text: t.querySelector('.cm-content')?.innerText ?? '' }))`);
    await p.click(`${pane} .work-step:has(.read-range) .read-name`);
    await p.waitFor(`document.querySelector('.file-tile .cm-content')`);
    await sleep(500);
    let [tile] = await tiles();
    check(tile?.name === 'schedule.js' && tile.sub.includes('lines 4–6 of 9') && tile.first === '4' && tile.text.startsWith('export function'), `${name}: its name opens it in a tile, with the lines it has`, tile);
    await p.shot(`${SHOTS}/read-${name}-tile.png`);
    // The whole file, at the line that was changed.
    await p.click('.file-tile .head-close');
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`${step(5)}?.querySelector('.tool-sec-head button.read-name')`);
    await p.eval(`${step(5)}.querySelector('.tool-sec-head button.read-name').click()`);
    await p.waitFor(`document.querySelector('.file-tile .cm-content')`);
    await sleep(500);
    const at = await p.eval(`(() => { const t = document.querySelector('.file-tile'), line = t.querySelector('.cm-went'), view = t.querySelector('.cm-scroller').getBoundingClientRect(), r = line?.getBoundingClientRect(); return { name: t.querySelector('.pane-head :is(.title-static, .title-text)').textContent, sub: t.querySelector('.board-sub').textContent, text: line?.textContent, at: r && (r.top + r.height / 2 - view.top) / view.height }; })()`);
    check(at.name === 'watering_rules_for_the_summer.py' && at.sub.includes('242 lines') && at.text === rule(89) && at.at > .25 && at.at < .75, `${name}: a file written anew opens whole, at the line that was changed`, at);
    await p.shot(`${SHOTS}/read-${name}-line.png`);
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
