// The first ten minutes with a new Tessera, as somebody who has never seen it.
//  · the code: too short, wrong, without a network (each said in room that is always there), then the right one
//  · code → AI → chat with nothing in between, looked at in every frame
//  · an AI of one's own: a dead address adds nothing and keeps what was typed; the keyboard covers nothing
//  · the first chat, its quiet line, and the tour (five steps, a frame that hugs, pressing the thing is Next)
//  · "Not now", sending without an AI, an API key and its model, Back; ChatGPT's sign-in goes on by itself
//  · an AI found at home is offered and not used: not after "Not now", not by a new chat, until somebody picks it
//  · what is chosen for new chats on one device counts on the others at once
//  · a second computer beside one with three tiles starts with one new chat
//  · the empty lists say what they are for; Settings adds only what answered
// Each part runs by itself, so one that breaks doesn't hide the others.
import { APP, SHOTS, check, device, finish, mock, run, sidebarPick, signIn, sleep, wsClient } from './cdp.mjs';

const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
const text = (p, s) => p.eval(`${q(s)}?.textContent.trim() ?? ''`);
const value = (p, s) => p.eval(`${q(s)}?.value ?? null`);
const shown = (p, s) => p.eval(`!!${q(s)}?.getClientRects().length`);
const visible = (p, s) => p.eval(`!!${q(s)}?.checkVisibility({ visibilityProperty: true })`);
const texts = (p, s) => p.eval(`[...document.querySelectorAll(${JSON.stringify(s)})].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim())`);
/** Where things stand, to the pixel. */
const places = (p, list) => p.eval(`JSON.stringify(${JSON.stringify(list)}.map((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && [r.x, r.y, r.width, r.height].map((n) => Math.round(n)); }))`);
const fits = (p, card) => p.eval(`(() => { const c = ${q(card)}; if (!c) return false; const r = c.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1 && c.scrollWidth <= c.clientWidth + 1; })()`);
const press = async (p, touch, s, words) => {
  await p.waitFor(`[...document.querySelectorAll(${JSON.stringify(s)})].some((e) => e.getClientRects().length && e.textContent.includes(${JSON.stringify(words ?? '')}))`, 8000);
  const [x, y] = await p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(s)})].find((e) => e.getClientRects().length && e.textContent.includes(${JSON.stringify(words ?? '')})); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await (touch ? p.tap(x, y) : p.mouse(x, y));
};
/** Put the cursor in, over what is there, and type. */
const fill = async (p, s, words) => {
  await p.eval(`(() => { const e = ${q(s)}; e.focus(); e.select(); })()`);
  await p.type(words);
};
const enter = (p) => p.key('Enter', 'Enter', 0, 13);
/** Every screen a person sees from here on, one entry each, looked at in every frame. */
const WATCH = `(() => {
  const seen = (window.__screens = []);
  const now = () => {
    const h = [...document.querySelectorAll('.onboarding h1')].at(-1);
    return h ? h.textContent.trim() : document.querySelector('.connect-screen') ? 'connecting' : document.querySelector('.workspace .pane') ? 'chat' : 'empty';
  };
  (function look() {
    if (window.__screens !== seen) return;
    if (seen.at(-1) !== now()) seen.push(now());
    requestAnimationFrame(look);
  })();
})()`;
const screens = (p) => p.eval(`window.__screens.join(' > ')`);
/** Where the greeting and the message box of a new chat stand, one entry for each place they had since the page opened. */
const STILL = `(() => {
  const at = (window.__stood = []);
  (function look() {
    const seen = ['.hero-title', '.hero .composer-wrap'].map((s) => document.querySelector(s)?.getBoundingClientRect().y);
    if (document.fonts.status === 'loaded' && seen.every((y) => y !== undefined)) {
      const now = seen.map(Math.round).join();
      if (at.at(-1) !== now) at.push(now);
    }
    requestAnimationFrame(look);
  })();
})()`;
/** The network is gone for this page (its requests fail as they do then). */
const NETWORK = `(() => { const f = window.fetch; window.fetch = (...a) => (window.__offline ? Promise.reject(new TypeError('Failed to fetch')) : f(...a)); })()`;

async function part(name, fn) {
  console.log(`— ${name}`);
  try {
    await fn();
  } catch (e) {
    check(false, `${name}: gets to its end`, String(e.message).slice(0, 300));
  }
}
/** A page nobody has let in yet, on a Tessera that is empty or in use. */
async function stranger(w, h, touch, theme) {
  const p = await device();
  await p.viewport(w, h, touch);
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: NETWORK });
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: STILL });
  await p.goto(APP, 600);
  await p.waitFor(q('.code-input'), 15000);
  await p.theme(theme);
  await p.eval(`document.fonts.ready.then(() => 1)`);
  await sleep(300);
  return p;
}
const empty = async (more = '') => {
  await mock(`/__mock/reset?fresh=1&unconfigured=1${more}`);
  await mock('/__mock/mosaics/reset');
};
const services = async (ws) => (await ws.rpc('list_providers')).result.length;
/** The chat's model is over it on a computer, on a phone in its options: open the menu to pick another. */
const openModels = async (p, touch) => {
  if (!touch) return press(p, touch, '.pane.focused .model-chip');
  await press(p, touch, '.pane.focused .title-btn');
  await p.waitFor(q('.opt-model'), 5000);
  await sleep(400);
  await press(p, touch, '.opt-model');
};
/** …and what it says there. */
const runsOn = async (p, touch) => {
  if (!touch) return text(p, '.pane.focused .model-chip');
  await press(p, touch, '.pane.focused .title-btn');
  await p.waitFor(q('.opt-model'), 5000);
  const said = await text(p, '.opt-model');
  await p.eval('history.back()');
  await p.waitFor(`!${q('.opt-model')}`, 5000);
  return said;
};

const SIZES = [
  ['cover', 344, 882, true, 'dark'],
  ['phone', 412, 915, true, 'light'],
  ['fold', 693, 769, true, 'dark'],
  ['tablet', 1316, 822, true, 'light'],
  ['desktop', 1440, 900, false, 'dark'],
  ['desktop', 1440, 900, false, 'light'],
];

