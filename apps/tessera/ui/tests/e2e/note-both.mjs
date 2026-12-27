// Two devices changed the same line of a note: it says on which one, keeps both with the first button, and whatever
// gives way is among the note's versions and one press away.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused', bar = `${pane} .note-bar.warn`;
const text = (p) => p.eval(`document.querySelector('${pane} .note-ed .cm-content')?.innerText ?? ''`);
const saved = (p) => p.waitFor(`document.querySelector('${pane} .note-status')?.textContent === 'Saved'`, 15000).catch(() => {});

run(async () => {
  for (const [label, w, h, mobile] of [['cover', 344, 882, true], ['fold', 693, 769, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Kitchen ${label}`);
    const ask = async (method, params = {}, name = 'Laptop') => {
      const other = await wsClient(name, '&through=1');
      const { result, error } = await other.rpc(method, params);
      other.close();
      return result ?? error;
    };
    /** The same line written here and elsewhere, while this device was away. */
    const clash = async (elsewhere, by = 'Laptop') => {
      const note = await ask('save_note', { title: 'Garden diary', content: 'March\nBeans in row two\nWater on Sunday' });
      await p.eval(`__mod('lib/notes.ts').then((m) => void m.openNote('${note.id}'))`);
      // (The note before says "Beans in row two, and peas": it is still there until this one is.)
      await p.waitFor(`document.querySelector('${pane} .note-ed .cm-content')?.innerText.includes('Beans in row two\\nWater')`, 15000);
      await sleep(400);
      await mock('/__mock/drop?hard=1&for=60000');
      await p.waitFor(`document.querySelector('.offline')`, 12000);
      // (A moment after it got the focus the editor puts the caret where it had it, at the very beginning.)
      await p.eval(`document.querySelector('${pane} .note-ed .cm-content').focus()`);
      await sleep(200);
      await p.eval(`(() => { const line = document.querySelectorAll('${pane} .note-ed .cm-line')[1], r = document.createRange(); r.selectNodeContents(line); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
      await sleep(200);
      await p.type(', and peas');
      await sleep(300);
      // (Elsewhere first: were the way back open already, this device could be there before the other.)
      await ask('save_note', { id: note.id, title: note.title, content: elsewhere, base_version: note.version }, by);
      await mock('/__mock/drop?for=0');
      await p.waitFor(`document.querySelector('${bar}')`, 15000).catch(() => {});
      await sleep(400);
      return note;
    };
    const press = async (words) => { await p.clickText(`${bar} button`, words); await p.waitFor(`!document.querySelector('${bar}')`, 5000).catch(() => {}); await saved(p); };
    const says = () => p.eval(`document.querySelector('${bar} .note-bar-text')?.textContent.trim() ?? ''`);

    let note = await clash('March\nBeans in row three\nWater on Sunday');
    check(await says() === 'Also changed on Laptop', `${label}: it says on which device`, await says());
    check(await p.eval(`document.querySelector('${bar} button')?.textContent.trim()`) === 'Keep both', `${label}: "Keep both" comes first`);
    for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(200); await p.shot(`${SHOTS}/note-both-${label}-${theme}.png`); }
    await p.clickText(`${bar} button`, 'Compare');
    await p.waitFor(`document.querySelector('${pane} .note-diff')`, 5000);
    await sleep(300);
    const compare = await p.eval(`document.querySelector('${pane} .note-diff').innerText`);
    check(/Changed on Laptop/.test(compare) && /Written here/.test(compare) && !/[+−]\s?\d|→/.test(compare), `${label}: compared in words, by whose they are`, compare);
    check(compare.includes('March\nBeans in row three\nBeans in row two, and peas\nWater on Sunday'), `${label}: the other's line as a whole, then the one written here`, compare);
    const starts = await p.eval(`[...document.querySelectorAll('${pane} .nd-text :is(del, ins)')].map((e) => Math.round(e.getClientRects()[0].left))`);
    check(new Set(starts).size === 1, `${label}: both begin at the same edge`, starts);
    for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(200); await p.shot(`${SHOTS}/note-compare-${label}-${theme}.png`); }
    await press('Keep both');
    let there = await ask('get_note', { id: note.id });
    check(there.content === 'March\nBeans in row two, and peas\nBeans in row three\nWater on Sunday', `${label}: both lines are there, one below the other`, there.content);
    check((await text(p)).includes('row two, and peas') && (await text(p)).includes('row three'), `${label}: on the screen too`);

    note = await clash('March\nBeans in row four\nWater on Sunday');
    await press('Use the other');
    await sleep(500);
    check((await ask('get_note', { id: note.id })).content.includes('row four') && !(await text(p)).includes('peas'), `${label}: "Use the other" takes the other`, await text(p));
    const versions = await ask('note_history', { id: note.id });
    const kept = await Promise.all(versions.map((v) => ask('get_note_version', { id: note.id, version: v.version })));
    check(kept.some((v) => v.content?.includes('row two, and peas')), `${label}: what was written here is among the versions`, kept);
    await p.clickText('.toast button', 'Undo');
    await saved(p);
    await sleep(1000);
    there = await ask('get_note', { id: note.id });
    check(there.content.includes('row two, and peas'), `${label}: and one press brings it back`, there.content);

    note = await clash('March\nBeans in row five\nWater on Sunday');
    await press('Keep mine');
    await sleep(500);
    there = await ask('get_note', { id: note.id });
    const older = await Promise.all((await ask('note_history', { id: note.id })).map((v) => ask('get_note_version', { id: note.id, version: v.version })));
    check(there.content.includes('and peas') && older.some((v) => v.content?.includes('row five')), `${label}: "Keep mine" leaves the other's words among the versions`, older);

    await clash('March\nBeans in row six\nWater on Sunday', `Kitchen ${label}`);
    check(await says() === 'Also changed elsewhere', `${label}: a second window of this device isn't called another one`, await says());
    check(!p.errors.filter((e) => !/WebSocket|Failed to load|ERR_/.test(e)).length, `${label}: no page errors`, p.errors.slice(0, 4));
    await p.close();
  }
  finish();
});
