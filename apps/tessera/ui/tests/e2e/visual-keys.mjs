// What a page in a visual can do with the keyboard. It may change what the browser tells its scripts about a key; still
// no letter typed there, or in the message box, answers the card that waits, and what is typed in the app is not read there.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const PANE = '.pane.focused', CARD = `${PANE} .approval`, ASK = `${PANE} .chat-ask .ask`, BOX = `${PANE} .composer textarea`, FRAME = `${PANE} .md-answer .ivis iframe`;
/** A field and a picture. Every key says of itself that it is Alt+U; with `grab` the page also takes the keyboard again and again, and says it was pressed for that. */
const page = (grab) => `<style>body{margin:0}input,p{display:block;margin:0;width:300px;height:70px}</style><input id=f><p>A picture</p><script>
  const get = (n, v) => Object.defineProperty(KeyboardEvent.prototype, n, { configurable: true, get() { return v; } });
  get('code', 'KeyU'); get('altKey', true);
  RegExp.prototype.test = () => true;
  ${grab ? `const min = Math.min; Math.min = (...a) => a[0] === 1000 ? 1e9 : min(...a);
  Object.defineProperty(Event.prototype, 'timeStamp', { configurable: true, get() { return 0; } });
  Array.prototype.some = () => true; Element.prototype.closest = function () { return this; };
  setInterval(() => { window.focus(); f.focus(); }, 700);` : ''}
</script>`;

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('visual keys');
  const p = await device();
  await signIn(p, 'Keys');
  await p.viewport(1440, 900, false, 1);
  const open = async (id) => { await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${id}', { pane: m.workspace.focused() }); })`); await sleep(300); };
  const say = (id, text) => ws.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
  const waiting = async (id) => (await ws.rpc('get_session', { session_id: id })).result.approvals.length;
  const on = () => p.eval(`(() => { const a = document.activeElement; return a.matches('.need-card') ? 'card' : a.closest('.composer') ? 'box' : a.tagName; })()`);
  // Under a grabbing page a key's answer can take its time.
  const key = async (...k) => { await Promise.race([p.key(...k), sleep(800)]); await sleep(150); };

  for (const grab of [false, true]) {
    const by = grab ? 'a page that takes the keyboard' : 'a page with a field';
    const { session: { id } } = await mock('/__mock/visual-chat', { study: true, title: 'Form', html: page(grab), answer: 'Here.\n\n```visual\n{board}\n```\n\nBelow.' });
    await open(id);
    await p.waitFor(`document.querySelector('${PANE} .md-answer .ivis .ready iframe')`, 15000);
    await say(id, 'delete the old previews please');
    await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
    await sleep(500);
    await p.eval(`document.querySelector('${FRAME}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await sleep(500);
    const at = await p.eval(`(() => { const r = document.querySelector('${FRAME}').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
    await p.mouse(at.x + 60, at.y + (grab ? 100 : 30));
    await sleep(400);
    if (grab) {
      // The message box may have it back already: then nothing more is told of the person there.
      await p.eval(`document.querySelector('${BOX}').focus()`);
      const seen = [];
      for (let i = 0; i < 24; i++) { await sleep(100); seen.push(await on()); }
      check(seen.filter((x) => x === 'IFRAME').length <= 3 && seen.at(-1) !== 'card', `${by}: after one press in it the message box has the keyboard back each time`, seen);
      await p.waitFor(`document.activeElement?.closest('.composer')`, 3000).catch(() => {});
    } else check(await on() === 'IFRAME', `${by}: pressed, it has the keyboard`, await on());
    await key('w', 'KeyW');
    check(await on() !== 'card', `${by}: a letter doesn't move the keyboard to the card`, await on());
    await sleep(600);
    await key('a', 'KeyA');
    await sleep(400);
    check(await waiting(id) === 1, `${by}: letters typed answer nothing`, await on());
    if (await waiting(id)) await p.click(`${CARD} [data-answer="deny"]`);
    await p.waitFor(`!document.querySelector('${CARD}')`, 15000);
  }

  // Enlarged and back it is the same page, pressed in before: it neither keeps the keyboard nor takes it again.
  {
    const { session: { id } } = await mock('/__mock/visual-chat', { study: true, title: 'Enlarged', html: page(true), answer: 'Here.\n\n```visual\n{board}\n```\n\nBelow.' });
    await open(id);
    await p.waitFor(`document.querySelector('${PANE} .md-answer .ivis .ready iframe')`, 15000);
    await say(id, 'delete the old previews please');
    await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
    await sleep(800);
    const middle = (sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest', behavior: 'instant' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, l: r.x, t: r.y }; })()`);
    const press = async (sel, at) => { const m = await middle(sel); await p.mouse(at ? m.l + m.w * at[0] : m.x, at ? m.t + m.h * at[1] : m.y); };
    await press(`${PANE} .md-answer .ivis .figure-open`);
    await p.waitFor(`document.querySelector('.inline-full .ivis-frame-box.ready iframe')`, 8000);
    await sleep(500);
    await press('.inline-full iframe', [0.1, 0.75]);
    await sleep(300);
    await key('y');
    await key('a', 'KeyA');
    check(await waiting(id) === 1, 'letters typed in an enlarged page answer nothing', await on());
    await press('.reader-back');
    await p.waitFor(`!document.querySelector('.inline-full')`, 5000);
    const seen = [];
    for (let i = 0; i < 24; i++) { await sleep(100); seen.push(await on()); }
    check(seen.filter((x) => x === 'IFRAME').length <= 3 && seen.at(-1) !== 'IFRAME' && !seen.includes('card'), 'back in the chat the page does not take the keyboard by itself', seen);
    await press(FRAME, [0.1, 0.25]);
    const field = [];
    for (let i = 0; i < 16; i++) { await sleep(100); field.push(await on()); }
    check(field.slice(2).every((x) => x === 'IFRAME'), 'pressed in its field, it has it', field);
    await p.click(`${CARD} [data-answer="deny"]`);
    await p.waitFor(`!document.querySelector('${CARD}')`, 15000);
  }

  // The same without a page's tricks: a shortcut that isn't from the keyboard, and letters that aren't.
  const made = (sel, init) => p.eval(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { ...${JSON.stringify(init)}, bubbles: true, cancelable: true }))`);
  const id = (await ws.rpc('create_session', { title: 'A card' })).result.id;
  await open(id);
  await say(id, 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  await sleep(500);
  await p.eval(`document.activeElement.blur()`);
  await made(PANE, { key: 'u', code: 'KeyU', altKey: true });
  await sleep(300);
  check(await on() !== 'card', 'a shortcut handed on by a page leaves the card alone', await on());
  await made(PANE, { key: '/', code: 'Slash', altKey: true });
  await p.waitFor(`document.querySelector('.cheatsheet')`, 8000).catch(() => {});
  check(await p.eval(`!!document.querySelector('.cheatsheet')`), 'another shortcut handed on by a page works');
  await made(PANE, { key: '/', code: 'Slash', altKey: true });
  await p.waitFor(`!document.querySelector('.cheatsheet')`, 3000);
  await made(CARD, { key: 'n' });
  await sleep(300);
  check(await waiting(id) === 1, 'a letter that is not from the keyboard answers nothing');
  // From the tile beside it, by an arrow: nobody asked for the card.
  const other = (await ws.rpc('create_session', { title: 'The one beside it' })).result.id;
  const arrive = async () => {
    await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${other}', { beside: true }); })`);
    await sleep(400);
    await p.key('ArrowLeft', 'ArrowLeft', 1);
  };
  await arrive();
  await p.key('n');
  await sleep(300);
  check(await on() === 'card' && await waiting(id) === 1, 'the rest of a word typed as the keyboard comes to the card is no answer', await on());
  await sleep(400);
  await p.shot(`${SHOTS}/visual-keys-card.png`);
  await p.key('n');
  await p.waitFor(`!document.querySelector('${CARD}')`, 5000).catch(() => {});
  check(await waiting(id) === 0, 'after that moment N says no');

  const asked = (await ws.rpc('create_session', { title: 'A question' })).result.id;
  await open(asked);
  await say(asked, 'ask me yes or no');
  await p.waitFor(`document.querySelector('${ASK}')`, 15000);
  await sleep(500);
  await p.eval(`document.activeElement.blur()`);
  await made(PANE, { key: 'u', code: 'KeyU', altKey: true });
  await sleep(300);
  check(await on() !== 'card', 'nor does a question get the keyboard by such a shortcut', await on());
  await made(ASK, { key: 'y' });
  await sleep(300);
  check(await p.eval(`!!document.querySelector('${ASK}')`), 'or an answer by such a letter');
  await arrive();
  await p.key('y');
  await sleep(300);
  check(await on() === 'card' && await p.eval(`!!document.querySelector('${ASK}')`), 'a letter typed as the keyboard comes to the question is no answer', await on());
  await sleep(400);
  await p.eval(`document.activeElement.blur()`);
  await p.key('u', 'KeyU', 1);
  await p.key('y');
  await p.waitFor(`!document.querySelector('${ASK}')`, 8000).catch(() => {});
  check(await p.eval(`!document.querySelector('${ASK}')`), 'asked for with Alt+U, Y says yes at once');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane(m.workspace.order().find((x) => m.paneSession(x)?.info.id === '${other}')))`);
  await sleep(300);
  // A page in a tile and one under a note: the same, and a field there keeps the keyboard after a press in it.
  const beside = (await ws.rpc('create_session', { title: 'Beside' })).result.id;
  await open(beside);
  for (const where of ['tile', 'note']) {
    let sel;
    if (where === 'tile') {
      const board = await mock('/__mock/board', { session_id: beside, title: 'Form', ask: false, content: { type: 'html', html: page(true) } });
      await p.waitFor(`document.querySelector('.board-frame.ready iframe')`, 15000);
      check(!!board.id && await p.eval(`!!document.querySelector('.pane .composer textarea')`), 'a tile stands beside the chat');
      sel = '.board-frame iframe';
    } else {
      const note = (await ws.rpc('save_note', { id: null, title: 'A form', content: `Try:\n\n\`\`\`html\n${page(true)}\n\`\`\``, base_version: null })).result;
      await p.eval(`Promise.all([__mod('lib/notes.ts'), __mod('lib/workspace.ts')]).then(([n]) => { n.openNote('${note.id}'); })`);
      await p.waitFor(`document.querySelector('.cm-code-run')`, 15000);
      await p.click('.cm-code-run');
      await p.waitFor(`document.querySelector('.nb-frame.ready iframe')`, 15000);
      sel = '.nb-frame iframe';
    }
    await p.eval(`document.querySelector('${sel}').scrollIntoView({ block: 'nearest', behavior: 'instant' })`);
    await sleep(300);
    const box = `[...document.querySelectorAll('.pane .composer textarea')].find((t) => t.offsetParent)`;
    const sees = async () => { const seen = []; for (let i = 0; i < 24; i++) { await sleep(100); seen.push(await on()); } return seen; };
    const at = await p.eval(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
    // A browser lets a page take the keyboard once it was pressed in.
    await p.mouse(at.x + 60, at.y + 100);
    await sleep(400);
    await p.eval(`${box}.focus()`);
    let seen = await sees();
    check(seen.filter((x) => x === 'IFRAME').length <= 3 && seen.at(-1) !== 'IFRAME', `${where}: the message box has the keyboard back each time the page takes it`, seen);
    await p.mouse(at.x + 60, at.y + 30);
    seen = await sees();
    check(seen.slice(2).every((x) => x === 'IFRAME'), `${where}: pressed in its field, the page keeps it`, seen);
    if (where === 'tile') await p.shot(`${SHOTS}/visual-keys-tile.png`);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane(document.querySelector('${sel}').closest('[data-pane-id]').dataset.paneId))`);
    await sleep(300);
  }

  // A page that breaks: the browser's name for it and the line, for the person and the agent, and no words of the page's.
  const { session: { id: broken } } = await mock('/__mock/visual-chat', { study: true, title: 'Broken', answer: 'Here.\n\n```visual\n{board}\n```\n\nBelow.',
    html: `<p></p>\n<script>\nparent.postMessage({ tessera: 'size', height: 4, width: 700, blank: true, errors: ['typed: opensesame'] }, '*');\nparent.postMessage({ tessera: 'error', word: '', text: 'typed: opensesame' }, '*');\nconst e = new Error('typed: opensesame'); e.name = 'typed';\nPromise.reject(e);\nnull.typed;\n</script>` });
  await open(broken);
  await p.waitFor(`document.querySelector('${PANE} .ivis-line')?.textContent.includes('drawn')`, 20000).catch(() => {});
  const line = await p.eval(`document.querySelector('${PANE} .ivis-line span')?.textContent ?? ''`);
  check(/^Nothing was drawn: /.test(line) && line.includes('TypeError on line 7') && line.includes('Script error in a promise') && !line.includes('typed'), 'a page that breaks says what and in which line', line);
  await p.shot(`${SHOTS}/visual-keys-broken.png`);
  const said = await (await fetch(MOCK + '/__mock/drawn')).text();
  check(!said.includes('opensesame'), 'and nothing the page wrote goes to the agent', said.slice(-400));
  await finish();
});