/** What the tour's frame goes around, and how its words read. */
const STEP = `(() => {
  const ring = document.querySelector('.tour-ring').getBoundingClientRect(), box = document.querySelector('.tour-card').getBoundingClientRect();
  const x = ring.x + ring.width / 2, y = ring.y + ring.height / 2;
  const inside = (r, b, by = 1) => r.left >= b.left - by && r.right <= b.right + by && r.top >= b.top - by && r.bottom <= b.bottom + by;
  // (At the edge of the screen the frame lies two pixels within it.)
  const thing = document.elementsFromPoint(x, y).filter((e) => !e.closest('.tour')).map((e) => e.getBoundingClientRect()).filter((r) => inside(r, ring, 3)).sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  return {
    gap: thing ? Math.round(Math.max(thing.left - ring.left, ring.right - thing.right, thing.top - ring.top, ring.bottom - thing.bottom)) : null,
    middle: !!thing && Math.abs(thing.x + thing.width / 2 - x) <= 1 && Math.abs(thing.y + thing.height / 2 - y) <= 1,
    fits: inside(ring, screen) && inside(box, screen),
    covers: box.left < ring.right - 1 && box.right > ring.left + 1 && box.top < ring.bottom - 1 && box.bottom > ring.top + 1,
    words: document.querySelector('.tour-card p').textContent,
    buttons: [...document.querySelectorAll('.tour-card button')].map((b) => b.textContent.trim()).join(),
    x, y,
  };
})()`;
async function tour(p, tag, touch) {
  const at = async (n) => {
    await p.waitFor(`${q('.tour-count')}?.textContent.trim() === '${n} of 5'`, 5000);
    await sleep(400); // it glides there
    return p.eval(STEP);
  };
  const said = [];
  for (let n = 1; n <= 5; n++) {
    let s = await at(n);
    said.push(s.words);
    check(s.gap !== null && s.gap <= 6 && s.middle && s.fits && !s.covers, `${tag}: tour ${n}: the frame hugs what it means, as far from it on every side, all of it on the screen`, s);
    check(s.buttons === (n < 5 ? 'Skip,Next' : 'Done'), `${tag}: tour ${n}: ${n < 5 ? 'Skip and Next' : 'only Done'}`, s.buttons);
    if (n === 1 || n === 3) {
      // Pressing the very thing does what it does, and goes on.
      await (touch ? p.tap(s.x, s.y) : p.mouse(s.x, s.y));
      await sleep(500);
      if (n === 1 && (await p.eval(`!!${q('.drawer-layer.open')}`))) {
        // The list was only the way there: the step goes on in it, at the chats, and the next one closes it.
        s = await at(1);
        check(await p.eval(`${q('.drawer-layer.open [role=tab][aria-selected=true]')}?.textContent.includes('Chats')`), `${tag}: tour 1: the open list shows the chats`);
        check(s.gap !== null && s.gap <= 6 && s.fits && !s.covers, `${tag}: tour 1: …and the frame is around their tab`, s);
        await press(p, touch, '.tour-card .btn-primary');
        const second = await at(2);
        check(!(await p.eval(`!!${q('.drawer-layer.open')}`)) && second.gap !== null && second.gap <= 6 && !second.covers, `${tag}: tour 2: the list is gone, nothing stands over what it means`, second);
      }
      check((await at(n + 1)).words !== s.words, `${tag}: pressing the thing it points at counts as Next (${n})`);
    } else {
      if (n === 4 && touch) {
        await p.eval('history.back()');
        check((await at(3)).words === said[2], `${tag}: Back goes one step back`);
        await press(p, touch, '.tour-card .btn-primary');
        s = await at(4);
      }
      await press(p, touch, '.tour-card .btn-primary');
    }
  }
  await sleep(300);
  check(!(await p.eval(`!!${q('.tour')}`)), `${tag}: Done ends it`);
  check(!/mosaic|tile|pane\b/i.test(said.join(' ')), `${tag}: no word a beginner has to look up`, said);
}

