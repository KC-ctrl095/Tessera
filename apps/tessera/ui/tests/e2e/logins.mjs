// A login or key the agent asks the person for: what the card says and shows, where everything stands, that what
// is typed shows nowhere, and the one line that stays of it. On a computer, phones, an unfolded phone and a tablet.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const PANE = '.pane.focused', CARD = `${PANE} :is(.login, .secret-ask)`, LINE = `${PANE} .transcript .ask-done`;
const parts = (p) => p.eval(`(() => {
  const card = document.querySelector('${CARD}'), box = card.getBoundingClientRect(), view = card.closest('.transcript').getBoundingClientRect();
  const text = (el) => { const r = document.createRange(); r.selectNodeContents(el); return [...r.getClientRects()].find((x) => x.width); };
  // Within the card, wherever the chat stands.
  const at = (r) => [r.left - box.left, r.top - box.top, r.right - box.left, r.bottom - box.top].map((n) => Math.round(n * 2) / 2);
  const fields = [...card.querySelectorAll('.sv-row')], icon = card.querySelector('.icon');
  const answer = [...card.closest('.transcript').querySelectorAll('.msg-assistant .md')].pop();
  return {
    own: card.innerText, chat: card.closest('.transcript').innerText, title: card.querySelector('.need-title, .secret-ask-head strong')?.innerText.trim(),
    // The lock's drawing begins two pixels inside its box.
    left: [icon.getBoundingClientRect().left + (card.matches('.need-card') ? 2 : 0), ...[...card.querySelectorAll('.need-why, .secret-ask-help')].filter((e) => !e.closest('.need-more')).map((e) => text(e).left), fields[0].getBoundingClientRect().left, card.querySelector('.btn-primary').getBoundingClientRect().left].map((n) => Math.round(n - box.left)),
    right: Math.round(box.right - fields.at(-1).getBoundingClientRect().right),
    column: answer && Math.round(box.left - answer.getBoundingClientRect().left),
    asks: fields.map((f) => f.querySelector('input').placeholder), fonts: new Set(fields.map((f) => getComputedStyle(f.querySelector('input')).fontFamily)).size, beside: fields.reduce((n, f) => n + f.querySelectorAll('button').length, 0),
    all: [...card.querySelectorAll('.need-title, .need-why, .sv-row, .need-actions, .need-actions .btn')].filter((e) => !e.closest('.need-more')).map((e) => at(e.getBoundingClientRect())).join(' | '),
    seen: box.top >= view.top - 1 && box.bottom <= view.bottom + 1,
    wide: card.scrollWidth <= card.clientWidth && document.documentElement.scrollWidth <= innerWidth,
    save: card.querySelector('.btn-primary').offsetHeight,
  };
})()`);

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('login checks');
  const p = await device();
  await signIn(p, 'Logins');
  const chat = async (title, text) => {
    const id = (await ws.rpc('create_session', { title })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
    await sleep(300);
    await ws.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
    await p.waitFor(`document.querySelector('${CARD}') && document.querySelector('${PANE} .transcript').innerText.includes('Then I can read the sensors.')`, 15000);
    await sleep(700);
    return id;
  };
  const line = () => p.eval(`(() => { const l = document.querySelector('${LINE}'); return l && { says: l.querySelector('.ask-done-label')?.innerText, of: l.querySelector('.ask-done-prompt')?.innerText, sign: l.querySelector('.icon:not(.chev)')?.innerHTML }; })()`);
  let given; // The sign in front of a login that was given.
  const fill = async (n, value) => { await p.click(`${CARD} .login-fields .sv:nth-child(${n}) input, ${CARD} form > .sv:nth-child(${n}) input`); await p.type(value); await sleep(100); };

  for (const [name, w, h, touch, dpr] of [['computer', 1440, 900, false, 1], ['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 3], ['fold', 693, 769, true, 2.625], ['tab', 1316, 822, true, 2]]) {
    await p.viewport(w, h, touch, dpr);
    for (const theme of ['dark', 'light']) {
      const at = `${name}/${theme}`;
      await p.theme(theme);
      await chat(`Sensors ${at}`, 'ask me for a login');
      await p.shot(`${SHOTS}/login-${name}-${theme}.png`);
      const a = await parts(p);
      check(a.title === 'Login of the weather station' && !/WEATHER_STATION|save_secret/.test(a.chat), `${at}: it says what it is for, never a variable's name`, [a.title, a.chat]);
      check(/To read the soil sensors/.test(a.own) && /station\.example/.test(a.own), `${at}: it says why, and for which site`, a.own);
      check(a.own.split('\n').filter((l) => l.trim()).length <= 5 && /The AI never sees it/.test(a.own), `${at}: nothing else is said around it`, a.own);
      check(a.asks.join() === 'Username or email,Password' && a.fonts === 1 && a.beside === 0, `${at}: two fields in one font, with no button beside an empty one`, [a.asks, a.fonts, a.beside]);
      check(a.left.every((n) => n === 16) && a.right === 16, `${at}: everything stands on one left edge and ends on one right edge`, [a.left, a.right]);
      check(a.column === 0, `${at}: the card starts where the answer starts`, a.column);
      check(a.seen && a.wide, `${at}: it is in view as a whole`, [a.seen, a.wide]);
      check(a.save >= (touch ? 44 : 28), `${at}: Save is easy to press`, a.save);
      if (theme === 'light') continue;

      // Typed: the eye comes in the field, and no box changes its size. Details opens below it all.
      await fill(1, 'anna');
      await fill(2, 'Tulip-88-garden');
      const b = await parts(p);
      check(b.beside === 1 && a.all === b.all, `${at}: typing moves nothing`, [a.all, b.all]);
      await p.click(`${CARD} .need-details`);
      await sleep(300);
      await p.shot(`${SHOTS}/login-${name}-details.png`);
      const c = await parts(p);
      check(a.all === c.all && c.own.includes('$WEATHER_STATION_USERNAME') && !c.own.includes('Tulip'), `${at}: Details opens below, with the names it is used under and no value`, [a.all, c.all, c.own]);
      await p.click(`${CARD} .btn-primary`);
      await p.waitFor(`!document.querySelector('${CARD}')`, 8000);
      await sleep(500);
      await p.shot(`${SHOTS}/login-${name}-saved.png`);
      const l = await line(), said = await p.eval(`document.querySelector('${PANE} .transcript').innerText`);
      check(l?.says === 'Saved' && l.of === 'Login of the weather station' && l.sign && !/Tulip|Kept for this chat|Saved securely|WEATHER/.test(said), `${at}: one line stays of it, and nothing says it twice`, [l, said]);
      given = l?.sign;
      await mock('/__mock/reset');
      await p.goto(process.env.APP, 800);
      await p.waitFor(`document.querySelector('.workspace')`, 10000);
      await p.theme(theme);
    }
  }

  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');

  // The keyboard goes to its first field, from there to the password, and saves.
  const first = await chat('By keyboard', 'ask me for a login');
  const says = await p.eval(`(() => { const s = document.querySelector('${PANE} .pane-head button.head-state'); return { sign: !!s?.querySelector('.sq-approval'), words: s?.querySelector('.state-words').innerText, full: s?.title }; })()`);
  check(says.sign && says.words === 'Sign in to the weather station' && says.full === 'Needs you: Sign in to the weather station', 'the header says that it waits, and for what', says);
  // A tool that starts out off runs with its first call: nothing says that it was off, and nothing failed.
  check(!/failed|was off|save_secret/i.test(await p.eval(`document.querySelector('${PANE} .transcript').innerText`)), 'the chat tells no failure, and never the name of the tool');
  await p.eval(`document.activeElement.blur()`);
  await p.key('u', 'KeyU', 1);
  await sleep(300);
  check(await p.eval(`document.activeElement?.placeholder === 'Username or email'`), 'Alt+U goes to its first field');
  await p.type('anna');
  await p.key('Enter');
  check(await p.eval(`document.activeElement?.placeholder === 'Password'`), 'Enter goes on to the password');
  await p.type('Tulip-88-garden');
  await p.key('Enter');
  await p.waitFor(`!document.querySelector('${CARD}')`, 8000).catch(() => {});
  await sleep(300);
  check((await line())?.says === 'Saved' && !(await p.eval(`!!document.querySelector('${PANE} .pane-head .sq-approval')`)), 'Enter saves it, and the chat waits no more');
  check(!JSON.stringify((await ws.rpc('get_session', { session_id: first })).result).includes('Tulip'), 'the chat holds nothing of what was typed');
  await p.click(LINE);
  await sleep(300);
  await p.shot(`${SHOTS}/login-saved-opened.png`);
  check(await p.eval(`document.querySelector('${PANE} .ask-was').innerText.includes('$WEATHER_STATION_PASSWORD')`), 'its line opens to the names it is used under');

  // Someone writes something else instead: the card makes way for a line, and is still there behind it.
  await mock('/__mock/reset');
  await p.goto(process.env.APP, 800);
  await p.waitFor(`document.querySelector('.workspace')`, 10000);
  const past = await chat('Passed over', 'ask me for a login');
  await ws.rpc('send', { session_id: past, content: [{ type: 'text', text: 'Not now, tell me about compost' }] });
  await p.waitFor(`!document.querySelector('${CARD}')`, 8000).catch(() => {});
  await sleep(2500);
  await p.shot(`${SHOTS}/login-passed.png`);
  const l = await line();
  check(l?.says === 'Not given' && l.sign && l.sign !== given, 'written over, it is one quiet line, with another sign than one that was given', { ...l, given });
  await p.click(LINE);
  await sleep(400);
  await p.shot(`${SHOTS}/login-passed-opened.png`);
  check((await parts(p)).title === 'Login of the weather station', 'which opens to the card again');

  // A key has one field; a call that gives only a name gets words made of it.
  await chat('A key', 'ask me for an api key');
  await p.shot(`${SHOTS}/login-key.png`);
  const key = await parts(p);
  check(key.title === 'Key for the forecast service' && key.asks.join() === 'Key', 'a key has one field', key.asks);
  await chat('Bare', 'ask me for a bare login');
  await p.shot(`${SHOTS}/login-bare.png`);
  check((await parts(p)).title === 'Login for weather station', "a call without words for it doesn't put a variable's name there", (await parts(p)).title);

  check(!p.errors.length, 'no page errors', p.errors);
  finish();
});
