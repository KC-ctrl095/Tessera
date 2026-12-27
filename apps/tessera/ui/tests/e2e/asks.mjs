// What an agent asks the person: a question with choices, yes or no, a word, Claude Code's several in one call,
// and the line that stays of each. On a computer and a phone, folded and unfolded.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const PANE = '.pane.focused', CARD = `${PANE} .chat-ask .ask`, LINE = `${PANE} .transcript .ask-done`;
/** Where each part of the card starts and ends, counted from the card's own sides. */
const parts = (p) => p.eval(`(() => {
  const card = document.querySelector('${CARD}'), box = card.getBoundingClientRect(), field = document.querySelector('${PANE} .composer textarea');
  const icon = card.querySelector('.ask-prompt .icon')?.getBoundingClientRect(), css = getComputedStyle(field), pen = document.createElement('canvas').getContext('2d');
  pen.font = [css.fontWeight, css.fontSize, css.fontFamily].join(' ');
  return {
    own: card.parentElement.innerText, title: card.querySelector('.ask-prompt')?.innerText.trim(),
    // The sign's drawing begins two pixels inside its box.
    edges: [icon && Math.round(icon.left + 2 - box.left), ...[...card.querySelectorAll('.ask-choice')].flatMap((r) => { const b = r.getBoundingClientRect(); return [Math.round(b.left - box.left), Math.round(box.right - b.right)]; })],
    heights: [...card.querySelectorAll('.ask-choice')].map((r) => r.offsetHeight),
    words: field.placeholder, pen: pen.font, size: css.fontSize, room: field.clientWidth, needs: pen.measureText(field.placeholder).width, fits: pen.measureText(field.placeholder).width <= field.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) + 1,
    wide: card.scrollWidth <= card.clientWidth && document.documentElement.scrollWidth <= innerWidth,
    // What the page keeps free under its last row.
    under: parseFloat(getComputedStyle(document.querySelector('${PANE} .transcript-inner')).paddingBottom),
    // From the last words to the card.
    above: Math.round(box.top - [...document.querySelectorAll('${PANE} .transcript .msg-assistant')].at(-1).getBoundingClientRect().bottom),
  };
})()`);

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('question checks');
  const p = await device();
  await signIn(p, 'Questions');
  const chat = async (title, text) => {
    const id = (await ws.rpc('create_session', { title })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
    await sleep(300);
    await ws.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
    await p.waitFor(`document.querySelector('${CARD}')`, 15000);
    await sleep(500);
    return id;
  };
  const row = (n) => `${CARD} .ask-choice:nth-child(${n})`;
  const lines = () => p.eval(`[...document.querySelectorAll('${LINE}')].map((l) => ({ says: l.querySelector('.ask-done-label')?.innerText ?? l.innerText, sign: l.querySelector('.icon:not(.chev) path')?.getAttribute('d') ?? null, opens: l.matches('button') }))`);
  /** The agent has gone on, and the line of its question stands in the chat. */
  const over = async () => {
    await p.waitFor(`!document.querySelector('${CARD}') && document.querySelector('${PANE} .transcript').innerText.includes('Good, I go on with that.')`, 15000);
    await sleep(600);
  };

  for (const [name, w, h, touch] of [['computer', 1440, 900, false], ['cover', 344, 882, true], ['fold', 693, 769, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    if (!touch) {
      // Switching touch off takes the page's mouse away as well (hover: none), until it is loaded again.
      await p.reload();
      await p.waitFor(`document.querySelector('.workspace')`, 20000);
    }
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      const at = `${name}/${theme}`;
      await chat(`Tomatoes ${at}`, 'ask me a question');
      await p.shot(`${SHOTS}/ask-choice-${name}-${theme}.png`);
      const a = await parts(p);
      check(a.title === 'Where should the tomatoes go next year?' && !/agent asks|your input|cancel/i.test(a.own) && /Skip/.test(a.own), `${at}: the question is the title, and nothing else is said around it`, a.own);
      check(a.edges.length === 9 && a.edges.every((n) => n === 16) && a.wide, `${at}: the sign and every answer stand on one left edge, and the answers take the whole width`, a.edges);
      check(a.heights.every((n) => n >= (touch ? 44 : 36)), `${at}: the answers are easy to press`, a.heights);
      // (That of the line which says what the chat is doing is kept, where the header has no room for that: 28 px, always.)
      check(a.under >= 6 && a.under <= (name === 'cover' ? 28 : 20), `${at}: no place is kept free under the question for what an answer gets`, a.under);
      check(a.above >= 8 && a.above <= 28, `${at}: it stands right under what was said, with no empty line between`, a.above);
      check(a.words === (name === 'cover' ? 'Or write…' : 'Or write your own answer') && a.pen.includes(a.size) && a.fits, `${at}: the message box offers an answer in one's own words, uncut`, [a.words, a.fits, a.pen]);
      if (!touch) {
        const grounds = () => p.eval(`[document.querySelector('${CARD}'), ...document.querySelectorAll('${CARD} .ask-choice')].map((e) => getComputedStyle(e).backgroundColor)`);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
        await sleep(300);
        const calm = await grounds();
        const b = await p.box(row(3));
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.cx, y: b.cy });
        await sleep(300);
        const over3 = await grounds();
        check(over3.map((g, i) => g !== calm[i]).join() === 'false,false,false,true,false', `${at}: only the answer under the pointer reacts`, { calm, over3 });
      }
      await p.click(row(2));
      await over();
      await p.shot(`${SHOTS}/ask-choice-${name}-${theme}-done.png`);
      const done = await lines();
      check(done.length === 1 && done[0].says === 'Chose “Behind the shed”' && done[0].opens, `${at}: one line stays of it, with the answer`, done);
      await p.click(LINE);
      await sleep(300);
      await p.shot(`${SHOTS}/ask-choice-${name}-${theme}-opened.png`);
      const all = await p.eval(`[...document.querySelectorAll('${PANE} .ask-was li')].map((l) => [l.innerText.trim(), l.classList.contains('on')])`);
      check(all.length === 4 && all.filter(([, on]) => on).join() === 'Behind the shed,true' && await p.eval(`document.querySelector('${PANE} .ask-was').innerText.includes('Where should the tomatoes go next year?')`), `${at}: it opens to the whole question, with the chosen answer marked`, all);
    }
    await p.theme('dark');
    for (const [what, text] of [['confirm', 'ask me yes or no'], ['word', 'ask me for a word'], ['long', 'ask me a long question'], ['sign', 'Show the board to sign']]) {
      await chat(`${what} ${name}`, text);
      await p.shot(`${SHOTS}/ask-${what}-${name}-dark.png`);
      check((await parts(p)).wide, `${name}: nothing of it is cut off at the side (${what})`);
    }
    if (name === 'fold') {
      // Two chats side by side are as narrow as a folded phone.
      const id = (await ws.rpc('create_session', { title: 'Beside it' })).result.id;
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { beside: true }))`);
      await ws.rpc('send', { session_id: id, content: [{ type: 'text', text: 'ask me a question' }] });
      await p.waitFor(`document.querySelector('${CARD}')`, 15000);
      await sleep(700);
      await p.shot(`${SHOTS}/ask-choice-pair-dark.png`);
      const a = await parts(p);
      check(await p.eval(`document.querySelectorAll('.pane').length >= 2 && document.querySelector('${PANE}').offsetWidth < 370`) && a.words === 'Or write…' && a.fits && a.wide, `${name}: beside another chat the message box finds shorter words`, [a.words, a.room, a.needs]);
      await p.click(row(1));
      await over();
      await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane(m.workspace.focused()))`);
      await sleep(400);
    }
  }

  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');

  await chat('Keys', 'ask me a question');
  // The numbers are keys of the card, never of the message box.
  await p.eval(`document.querySelector('${PANE} .composer textarea').focus()`);
  await p.key('2');
  await sleep(300);
  check(await p.eval(`!!document.querySelector('${CARD}') && document.querySelector('${PANE} .composer textarea').value === '2'`), 'a number typed into the message box answers nothing');
  await p.eval(`(() => { const t = document.querySelector('${PANE} .composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.key('u', 'KeyU', 1);
  await sleep(300);
  await p.shot(`${SHOTS}/ask-keys.png`);
  check(await p.eval(`document.activeElement?.matches('${CARD}') && [...document.querySelectorAll('${CARD} .ask-choice kbd')].map((k) => getComputedStyle(k).visibility + k.innerText).join() === 'visible1,visible2,visible3,visible4'`), 'Alt+U puts the keyboard on the card, and the numbers show');
  await sleep(300);
  await p.key('3');
  await over();
  check((await lines())[0]?.says === 'Chose “Pots on the terrace”', 'a number on the card answers it', await lines());

  await chat('Yes', 'ask me yes or no');
  await p.key('u', 'KeyU', 1);
  await sleep(600);
  await p.key('y');
  await over();
  const yes = (await lines())[0];
  check(yes?.says === 'Answered yes', 'so does Y', yes);

  await chat('Skipped', 'ask me a question');
  await p.click(`${CARD} .ask-cancel`);
  await over();
  await p.shot(`${SHOTS}/ask-skipped.png`);
  const skipped = (await lines())[0];
  check(skipped?.says === 'Skipped' && !!skipped.sign && !!yes.sign && skipped.sign !== yes.sign, 'a question left open says "Skipped", with a sign of its own, not the check mark of an answer', [skipped, yes]);

  await chat('A word', 'ask me for a word');
  await p.click(`${CARD} .need-field`);
  await p.type('Sunny corner');
  await p.key('Enter');
  await over();
  await p.click(LINE);
  await sleep(300);
  check((await lines())[0]?.says === 'Answered' && await p.eval(`document.querySelector('${PANE} .ask-was').innerText.includes('Sunny corner')`), 'what was written can be read again');

  // Claude Code asks several in one call: one after the other, and a double press doesn't answer the next one.
  await chat('Two things', 'ask me two things');
  await p.shot(`${SHOTS}/ask-two.png`);
  check(await p.eval(`document.querySelector('${row(2)}').innerText.includes('One file, nothing to run')`), 'each answer says what it means');
  await p.eval(`(() => {
    const now = () => document.querySelector('${CARD}'), first = now().innerText;
    window.twice = false;
    const look = () => { if (now() && now().innerText.includes('Which extras?')) { document.querySelectorAll('${CARD} .ask-choice')[0].click(); window.twice = true; } else requestAnimationFrame(look); };
    document.querySelectorAll('${CARD} .ask-choice')[1].click();
    look();
  })()`);
  await p.waitFor('window.twice', 5000);
  await sleep(700);
  check(await p.eval(`document.querySelectorAll('${CARD} .ask-choice.on').length === 0`), 'the second half of a double press leaves the next question alone');
  await p.click(row(1));
  await p.click(row(2));
  await p.shot(`${SHOTS}/ask-two-second.png`);
  await p.click(`${CARD} .ask-actions .btn-primary`);
  await over();
  check((await lines()).map((l) => l.says).join('|') === 'Chose “SQLite”|Chose “Backups”, “Alerts”', 'both stay as lines in the chat', await lines());

  // A page that says more than its question can be opened, and goes with the answer.
  const tiles = () => p.eval(`document.querySelectorAll('.pane').length`);
  await chat('A page', 'Show the board with a choice');
  await p.shot(`${SHOTS}/ask-page.png`);
  const before = await tiles();
  await p.click(`${CARD} .need-details`);
  await p.waitFor(`document.querySelector('.board-ask .ask-choice')`, 5000);
  await sleep(400);
  await p.shot(`${SHOTS}/ask-page-open.png`);
  check(await tiles() === before + 1, 'its page opens beside the chat');
  await p.click('.board-ask .ask-choice');
  await p.waitFor(`document.querySelectorAll('.pane').length === ${before}`, 5000).catch(() => {});
  check(await tiles() === before, 'and closes with the answer');

  // Two devices answer the same question, this one a moment later: it hears what counts.
  const second = async (title, text, answer, press) => {
    const id = await chat(title, text);
    const ask = await p.eval(`__mod('lib/store.ts').then((m) => { const b = Object.values(m.state.boards).find((x) => x.session_id === '${id}' && x.ask); return { id: b.id, ask_id: b.ask.id }; })`);
    // (On this line the first answer isn't told here yet.)
    await mock('/__mock/slow?back=400');
    void ws.rpc('answer_board', { ...ask, answer });
    await sleep(120);
    await press();
    await sleep(100);
    await mock('/__mock/slow');
    await p.waitFor(`document.querySelector('.toast')`, 8000).catch(() => {});
    const said = await p.eval(`[...document.querySelectorAll('.toast')].map((t) => t.innerText.trim() + (t.matches('.error, .toast-error, [data-level="error"]') ? ' (error)' : '')).join('|')`);
    await p.shot(`${SHOTS}/ask-second-${title.replace(/\W/g, '')}.png`);
    await over();
    await p.eval(`__mod('lib/ui.ts').then((m) => m.toasts().forEach((t) => m.dismissToast(t.id)))`);
    return said;
  };
  const later = await second('Twice', 'ask me a question', { type: 'choice', index: 0 }, () => p.click(row(2)));
  check(later === 'Already answered: “Greenhouse”' && (await lines())[0]?.says === 'Chose “Greenhouse”', 'a second answer to it hears that it was answered already, and how', [later, await lines()]);
  const word = await second('Twice yes', 'ask me yes or no', { type: 'confirm', yes: true }, () => p.click(`${CARD} .ask-cancel`));
  check(word === 'Already answered: yes', '…also where the answer was a yes', word);

  check(!p.errors.length, 'no page errors', p.errors);
  finish();
});