run(async () => {
  for (const [name, w, h, touch, theme] of SIZES) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: code, AI, chat, tour`, async () => {
      await empty();
      const ws = await wsClient('First fixture');
      const p = await stranger(w, h, touch, theme);
      const card = ['.onb-card', '.code-input', '.onb-body button[type=submit]', '.pair-help', '.device-name-line'];

      // ── the code ──
      check((await text(p, '.onboarding h1')) === 'Enter your code', `${tag}: the first screen asks for the code`, await text(p, '.onboarding h1'));
      const deeper = await p.eval(`${q('.pair-help details:not([open])')}?.textContent ?? ''`);
      check(/^\s*Ask whoever set up Tessera for the code/.test(await text(p, '.pair-help')) && /10 minutes/.test(await text(p, '.pair-help')) && /Settings → Devices → Add…/.test(deeper) && /tessera pair/.test(deeper), `${tag}: whom to ask for the code; the ways to make one are a press deeper`, [await text(p, '.pair-help'), deeper]);
      // The cursor stands before the example, and the code ends up in the middle.
      const caret = await p.eval(`(() => { const e = ${q('.code-input')}, s = getComputedStyle(e), c = e.cloneNode(); c.value = '1234-5678'; c.style.cssText = 'position:absolute;width:10px;padding:0'; e.parentNode.append(c); const w = c.scrollWidth - parseFloat(s.letterSpacing), l = parseFloat(s.paddingLeft) + parseFloat(s.borderLeftWidth); c.remove(); return { left: l, wide: w, off: Math.abs(l + w / 2 - e.offsetWidth / 2), align: s.textAlign, fits: l + w <= e.offsetWidth }; })()`);
      check(/start|left/.test(caret.align) && caret.off <= 4 && caret.fits, `${tag}: an empty code field has its cursor in front of the example`, caret);
      await press(p, touch, '.device-name-line .link-btn');
      await sleep(150);
      check(/will appear as/.test(await text(p, '.device-name-line')) && (await shown(p, '.device-name-line .input')) && !(await shown(p, '.device-name-line b')), `${tag}: Change keeps the sentence, only the name becomes a field`, await text(p, '.device-name-line'));
      await p.shot(`${SHOTS}/first-${name}-${theme}-name.png`);
      await enter(p);
      await p.waitFor(q('.device-name-line b'), 3000);
      const steady = await places(p, card);
      await fill(p, '.code-input', '12345');
      await enter(p);
      await sleep(200);
      check(/8 numbers, this one has 5/.test(await text(p, '#onb-says')), `${tag}: too short: how many are missing`, await text(p, '#onb-says'));
      check((await places(p, card)) === steady, `${tag}: …and nothing moved for it`, [steady, await places(p, card)]);
      await fill(p, '.code-input', '00000000');
      await p.waitFor(`/does not work/.test(${q('#onb-says')}?.textContent)`, 8000);
      await sleep(100);
      check(/Check the numbers, or get a new one/.test(await text(p, '#onb-says')), `${tag}: a wrong code goes off with its last number, and says what to do`, await text(p, '#onb-says'));
      check((await places(p, card)) === steady, `${tag}: …nothing moved for that either`, [steady, await places(p, card)]);
      check(await p.eval(`(() => { const e = ${q('.code-input')}; return document.activeElement === e && e.selectionStart === 0 && e.selectionEnd === e.value.length; })()`), `${tag}: …typing starts it anew`);
      await p.shot(`${SHOTS}/first-${name}-${theme}-code.png`);

      // ── no network, then there is one again ──
      const { code } = (await ws.rpc('create_pairing')).result;
      await p.eval('window.__offline = true');
      await fill(p, '.code-input', code.replace(/\D/g, ''));
      await p.waitFor(`/can't be reached/.test(${q('#onb-says')}?.textContent)`, 8000);
      check((await value(p, '.code-input')) === code && (await places(p, card)) === steady, `${tag}: without a network it says so and keeps the code`, await value(p, '.code-input'));
      await p.eval('window.__offline = false');
      await p.eval(WATCH);
      await press(p, touch, '.onb-body button[type=submit]');
      await p.waitFor(q('.setup-wizard'), 15000);
      await sleep(700);
      check((await screens(p)) === 'Enter your code > Connect an AI', `${tag}: from the code to the AI, no other screen in any frame`, await screens(p));

      // ── the AI ──
      const all = await text(p, '.setup-wizard');
      check((await texts(p, '.ai-way h2')).join() === 'ChatGPT,Claude,API key,Your own computers', `${tag}: four ways to an AI on one screen`, await texts(p, '.ai-way h2'));
      check(!/cloudflare|restart|sandbox|tunnel|token/i.test(all), `${tag}: nothing there a new person can't know`, all);
      check((await fits(p, '.setup-wizard .onb-card')) && (await p.eval(`${q('.setup-wizard')}.scrollTop === 0`)), `${tag}: it fits and starts at its top`);
      await p.waitFor(`/None found/.test(${q('#ai-own-says')}?.textContent)`, 8000);
      const before = await services(ws);
      const field = '.ai-address input';
      await p.eval(`${q(field)}.focus()`);
      await sleep(200);
      const row = ['.setup-wizard .onb-card', '.ai-chatgpt', '.ai-key', '.ai-address', field, '.ai-address button'];
      const still = await places(p, row);
      await fill(p, field, '192.168.1.100:11434');
      await enter(p);
      await p.waitFor(`/Nothing answers at that address/.test(${q('#ai-own-says')}?.textContent)`, 8000);
      check((await services(ws)) === before, `${tag}: an address where nothing answers adds nothing`, await services(ws));
      check((await value(p, field)) === '192.168.1.100:11434', `${tag}: …the field keeps what was typed`, await value(p, field));
      check((await places(p, row)) === still, `${tag}: …and nothing moved`, [still, await places(p, row)]);
      await p.shot(`${SHOTS}/first-${name}-${theme}-ai.png`);
      if (touch) {
        await p.viewport(w, Math.round(h * 0.52), true);
        await sleep(600);
        const clear = await p.eval(`${JSON.stringify([field, '#ai-own-says', '.ai-address button'])}.map((s) => { const e = document.querySelector(s), r = e.getBoundingClientRect(), t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && !!t && (e.contains(t) || t.contains(e)); })`);
        check(clear.every(Boolean), `${tag}: with the keyboard open the field, its message and its button are all in sight`, clear);
        await p.viewport(w, h, true);
        await sleep(400);
      }
      await p.eval(WATCH);
      await fill(p, field, '192.168.1.20:11434');
      await enter(p);
      await p.waitFor(`!${q('.setup-wizard')}`, 10000);
      await sleep(700);
      check((await screens(p)) === 'Connect an AI > chat', `${tag}: an address that answers leads straight into the chat`, await screens(p));
      const st = (await ws.rpc('setup_status')).result;
      check(st.default_model?.model === 'gemma4:4b' && st.completed && (await services(ws)) === before + 1, `${tag}: …with the model that is loaded there, added once`, [st, await services(ws)]);

      // ── the first chat ──
      check((await texts(p, '.hero-next .link-btn')).join() === 'Take the tour,Other devices,Safety', `${tag}: one quiet line leads to the rest`, await texts(p, '.hero-next .link-btn'));
      check(await shown(p, '.pane.focused .hero-title'), `${tag}: …and takes no room from the greeting`);
      check(!/project/i.test((await texts(p, '.hero .suggestion')).join()), `${tag}: no suggestion about a project nobody has`, await texts(p, '.hero .suggestion'));
      await p.shot(`${SHOTS}/first-${name}-${theme}-chat.png`);
      await press(p, touch, '.hero-next .link-btn', 'Take the tour');
      await tour(p, tag, touch);
      await p.reload(1200);
      await p.waitFor(q('.pane.focused .composer textarea'), 15000);
      await sleep(600);
      check(!(await p.eval(`!!${q('.setup-wizard')}`)), `${tag}: opened again, it asks for nothing`);
      check((await visible(p, '.hero-next .link-btn')) && (await p.eval('window.__stood.length')) === 1, `${tag}: …and the quiet line comes without moving the chat`, await p.eval('window.__stood'));
      await fill(p, '.pane.focused .composer textarea', 'Hello there');
      await press(p, touch, '.pane.focused .composer [aria-label="Send"]');
      await p.waitFor(`!${q('.pane.focused .hero')}`, 8000);
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.newChat({ beside: true }))`);
      await p.waitFor(q('.pane.focused .hero'), 8000);
      await sleep(300);
      check(!(await p.eval(`!!${q('.hero-next')}`)), `${tag}: after the first message the quiet line is gone for good`);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  for (const [name, w, h, touch, theme] of [SIZES[1], SIZES[4]]) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: opened on a slow line, without an AI`, async () => {
      await empty();
      const p = await stranger(w, h, touch, theme);
      await fill(p, '.code-input', '12345678');
      await p.waitFor(q('.setup-wizard'), 15000);
      // Closed before one was connected, and opened again where each answer takes its time.
      await p.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
      await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const said = (window.__said = []); (function look() { const e = [...document.querySelectorAll('.hero .suggestion, .hero-next')].find((x) => x.checkVisibility({ visibilityProperty: true })), now = e && (e.matches('.suggestion') ? 'ideas' : e.innerText.replace(/\\s+/g, ' ').trim()); if (now && said.at(-1) !== now) said.push(now); requestAnimationFrame(look); })(); })()` });
      const opened = async (until) => {
        await mock('/__mock/slow?back=1500');
        await p.eval('window.__before = true');
        await p.reload(500);
        await p.waitFor(`!window.__before && ${until}`, 40000);
        await sleep(3000);
        await mock('/__mock/slow');
        return p.eval('[window.__screens.join(" > "), window.__said.join(" > ")]');
      };
      const [shows] = await opened(q('.setup-wizard'));
      check(/connecting > Connect an AI$/.test(shows), `${tag}: it goes on connecting until the screen that connects one is there, and no chat stands there before it`, shows);
      await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      const [then, said] = await opened(q('.hero-next.alone button'));
      check(/connecting > chat$/.test(then) && said === 'Nothing can answer here yet. Connect an AI', `${tag}: put off, the chat says from the first moment that nothing can answer`, [then, said]);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      await p.close();
    });
  }

  for (const [name, w, h, touch, theme] of [SIZES[0], SIZES[4]]) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: not now, sending without an AI, an API key`, async () => {
      await empty();
      const ws = await wsClient('Later fixture');
      const p = await stranger(w, h, touch, theme);
      await fill(p, '.code-input', '12345678');
      await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      check((await texts(p, '.hero-next button')).join() === 'Connect an AI' && /Nothing can answer here yet/.test(await text(p, '.hero')) && !(await visible(p, '.hero .suggestion')), `${tag}: put off, the chat says what is missing and has the button for it`, await text(p, '.hero'));
      await sleep(200);
      check((await p.eval(`document.activeElement?.matches('.pane.focused .composer textarea') ?? false`)) === !touch, `${tag}: …${touch ? 'and no keyboard jumps up' : 'and the cursor stands in the message box'}`, await p.eval('document.activeElement?.className'));
      await p.reload(1200);
      await p.waitFor(q('.hero-next.alone button'), 15000);
      await sleep(600);
      check(!(await p.eval(`!!${q('.setup-wizard')}`)) && (await p.eval('window.__stood.length')) === 1, `${tag}: opened again it doesn't insist, and the button comes without moving the chat`, await p.eval('window.__stood'));
      const box = '.pane.focused .composer textarea';
      await fill(p, box, 'Plan a week of dinners');
      await press(p, touch, '.pane.focused .composer [aria-label="Send"]');
      await p.waitFor(q('.setup-wizard'), 8000);
      check((await value(p, box)) === 'Plan a week of dinners' && !(await texts(p, '.toast')).length, `${tag}: sending without an AI keeps the words and opens the screen that connects one`, await texts(p, '.toast'));

      // The computer running Tessera has no internet: it says so where the sign-in stands, with a way on, and closing it
      // leaves everything where it was.
      const rows = ['.ai-chatgpt', '.ai-claude', '.ai-claude .btn', '.ai-key .btn', '.ai-address input'];
      const stood = await places(p, rows), head = await places(p, ['.ai-chatgpt .ai-head']);
      await mock('/__mock/offline');
      await press(p, touch, '.ai-chatgpt .btn', 'Sign in');
      await p.send('Page.bringToFront'); // OpenAI's page opened over it
      await press(p, touch, '.signin-chatgpt button', 'Use a code instead');
      await p.waitFor(`/OpenAI doesn.t answer/.test(${q('.signin-chatgpt [role=alert]')}?.textContent)`, 8000);
      await sleep(300);
      check((await text(p, '.signin-chatgpt [role=alert]')) === "OpenAI doesn't answer. Is the computer running Tessera online?" && (await texts(p, '.signin-chatgpt .btn-primary')).join() === 'Try again' && (await places(p, ['.ai-chatgpt .ai-head'])) === head && !(await texts(p, '.toast')).length, `${tag}: OpenAI can't be reached: it says so in its own place, with a way on`, [await text(p, '.signin-chatgpt'), await texts(p, '.toast')]);
      await press(p, touch, '.ai-chatgpt .ai-head .btn', 'Close');
      await sleep(300);
      check((await places(p, rows)) === stood, `${tag}: …and closed, nothing has moved`, [stood, await places(p, rows)]);
      await mock('/__mock/offline?on=0');

      // An address on its way is still there after a look elsewhere; none of it is written down.
      await fill(p, '.ai-address input', '192.168.1.50');
      if (touch) await p.eval('history.back()');
      else await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      await press(p, touch, '.hero-next button', 'Connect an AI');
      await p.waitFor(q('.ai-address input'), 8000);
      check((await value(p, '.ai-address input')) === '192.168.1.50', `${tag}: coming back finds the address as it was typed`, await value(p, '.ai-address input'));

      // A key: known by how it starts, tried before it is kept, and the model is chosen because it costs money.
      const before = await services(ws);
      await press(p, touch, '.ai-key .btn', 'Enter key');
      await p.waitFor(`document.activeElement?.id === 'ai-key-field'`, 4000);
      check((await p.eval(`${q('#ai-key-field')}.type`)) === 'password', `${tag}: a key is hidden as it is typed`);
      await fill(p, '#ai-key-field', 'sk-ant-wrong-one');
      check((await value(p, '.ai-key select')) === 'anthropic', `${tag}: the service is known by its key`, await value(p, '.ai-key select'));
      await enter(p);
      await p.waitFor(`/not accepted/.test(${q('.ai-key .onb-says')}?.textContent)`, 8000);
      check((await services(ws)) === before && (await value(p, '#ai-key-field')) === 'sk-ant-wrong-one', `${tag}: a refused key adds nothing and can be put right`);
      const kept = await p.eval(`JSON.stringify(Object.entries(localStorage))`);
      check(!/192\.168\.1\.77|sk-ant/.test(kept), `${tag}: neither the key nor the address is written down on this device`);
      if (touch) {
        await p.eval('history.back()');
        await sleep(400);
        const asked = await p.eval(`document.querySelector('.dialog-actions button[type=submit]')?.textContent.trim()`);
        check(asked === 'Discard changes' && (await value(p, '#ai-key-field')) === 'sk-ant-wrong-one', `${tag}: Back asks before a typed key is lost`, asked);
        await press(p, touch, '.dialog-actions .btn', 'Discard changes');
        await sleep(600);
        check((await shown(p, '.setup-wizard')) && !(await shown(p, '#ai-key-field')), `${tag}: Back closes the part that is open, not the screen`);
        await press(p, touch, '.ai-key .btn', 'Enter key');
        await p.waitFor(q('#ai-key-field'), 4000);
      }
      // One by its address and key. Left at the question which model, it is found there again.
      await p.eval(`(() => { const s = ${q('.ai-key select')}; s.value = 'other'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await p.waitFor(q('.ai-key input[type=url]'), 4000);
      await fill(p, '.ai-key input[type=url]', 'http://192.168.1.10:8000');
      await fill(p, '#ai-key-field', 'let-me-in');
      await enter(p);
      await p.waitFor(q('.ai-key .ai-model'), 8000);
      await sleep(300);
      check(!(await shown(p, '.ai-found')), `${tag}: what a key just opened isn't offered a second time as found on the network`, await text(p, '.ai-own'));
      if (touch) await p.eval('history.back()');
      else await press(p, touch, '.ai-key .btn', 'Close');
      await p.waitFor(`!${q('.ai-key .ai-model')}`, 5000);
      check((await shown(p, '.setup-wizard')) && (await text(p, '.ai-key .btn')) === 'Use', `${tag}: going back at the model leaves the service there to use`, await text(p, '.ai-key .btn'));
      await press(p, touch, '.ai-key .btn');
      await p.waitFor(q('.ai-key .ai-part'), 4000);
      check(/^vLLM .* is connected/.test(await text(p, '.ai-key .ai-note')) && !(await shown(p, '#ai-key-field')), `${tag}: …and its key isn't asked for again`, await text(p, '.ai-key'));
      await press(p, touch, '.ai-key .link-btn', 'Enter another key');
      await p.waitFor(`document.activeElement?.id === 'ai-key-field'`, 4000);
      await fill(p, '#ai-key-field', 'sk-or-v1-good');
      await enter(p);
      await p.waitFor(q('.ai-key .ai-model'), 8000);
      check(/Auto Router/.test(await text(p, '.ai-model')) && /OpenRouter is connected/.test(await text(p, '.ai-key .ai-note')), `${tag}: a key that works: OpenRouter's own choice stands ready`, await text(p, '.ai-key'));
      await p.shot(`${SHOTS}/first-${name}-${theme}-key.png`);
      // Another model: the list holds what was just connected, not seven models of services nobody signed in to.
      await press(p, touch, '.ai-model');
      await p.waitFor(q('.model-menu .model-item'), 8000);
      const listed = await texts(p, '.model-menu .model-item .menu-label');
      check(listed.join(', ') === 'Z 9, Auto Router, Gemma 4', `${tag}: which model should answer lists only the service just connected`, listed);
      await p.shot(`${SHOTS}/first-${name}-${theme}-key-models.png`);
      await press(p, touch, '.model-menu .model-item', 'Auto Router');
      await p.waitFor(`!${q('.model-menu')}`, 5000);
      await press(p, touch, '.ai-key .btn-primary', 'Start');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      check((await ws.rpc('setup_status')).result.default_model?.model === 'openrouter/auto', `${tag}: Start uses it for new chats`);
      check((await value(p, box)) === 'Plan a week of dinners', `${tag}: …and the words are still there to send`);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  for (const [name, w, h, touch, theme] of [SIZES[0], SIZES[4]]) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: found at home, not now`, async () => {
      await empty('&found=1');
      const ws = await wsClient('Found fixture');
      const p = await stranger(w, h, touch, theme);
      const box = '.pane.focused .composer textarea';
      const wait = async () => (await ws.rpc('list_providers')).result.filter((x) => x.found).map((x) => x.id).join();
      const answers = async () => (await ws.rpc('setup_status')).result.default_model?.model;
      const chats = async () => (await ws.rpc('list_sessions', {})).result.length;
      const listed = `document.querySelectorAll('.ai-found li').length === 2`;
      await fill(p, '.code-input', '12345678');
      await p.waitFor(listed, 12000);
      check((await texts(p, '.ai-found .btn')).join() === 'Use,Use' && !(await answers()), `${tag}: what runs at home is listed, each with its button, and nothing is settled by that`, [await text(p, '.ai-own'), await answers()]);
      const apart = await p.eval(`(() => { const [a, b] = [...document.querySelectorAll('.ai-found .btn')].map((e) => e.getBoundingClientRect()); return Math.round(b.top - a.bottom); })()`);
      check(apart >= 8, `${tag}: the two buttons don't touch each other`, apart);
      await p.shot(`${SHOTS}/first-${name}-${theme}-found.png`);
      await p.reload(1200);
      await p.waitFor(listed, 15000);
      check(await shown(p, '.setup-wizard'), `${tag}: closed without an answer, the question is there again`);

      // "Not now" is an answer to them as well.
      await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      await sleep(400);
      check((await texts(p, '.hero-next button')).join() === 'Connect an AI' && /Nothing can answer here yet/.test(await text(p, '.hero')), `${tag}: not now: nothing answers, although two were found`, await text(p, '.hero'));
      const before = await runsOn(p, touch);
      check(/Default model/.test(before), `${tag}: …and the chat names no model of theirs`, before);
      await p.shot(`${SHOTS}/first-${name}-${theme}-found-later.png`);
      await fill(p, box, 'Plan a week of dinners');
      await press(p, touch, '.pane.focused .composer [aria-label="Send"]');
      await p.waitFor(q('.setup-wizard'), 8000);
      check((await value(p, box)) === 'Plan a week of dinners' && !(await chats()) && !(await answers()), `${tag}: …a message isn't sent to one of them, it asks for an AI and keeps the words`, [await chats(), await answers()]);
      await p.waitFor(listed, 8000);
      check((await wait()) === 'ollama,lm-studio-42', `${tag}: they are still offered`, await wait());
      await press(p, touch, '.ai-found li:last-child .btn');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      await sleep(400);
      check((await answers()) === 'qwen3-30b-a3b' && (await wait()) === 'ollama', `${tag}: one tap picks one; the other goes on waiting`, [await answers(), await wait()]);
      const now = await runsOn(p, touch);
      check(!(await shown(p, '.hero-next.alone')) && /Qwen3 30B/.test(now), `${tag}: …the chat names the picked one`, now);
      await press(p, touch, '.pane.focused .composer [aria-label="Send"]');
      await p.waitFor(`!${q('.pane.focused .hero')}`, 8000);
      check((await chats()) === 1, `${tag}: …and the message goes`, await chats());
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });

    await part(`${tag}: found at home, picked in the model menu`, async () => {
      await empty('&found=1');
      const ws = await wsClient('Menu fixture');
      const p = await stranger(w, h, touch, theme);
      await fill(p, '.code-input', '12345678');
      await p.waitFor(`document.querySelectorAll('.ai-found li').length === 2`, 12000);
      await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      await openModels(p, touch);
      await p.waitFor(q('.model-menu .model-item'), 8000);
      await sleep(300);
      check(!(await shown(p, '.model-menu .model-item.selected')), `${tag}: in the model menu none of them is chosen`, await texts(p, '.model-menu .model-item'));
      await p.shot(`${SHOTS}/first-${name}-${theme}-found-menu.png`);
      await press(p, touch, '.model-menu .model-item', 'Gemma 3 4B');
      await p.waitFor(`!${q('.model-menu')} && !${q('.hero-next.alone')}`, 5000);
      await sleep(300);
      const { default_model } = (await ws.rpc('setup_status')).result, now = await runsOn(p, touch);
      check(default_model?.model === 'gemma3:4b' && /Gemma 3 4B/.test(now), `${tag}: picking one there is a pick like any other: new chats use it`, [default_model, now]);
      await fill(p, '.pane.focused .composer textarea', 'Hello there');
      await press(p, touch, '.pane.focused .composer [aria-label="Send"]');
      await p.waitFor(`!${q('.pane.focused .hero')}`, 8000);
      check(!(await shown(p, '.setup-wizard')) && (await ws.rpc('list_sessions', {})).result[0]?.model.model === 'gemma3:4b', `${tag}: …and the first message goes to it`, (await ws.rpc('list_sessions', {})).result.map((x) => x.model));
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  for (const [name, w, h, touch, theme] of [SIZES[0], SIZES[5]]) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: chosen on another device`, async () => {
      await empty('&found=1');
      const ws = await wsClient('Other device');
      const p = await stranger(w, h, touch, theme);
      await fill(p, '.code-input', '12345678');
      await p.waitFor(`document.querySelectorAll('.ai-found li').length === 2`, 12000);
      await press(p, touch, '.setup-later');
      await p.waitFor(`!${q('.setup-wizard')}`, 8000);
      const models = (await ws.rpc('list_providers')).result.filter((x) => x.found).flatMap((x) => x.models.map((m) => ({ provider: x.id, model: m.id, name: m.name })));
      // (Neither is the first of the first service: that one a device takes by itself when it knows of no choice.)
      for (const m of [models[1], models.at(-1)]) {
        await ws.rpc('set_default_model', { model: { provider: m.provider, model: m.model } });
        await sleep(700);
        const now = await runsOn(p, touch);
        check(now.includes(m.name) && !(await shown(p, '.hero-next.alone')), `${tag}: the model chosen for new chats on another device is this one's too, at once`, [m.name, now]);
      }
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });

    await part(`${tag}: signing in with ChatGPT`, async () => {
      await empty();
      const ws = await wsClient('ChatGPT fixture');
      const p = await stranger(w, h, touch, theme);
      await fill(p, '.code-input', '12345678');
      await p.waitFor(q('.setup-wizard'), 15000);
      await p.eval(WATCH);
      await press(p, touch, '.ai-chatgpt .btn', 'Sign in');
      // This browser runs on the server's own computer: OpenAI's page leads back there. A code is one press away.
      await p.send('Page.bringToFront'); // OpenAI's page opened over it
      await press(p, touch, '.signin-chatgpt button', 'Use a code instead');
      await p.waitFor(q('.signin-chatgpt .code-big'), 8000);
      await sleep(400);
      check(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(await text(p, '.signin-chatgpt .code-big')) && (await texts(p, '.signin-chatgpt .btn-primary')).join() === 'Open sign-in page' && !(await shown(p, '.signin-chatgpt input')), `${tag}: ChatGPT: a code, the page to enter it on, and no field the server would refuse`, await text(p, '.signin-chatgpt'));
      await p.shot(`${SHOTS}/first-${name}-${theme}-chatgpt.png`);
      await p.waitFor(`!${q('.setup-wizard')}`, 20000);
      await sleep(500);
      const { default_model } = (await ws.rpc('setup_status')).result;
      check((await screens(p)) === 'Connect an AI > chat' && default_model?.provider === 'openai-codex', `${tag}: signed in there, it goes on here by itself, straight into the chat`, [await screens(p), default_model]);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  for (const [name, w, h, touch, theme] of [SIZES[0], SIZES[5]]) {
    const tag = `${name} ${theme}, a Tessera in use`;
    await part(`${tag}: the tour`, async () => {
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const p = await device();
      await p.viewport(w, h, touch);
      await signIn(p, `Tour ${name}`);
      await p.waitFor(q('.workspace .pane'), 15000);
      await p.eval(`__mod('components/Sidebar.tsx').then((m) => m.showSidebarTab('notes'))`);
      await p.theme(theme);
      await sleep(600);
      check(!(await shown(p, '.tour-card')), `${tag}: the tour never starts by itself`);
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.newChat())`);
      // (On a phone that has chats a new one offers those instead.)
      const phone = w < 640;
      await p.waitFor(`document.querySelectorAll('.pane.focused .hero ${phone ? '.recent-row' : '.suggestion'}').length`, 8000);
      const ideas = await texts(p, '.pane.focused .hero .suggestion');
      check(ideas.length === (phone ? 0 : 3) && !/project/i.test(ideas.join()), `${tag}: a new chat suggests nothing about a project nobody has`, ideas);
      await p.eval(`__mod('components/Tour.tsx').then((m) => m.startTour())`);
      await tour(p, tag, touch);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      await p.close();
    });
  }

  await part('a second computer beside one with three tiles', async () => {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const a = await device();
    await a.viewport(1440, 900);
    await signIn(a, 'First computer');
    await a.waitFor(q('.workspace .pane'), 15000);
    await sleep(800);
    const open = (n, how) => a.eval(`Promise.all([__mod('lib/workspace.ts'), __mod('lib/store.ts')]).then(([w, s]) => { const i = Object.values(s.state.sessions).map((x) => x.info).filter((x) => x.kind === 'chat' && !x.archived && !x.private)[${n}]; w.openSession(i.id, ${how}); })`);
    await open(0, `{ pane: w.workspace.focused() }`);
    await open(1, `{ beside: true }`);
    await open(2, `{ beside: true }`);
    await sleep(2500);
    const panes = (p) => p.eval(`[...document.querySelectorAll('.workspace .pane')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 40 && r.right > 0 && r.left < innerWidth; }).length`);
    const mosaics = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => m.usedWorkspaces().map((i) => m.workspace.orderOf(i).length).filter(Boolean))`);
    check((await panes(a)) === 3, 'the first computer shows three tiles', await panes(a));
    const b = await stranger(1440, 900, false, 'dark');
    await fill(b, '.code-input', '12345678');
    await enter(b);
    // Through whatever still stands between the code and the chat (nothing should).
    for (let i = 0; i < 40 && !(await shown(b, '.workspace .pane')); i++) {
      await b.eval(`document.querySelector('.onboarding .btn-primary:not([type=submit], [disabled])')?.click()`);
      await sleep(250);
    }
    await sleep(1500);
    check((await panes(b)) === 1 && (await shown(b, '.pane.focused .hero')), 'the new one starts with one new chat', await panes(b));
    check((await mosaics(b)).includes(3), '…the three are a tab away', await mosaics(b));
    check(!(await b.eval(`!!${q('.hero-next')}`)), '…and it is not greeted like a new Tessera');
    await b.shot(`${SHOTS}/first-second-computer.png`);
    await open(3, `{ beside: true }`);
    await sleep(2500);
    check((await panes(b)) === 1 && (await shown(b, '.pane.focused .hero')) && (await mosaics(b)).includes(4), 'another tile over there changes nothing here', [await panes(b), await mosaics(b)]);
    check((await mosaics(a)).length === 1, 'an unused new chat stays on its own computer', await mosaics(a));
    await fill(b, '.pane.focused .composer textarea', 'Hello from the new one');
    await enter(b);
    await sleep(3000);
    check((await mosaics(a)).length === 2, 'used, it is on both', await mosaics(a));
    check(!a.errors.length && !b.errors.length, 'no page errors', [a.errors, b.errors]);
    await a.close();
    await b.close();
  });

  for (const [name, w, h, touch, theme] of [SIZES[0], SIZES[5]]) {
    const tag = `${name} ${theme}`;
    await part(`${tag}: the empty lists`, async () => {
      await empty();
      const ws = await wsClient('Empty fixture');
      for (const b of (await ws.rpc('list_bots')).result) await ws.rpc('delete_bot', { id: b.id });
      for (const j of (await ws.rpc('list_jobs')).result) await ws.rpc('delete_job', { id: j.id });
      await ws.rpc('complete_setup');
      const p = await device();
      await p.viewport(w, h, touch);
      await signIn(p, `Empty ${tag}`);
      await p.waitFor(q('.workspace .pane'), 15000);
      await p.theme(theme);
      await sleep(600);
      const side = touch ? '.drawer-layer.open .sidebar' : '.sidebar:not(.drawer)';
      if (touch) await p.eval(`__mod('lib/ui.ts').then((u) => u.setDrawerOpen(true))`), await sleep(500);
      const looks = (s) => p.eval(`(() => { const e = ${q(side)}.querySelector('${s}'), c = getComputedStyle(e), r = document.createRange(); r.selectNodeContents(e); return [c.color, c.fontSize, c.lineHeight, Math.round(r.getClientRects()[0].x)].join(); })()`);
      await p.waitFor(q(`${side} .sb-first`), 8000);
      const chats = await looks('.sb-first');
      for (const [id, words, add] of [
        ['bots', /^A bot is .*, like /, 'New bot'],
        ['channels', /^In a channel .*, like /, 'New channel'],
        ['jobs', /^A scheduled task .*, like /, 'New task'],
        ['notes', /^Notes keep .*, like /, 'New note'],
      ]) {
        await sidebarPick(p, id, touch);
        await p.waitFor(q(`${side} .sb-none`), 8000);
        await sleep(200);
        const got = await p.eval(`(() => { const e = ${q(`${side} .sb-none`)}, b = e.querySelector('button').getBoundingClientRect(); return { words: e.querySelector('p').textContent, add: e.querySelector('button').textContent.trim(), h: Math.round(b.height), under: b.top >= e.querySelector('p').getBoundingClientRect().bottom, count: ${q(side)}.querySelector('.sb-panel-count')?.textContent ?? '' }; })()`);
        check(words.test(got.words) && (got.words.match(/\./g) ?? []).length === 1, `${tag}: empty ${id}: one sentence with an example`, got);
        check(got.add === add && got.under && got.h >= (touch ? 44 : 28), `${tag}: …and the button for the first one under it`, got);
        check(!/\b0\b/.test(got.count), `${tag}: …no count of nothing`, got.count);
        check((await looks('.sb-none p')) === chats, `${tag}: …written like the empty chat list`, [await looks('.sb-none p'), chats]);
        await p.shot(`${SHOTS}/first-empty-${id}-${name}-${theme}.png`);
      }
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  /** Settings on a Tessera in use, each thing by itself. */
  const settings = (name, fn) =>
    part(`Settings: ${name}`, async () => {
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const ws = await wsClient('Settings fixture');
      const p = await device();
      await p.viewport(1440, 900);
      await signIn(p, 'Settings');
      await p.waitFor(q('.workspace .pane'), 15000);
      const open = async (tab, ready) => {
        await p.eval(`__mod('lib/ui.ts').then((m) => { m.setSettingsTab(null); m.openSettings(${JSON.stringify(tab)}); })`);
        await p.waitFor(q(ready), 10000);
        await sleep(300);
      };
      await fn(p, ws, open);
      check(!p.errors.length, `Settings, ${name}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });

  await settings('adding a service', async (p, ws, open) => {
    // It is there once an AI answered, not before.
    await open('providers', '.settings-body .models-connected .setting-head button');
    const before = await services(ws);
    const field = '.settings-body .form-card input[inputmode=url]';
    await p.clickText('.settings-body .models-connected .setting-head button', 'Connect');
    await p.waitFor(q('.settings-body .connect-card-btn'), 6000);
    await p.clickText('.settings-body .connect-card-btn', 'server');
    await p.waitFor(q(field), 6000);
    await fill(p, field, '192.168.1.100:11434');
    await p.click('.settings-body .form-card button[type=submit]');
    await p.waitFor(`/Nothing answers/.test(${q('.settings-body .form-card .form-error')}?.textContent)`, 8000).catch(() => {});
    check((await services(ws)) === before && (await value(p, field)) === '192.168.1.100:11434', 'Models: a service that does not answer is not added, and the form keeps what was typed', [before, await services(ws), await value(p, field)]);
    check(/Nothing answers/.test(await text(p, '.settings-body .form-card .form-error')), 'Models: …and the form says why');
    await fill(p, field, '192.168.1.20:11434');
    await p.click('.settings-body .form-card button[type=submit]');
    await p.waitFor(`!${q('.settings-body .form-card')}`, 8000);
    const names = (await ws.rpc('list_providers')).result.map((x) => x.name);
    check((await services(ws)) === before + 1 && names.some((x) => /^Ollama on 192\.168\.1\.20/.test(x)), 'Models: one that answers is added under the name it gives itself', names);
  });

  await settings('found on the network', async (p, ws, open) => {
    // Somebody already has an AI: what turns up beside it waits, and taking it changes nothing else.
    const uses = async () => JSON.stringify((await ws.rpc('setup_status')).result.default_model);
    const was = await uses();
    await ws.rpc('detect_local_models');
    await open('providers', '.settings-body .models-connected');
    const card = `[...document.querySelectorAll('.settings-body .provider')].find((e) => /^LM Studio on/.test(e.querySelector('.provider-name')?.textContent))`;
    const says = () => p.eval(`(() => { const c = ${card}; return c ? [c.querySelector('.auth-pill').textContent.trim(), ...[...c.querySelectorAll('.provider-actions button')].map((b) => b.textContent.trim())].join(' | ') : ''; })()`);
    await p.waitFor(card, 8000);
    check((await says()) === 'Found on your network | Use | 1 model', 'Models: one that was only found says so and has a button to use it', await says());
    await p.eval(`${card}.scrollIntoView({ block: 'center' })`);
    await p.shot(`${SHOTS}/first-found-settings.png`);
    await p.eval(`[...${card}.querySelectorAll('.provider-actions button')].find((b) => b.textContent.trim() === 'Use').click()`);
    await p.waitFor(`/Ready/.test(${card}.querySelector('.auth-pill').textContent)`, 8000);
    check((await says()) === 'Ready | 1 model' && (await uses()) === was, 'Models: …used, it is like the others, and new chats keep their model', [await says(), was, await uses()]);
  });

  await settings('restarting', async (p, ws, open) => {
    // Nobody hears about a restart who changed nothing.
    await open('connection', '#home-network');
    const again = /starts? (it )?again|restart/i;
    const switched = (on) => p.waitFor(`${q('#home-network [role=switch]')}.getAttribute('aria-checked') === '${on}' && !${q('#home-network [aria-busy=true]')}`, 6000);
    check(!again.test(await text(p, '#home-network')), 'Connection: no talk of a restart before anything changed', await text(p, '#home-network'));
    await p.click('#home-network [role=switch]');
    await switched(true);
    const now = (await ws.rpc('setup_status')).result;
    check(now.lan && !now.restart_needed && !again.test(await text(p, '#home-network')), 'Connection: switched on, it is on, without a restart', [now, await text(p, '#home-network')]);
    await p.click('#home-network [role=switch]');
    await switched(false);
    check(!(await ws.rpc('setup_status')).result.lan, 'Connection: …and off at once too');
    // A server from before that: only a person can start it again here.
    await mock('/__mock/started-at?fixed=1');
    await open('connection', '#home-network');
    await sleep(500);
    await p.click('#home-network [role=switch]');
    await switched(true);
    check(/when Tessera starts again/.test(await text(p, '#home-network')) && /Stop Tessera and start it again/.test(await text(p, '#home-network')), 'Connection: an older server says what is left to do', await text(p, '#home-network'));
    await p.shot(`${SHOTS}/first-restart.png`);
    await p.click('#home-network [role=switch]');
    await switched(false);
    const off = async () => (await p.eval(`${q('#home-network [role=switch]')}.getAttribute('aria-checked')`)) === 'false' && !(await shown(p, '#home-network .setting-answer'));
    check(await off(), 'Connection: changed back, there is nothing to restart for', await text(p, '#home-network'));
    // Another port given at the start is not the person's change either.
    await mock('/__mock/started-at?bind=127.0.0.1:9001');
    await open('connection', '#home-network');
    await sleep(500);
    check((await ws.rpc('setup_status')).result.restart_needed && !again.test(await text(p, '#home-network')) && (await off()), 'Connection: a port given at the start is no reason to talk of a restart', await text(p, '#home-network'));
  });

  await settings('letting another device in', async (p, ws, open) => {
    const add = async () => {
      await open('devices', '.dev-add-btn');
      await p.click('.dev-add-btn');
      await p.clickText('.menu-item', 'Connect an app');
      await p.waitFor(q('.dev-add .code-big'), 8000);
      await sleep(300);
    };
    await add();
    const square = () => p.eval(`(() => { const s = [...document.querySelectorAll('.dev-add .qr-card svg')]; return s.length === 1 ? s[0].getAttribute('aria-label') + s[0].innerHTML.length : s.length; })()`);
    const pairing = await square();
    check(/^Pairing/.test(pairing), 'Devices: one square code to scan', pairing);
    await p.clickText('.dev-add .pair-app button', 'No app on it yet?');
    await p.waitFor(`/^Download/.test(${q('.dev-add .qr-card svg')}?.getAttribute('aria-label'))`, 6000);
    check(/^Download/.test(await square()) && /github\.com\/.+\/releases\/latest/.test(await text(p, '.dev-add .pair-get')) && !(await shown(p, '.dev-add .code-big')), 'Devices: …which a press swaps for the app’s download, and what to do with it', [await square(), await text(p, '.dev-add')]);
    await p.shot(`${SHOTS}/first-pair-app.png`);
    await p.clickText('.dev-add .pair-get button', 'It is installed');
    await p.waitFor(`/^Pairing/.test(${q('.dev-add .qr-card svg')}?.getAttribute('aria-label'))`, 6000);
    check((await square()) === pairing, 'Devices: …and back', await square());
    check((await p.eval(`${q('.dev-add .pair-key')}?.open`)) === false, 'Devices: the server key is one step deeper');
    await p.shot(`${SHOTS}/first-pair-panel.png`);
    // The code was used: it is gone, and the card says who came.
    await ws.rpc('mock_devices', { add: [{ id: 'dev_new_phone', name: 'Ann’s phone', client: 'app' }] });
    await p.waitFor(q('.pair-joined'), 6000);
    check(/Ann’s phone connected/.test(await text(p, '.pair-joined')) && !(await shown(p, '.dev-add .code-big')) && !(await shown(p, '.dev-add .pair-expires')), 'Devices: once the code was used, it says who is connected, without code or countdown', await text(p, '.dev-add'));
    await p.shot(`${SHOTS}/first-pair-joined.png`);
    await p.clickText('.pair-joined button', 'Done');
    check(!(await shown(p, '.dev-add')), 'Devices: Done closes it');
    // Whatever name it gave itself: nobody comes in unseen.
    await add();
    await ws.rpc('mock_devices', { add: [{ id: 'dev_like_terminal', name: 'Terminal (this machine)', client: 'terminal' }] });
    await p.waitFor(q('.pair-joined'), 6000).catch(() => {});
    check(/^Terminal \(this machine\) connected/.test(await text(p, '.pair-joined')) && !(await shown(p, '.dev-add .code-big')), 'Devices: a device that calls itself the terminal is announced like any other', await text(p, '.dev-add'));
    // A computer nobody else can reach: no code that leads nowhere, and one press to change that.
    const shut = async () => {
      await open('devices', '.dev-add-btn');
      await p.click('.dev-add-btn');
      await p.clickText('.menu-item', 'Connect an app');
      await p.waitFor(q('.pair-shut'), 8000);
    };
    await ws.rpc('set_remote_access', { urls: [] });
    await shut();
    check(!(await shown(p, '.dev-add .code-big')) && !(await shown(p, '.dev-add .pair-qr')), 'Devices: while only this computer gets in, there is no code', await text(p, '.dev-add'));
    await p.shot(`${SHOTS}/first-pair-shut.png`);
    await p.clickText('.pair-shut button', 'Let other devices in');
    await p.waitFor(`${q('.dev-add .code-big')} && ${q('.dev-add .pair-qr svg')}`, 8000);
    check((await ws.rpc('setup_status')).result.lan, 'Devices: one press lets them in, and the code is there');
    // A server that only moves when it starts again: said once, and the code comes by itself afterwards.
    await ws.rpc('set_server_bind', { bind: '127.0.0.1:7878' });
    await mock('/__mock/started-at?fixed=1');
    await shut();
    await p.clickText('.pair-shut button', 'Let other devices in');
    await p.waitFor(`/Stop Tessera and start it again, then come back here/.test(${q('.pair-shut')}?.textContent)`, 6000);
    check(!(await shown(p, '.dev-add .code-big')) && !(await shown(p, '.pair-shut button')), 'Devices: an older server has to be started again, and there is still no code', await text(p, '.dev-add'));
    await mock('/__mock/started-at');
    await mock('/__mock/drop');
    await p.waitFor(q('.dev-add .code-big'), 15000);
    check(true, 'Devices: started again, the code is there without another press');
  });

  await settings('help', async (p, ws, open) => {
    // Only what there is to do.
    await open('help', '.help-guides');
    const rows = await texts(p, '.settings-body .setting-title');
    check(rows.includes('Take the tour') && !rows.includes('Set up Tessera') && !rows.includes('Connect an AI') && !rows.includes('Hints'), 'Help: nothing to set up, nothing to bring back', rows);
    await p.eval(`__mod('lib/prefs.ts').then((m) => m.dismissHint('first-suite'))`);
    await open('help', '.help-guides');
    await p.clickText('.settings-body button', 'Show hints again');
    await sleep(300);
    check((await texts(p, '.settings-body button')).includes('They show again') && !(await shown(p, '.tour-card')), 'Help: hints come back without starting anything', await texts(p, '.settings-body button'));
  });
  finish();
});
