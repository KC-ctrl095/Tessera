// Linking a ChatGPT subscription, as somebody does it who has never heard of any of this.
//  · a browser on Tessera's own computer: OpenAI's page opens by itself in one press, comes back, straight into the chat
//  · a browser elsewhere: a code to read, copy and type in; it runs out where it stands, a new one is one press
//  · the apps: the phone or computer waits for the way back itself; no port, no browser, an app its phone had ended: a code
//  · everything that can go wrong is said where it was begun, with the way on beside it, and nothing waits forever
//  · closing it ends it, another device's attempt takes over in silence, a page loaded again goes on with it
//  · signed in again although one is signed in; a sign-in that ended is renewed in the chat, whose question goes out again once
//  · an older server still gives a code
// Every state at six sizes, dark and light. Run one part: PARTS='on this computer' node signin-chatgpt.mjs
import net from 'node:net';
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const SIZES = [
  ['cover', 344, 882, true],
  ['phone', 412, 915, true],
  ['fold', 693, 769, true],
  ['fold-wide', 769, 693, true],
  ['tablet', 1316, 822, true],
  ['desktop', 1440, 900, false],
];
const box = '.signin-chatgpt';
const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
const text = (p, s) => p.eval(`${q(s)}?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`);
const buttons = (p) => p.eval(`[...document.querySelectorAll('${box} button:not(.icon-btn)')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()).join(' | ')`);
const main = (p) => p.eval(`[...document.querySelectorAll('${box} .btn-primary')].map((e) => e.textContent.trim()).join(' | ')`);
const press = async (p, touch, s, words = '') => {
  await back(p);
  const at = `[...document.querySelectorAll(${JSON.stringify(s)})].find((e) => e.getClientRects().length && !e.disabled && e.textContent.includes(${JSON.stringify(words)}))`;
  await p.waitFor(at, 8000);
  const [x, y] = await p.eval(`(() => { const e = ${at}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await (touch ? p.tap(x, y) : p.mouse(x, y));
};
const says = (p, words, ms = 8000) => p.waitFor(`${q(box)}?.innerText.replace(/\\s+/g, ' ').includes(${JSON.stringify(words)})`, ms).then(() => true, () => false);
/** Nothing runs over its place, nothing a thumb can't hit. */
const fits = (p, touch) => p.eval(`(() => {
  const b = ${q(box)}; if (!b) return 'not there';
  const wide = [b, ...b.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 1 || r.left < -1); });
  const small = ${touch} ? [...b.querySelectorAll('button')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().height < 43.5) : [];
  const cut = [...b.querySelectorAll('button, .code-big')].filter((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().width > e.getBoundingClientRect().width + 1; });
  return document.documentElement.scrollWidth > innerWidth + 1 || wide.length || small.length || cut.length ? [wide, small, cut].map((l) => l.map((e) => e.className + ':' + e.textContent.slice(0, 20))) : '';
})()`);
/** Back from OpenAI's page to this one, as a person does it (a page behind another one draws nothing). */
const back = (p) => p.send('Page.bringToFront');
const going = async () => (await mock('/__mock/sign-in')).going;
const asked = async () => (await mock('/__mock/sign-in')).asked;

/** The page under a name that isn't this computer's own: Tessera runs elsewhere. */
const target = new URL(APP);
let elsewhere = '';
const relay = net.createServer((from) => {
  const to = net.connect(Number(target.port), target.hostname);
  from.pipe(to).pipe(from);
  from.on('error', () => to.destroy());
  to.on('error', () => from.destroy());
});

/** The apps' own part, played: what src-tauri/src/signin.rs answers. */
const APPSIDE = (token, how) => `(() => {
  const callbacks = {}, listeners = {}, calls = new Map();
  let id = 0, rid = 0, ws, epoch = 0;
  const how = window.__how = Object.assign(${JSON.stringify(how)}, JSON.parse(sessionStorage.getItem('how') || '{}'));
  window.__did = [];
  const emit = (event, payload) => (listeners[event] || []).forEach((n) => callbacks[n]?.({ event, id: 1, payload }));
  const status = (state) => emit('tessera://status', { state, serverId: 'srv_mock', endpoint: location.origin, error: null, encrypted: true, epoch: state === 'connected' ? epoch : null });
  const connect = () => {
    ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)}));
    ws.onopen = () => { epoch++; status('connected'); };
    ws.onmessage = (e) => { const m = JSON.parse(e.data), c = calls.get(m.id); if (m.event) emit('tessera://event', m.event); else if (c) { calls.delete(m.id); m.error ? c.reject(m.error) : c.resolve(m.result ?? null); } };
    ws.onclose = () => { for (const c of calls.values()) c.reject({ code: 'internal', reason: 'connection', message: 'connection lost' }); calls.clear(); status('offline'); setTimeout(connect, 300); };
  };
  const rpc = (method, params) => new Promise((resolve, reject) => { if (ws?.readyState !== 1) return reject({ code: 'internal', reason: 'connection', message: 'not connected' }); calls.set(++rid, { resolve, reject }); ws.send(JSON.stringify({ id: rid, method, params })); });
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, transformCallback(cb) { callbacks[++id] = cb; return id; }, unregisterCallback() {}, async invoke(cmd, args = {}) {
    if (/^sign_in|opener/.test(cmd)) window.__did.push([cmd, args.id ?? args.provider ?? args.url]);
    switch (cmd) {
      case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
      case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Phone' }], active: 'srv_mock' };
      case 'server_connect': if (!ws) connect(); return null;
      case 'rpc': return rpc(args.request.method, args.request.params);
      case 'sign_in_open': {
        if (how.taken) return null;
        const signIn = await rpc('start_sign_in', { provider: args.provider, way: 'browser', port: 1455 });
        how.waits = signIn.id;
        return { signIn, opened: !how.noBrowser };
      }
      case 'sign_in_page': return how.waits === args.id && !how.noBrowser;
      case 'sign_in_code_page': return !how.noBrowser;
      case 'sign_in_waits': return how.waits === args.id;
      case 'sign_in_stop': how.waits = null; return null;
      case 'plugin:opener|open_url': case 'plugin:event|unlisten': case 'servers_save': case 'app_resumed': case 'server_disconnect': case 'notifications_seen': case 'notifications_take_opened': case 'messages_unsent': return null;
      default: throw 'command ' + cmd + ' not found';
    }
  } };
})()`;

const parts = process.env.PARTS;
async function part(name, fn) {
  if (parts && !name.includes(parts)) return;
  console.log(`— ${name}`);
  try {
    await fn();
  } catch (e) {
    check(false, `${name}: gets to its end`, String(e.message).slice(0, 300));
  }
}

const empty = async () => {
  await mock('/__mock/reset?fresh=1&unconfigured=1');
  await mock('/__mock/mosaics/reset');
  await mock('/__mock/sign-in?hold=1');
};
/** The first run, let in, with nothing connected. */
async function first(w, h, touch, { at = APP, app = null } = {}) {
  const p = await device();
  await p.viewport(w, h, touch);
  await p.goto(at, 500);
  await p.eval(`fetch('/api/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:'123456',device_name:'Spare'})}).then(r=>r.json()).then(j=>localStorage.setItem('tessera.token', JSON.stringify(j.token)))`);
  if (app) {
    const token = await p.eval(`JSON.parse(localStorage.getItem('tessera.token'))`);
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: APPSIDE(token, app) });
  }
  await p.goto(at, 800);
  await p.waitFor(q('.setup-wizard'), 60000);
  await p.eval(`document.fonts.ready.then(() => 1)`);
  return p;
}
const inChat = (p) => p.waitFor(`!${q('.setup-wizard')} && ${q('.workspace .pane .composer')}`, 9000).then(() => true, () => false);
const tabs = async (p) => {
  const { targetInfos } = await p.conn.send('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page' && t.browserContextId === p.contextId && t.targetId !== p.targetId).map((t) => t.url);
};

run(async () => {
  await new Promise((r) => relay.listen(0, '127.0.0.2', r));
  elsewhere = `http://127.0.0.2:${relay.address().port}/`;
  /** One picture per state, dark and light, and that everything has its room. */
  const pictures = async (p, size, touch, state) => {
    await back(p);
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      await sleep(180);
      await p.shot(`${SHOTS}/signin-chatgpt-${state}-${size}-${theme}.png`);
    }
    const wrong = await fits(p, touch);
    check(!wrong, `${size}, ${state}: all of it has its room, and a thumb hits it`, wrong);
  };

  for (const [size, w, h, touch] of SIZES) {
    await part(`${size}: Tessera runs elsewhere, a code`, async () => {
      await empty();
      const p = await first(w, h, touch, { at: elsewhere });
      await press(p, touch, '.ai-chatgpt .btn', 'Sign in');
      await p.waitFor(q(`${box} .code-big`), 8000);
      await sleep(250);
      check(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(await text(p, `${box} .code-big`)) && (await main(p)) === 'Open sign-in page' && / · 15 min left$|15 min left Open/.test(await text(p, box)), `${size}: the code, how long it is good, and the page it goes into`, await text(p, box));
      await pictures(p, size, touch, 'code');
      await press(p, touch, `${box} .btn`, 'Open sign-in page');
      check((await says(p, 'Copied. Paste it there') || await says(p, 'Waiting for you to enter it', 100)) && (await tabs(p)).some((u) => u.endsWith('/codex/device')), `${size}: the page opens beside it, the code stays`, await tabs(p));
      await press(p, touch, `${box} .link-btn`, 'doesn’t take the code');
      check(await says(p, 'open Settings, then Security, and turn on device code login'), `${size}: codes switched off for the account: the place to turn them on is named`);
      await pictures(p, size, touch, 'code-help');
      await press(p, touch, `${box} .link-btn`, 'Sign in without a code');
      check(await says(p, 'It ends on a page that doesn’t load'), `${size}: and there is a way without one`);
      await pictures(p, size, touch, 'paste');
      await press(p, touch, `${box} .link-btn`, 'Use a code instead');
      await p.waitFor(q(`${box} .code-big`), 8000);
      const before = await text(p, `${box} .code-big`);
      await mock('/__mock/sign-in?state=failed&why=expired');
      check(await says(p, 'This code ran out.') && (await main(p)) === 'New code', `${size}: a code that ran out says so where it stood`, await text(p, box));
      await pictures(p, size, touch, 'code-over');
      await press(p, touch, `${box} .btn`, 'New code');
      await p.waitFor(q(`${box} .code-big`), 8000);
      check((await text(p, `${box} .code-big`)) !== before, `${size}: one press, a new one`);
      await mock('/__mock/sign-in?state=signed_in&plan=plus');
      check(await says(p, 'Signed in · Plus'), `${size}: signed in, with the plan`, await text(p, box));
      check(await inChat(p), `${size}: and it goes on by itself, straight into the chat`);
      check(!p.errors.length, `${size}: no page errors`, p.errors);
      await p.close();
    });

    await part(`${size}: on this computer, the browser`, async () => {
      await empty();
      const p = await first(w, h, touch);
      await press(p, touch, '.ai-chatgpt .btn', 'Sign in');
      check(await says(p, 'Waiting for you to finish in the browser'), `${size}: one press, and OpenAI's page is open`, await text(p, box));
      check((await tabs(p)).some((u) => u.includes('/oauth/authorize?state=')) && (await asked()).at(-1).here === true, `${size}: in a tab of its own, and the server waits for it`, [await tabs(p), await asked()]);
      check((await buttons(p)) === 'Open sign-in page | Use a code instead' && (await text(p, '.ai-chatgpt .ai-head .btn')) === 'Close', `${size}: what helps when it doesn't go on by itself`, await buttons(p));
      await pictures(p, size, touch, 'browser');
      await mock('/__mock/sign-in?state=finishing');
      check(await says(p, 'Signing you in'), `${size}: back from the page`);
      await pictures(p, size, touch, 'finishing');
      await mock('/__mock/sign-in?state=failed&why=no_access');
      check(await says(p, 'This ChatGPT account can\'t be used here.') && (await buttons(p)).startsWith('Try again'), `${size}: an account without access hears why, and can try another`, await text(p, box));
      await pictures(p, size, touch, 'no-access');
      await press(p, touch, `${box} .btn`, 'Try again');
      await says(p, 'Waiting for you to finish in the browser');
      await mock('/__mock/sign-in?state=signed_in&plan=pro');
      check(await says(p, 'Signed in · Pro') && !(await p.eval(`document.querySelectorAll('.ai-chatgpt button').length`)), `${size}: signed in, and nothing there looks like something is still to do`);
      await back(p);
      await p.shot(`${SHOTS}/signin-chatgpt-done-${size}-light.png`);
      check(await inChat(p), `${size}: straight into the chat`);
      check(!p.errors.length, `${size}: no page errors`, p.errors);
      await p.close();
    });
  }

  await part('on this computer, everything that goes wrong', async () => {
    await empty();
    const p = await first(1440, 900, false);
    const open = () => press(p, false, '.ai-chatgpt .btn', 'Sign in');
    await open();
    for (const [why, words, next] of [
      ['cancelled', 'The sign-in was cancelled on OpenAI\'s page.', 'Try again | Use a code instead'],
      ['expired', 'The sign-in took too long.', 'Try again | Use a code instead'],
      ['refused', 'OpenAI didn\'t accept the sign-in.', 'Try again | Use a code instead'],
      ['no_plan', 'It takes Plus or a higher plan.', 'Try again'],
      ['offline', 'Is the computer running Tessera online?', 'Try again | Use a code instead'],
    ]) {
      await says(p, 'Waiting for you');
      await mock(`/__mock/sign-in?state=failed&why=${why}`);
      check(await says(p, words), `${why}: said here, in a sentence`, await text(p, box));
      check((await buttons(p)) === next, `${why}: with the way on beside it`, await buttons(p));
      if (why !== 'offline') await press(p, false, `${box} .btn`, 'Try again');
    }
    // OpenAI gives out no codes: the browser again, where something can come back; no address by hand here.
    await mock('/__mock/sign-in?next=no_codes');
    await press(p, false, `${box} .link-btn`, 'Use a code instead');
    check(await says(p, 'OpenAI gives out no codes right now.') && (await buttons(p)) === 'Try again | Sign in without a code', 'no codes: said, and there is another way', await text(p, box));
    await back(p);
    await p.shot(`${SHOTS}/signin-chatgpt-no-codes-desktop-dark.png`);
    await press(p, false, `${box} .link-btn`, 'Sign in without a code');
    check(await says(p, 'Waiting for you to finish in the browser') && !(await p.eval(`!!${q('.signin-paste')}`)), 'on this computer that is the page itself, never an address to copy');
    await p.close();
  });

  await part('elsewhere, the address by hand', async () => {
    await empty();
    const p = await first(1440, 900, false, { at: elsewhere });
    await press(p, false, '.ai-chatgpt .btn', 'Sign in');
    await press(p, false, `${box} .link-btn`, 'doesn’t take the code');
    // The address by hand: one of another sign-in changes nothing.
    await press(p, false, `${box} .link-btn`, 'Sign in without a code');
    await p.waitFor(q('.signin-paste input'), 5000);
    await p.click('.signin-paste input');
    await p.type('http://127.0.0.1:1455/auth/callback?code=c&state=somebody-elses');
    await p.key('Enter', 'Enter', 0, 13);
    check(await says(p, 'That address belongs to another sign-in.') && (await going())[0]?.s.state === 'waiting', 'an address that isn\'t this one\'s is turned away, and it goes on waiting', await text(p, box));
    await back(p);
    await p.shot(`${SHOTS}/signin-chatgpt-paste-wrong-desktop-dark.png`);
    const state = (await going())[0].state;
    await p.eval(`(() => { const e = ${q('.signin-paste input')}; e.focus(); e.select(); })()`);
    await p.type(`http://127.0.0.1:1455/auth/callback?code=c&state=${state}`);
    await press(p, false, '.signin-paste button', 'Sign in');
    check(await says(p, 'Signed in') && await inChat(p), 'the right one signs in');
    await p.close();
  });

  await part('on this computer, closing, taking over, loading again', async () => {
    await empty();
    const p = await first(1440, 900, false);
    await press(p, false, '.ai-chatgpt .btn', 'Sign in');
    await says(p, 'Waiting for you');
    await press(p, false, '.ai-chatgpt .btn', 'Close');
    await p.waitFor(`!${q(box)}`, 4000);
    await sleep(2000);
    check(!(await going()).length, 'closing it ends it on the server');
    await press(p, false, '.ai-chatgpt .btn', 'Sign in');
    await says(p, 'Waiting for you');
    const id = (await going())[0].s.id;
    await back(p);
    await p.reload(1200);
    check(await says(p, 'Waiting for you', 15000) && (await going())[0].s.id === id && (await asked()).length === 2, 'a page loaded again goes on with the same one, by itself', await text(p, box));
    // Another device begins one: this one stands aside, without an error.
    const ws = await wsClient('Another device');
    await ws.rpc('start_sign_in', { provider: 'openai-codex', way: 'code' });
    check(await says(p, 'Continued on another device.'), 'begun elsewhere: said, and nothing more', await text(p, box));
    check(!(await p.eval(`!!${q(`${box} .signin-bad`)}`)), 'as news, not as a fault');
    await back(p);
    await p.shot(`${SHOTS}/signin-chatgpt-elsewhere-desktop-dark.png`);
    check(!(await p.eval(`document.querySelectorAll('.toast').length`)), 'no message on top of it');
    await press(p, false, `${box} .btn`, 'Try again');
    await says(p, 'Waiting for you');
    await mock('/__mock/sign-in?state=forget');
    check(await says(p, 'Tessera restarted. Try again.'), 'a server that knows nothing of it any more', await text(p, box));
    // The port is taken on the server: a code, without a word about ports.
    await mock('/__mock/sign-in?taken=1');
    await press(p, false, `${box} .btn`, 'Try again');
    check(await p.waitFor(q(`${box} .code-big`), 8000).then(() => true, () => false), 'no port is free there: a code', await text(p, box));
    // A connection that comes and goes: it waits on, and hears the end afterwards.
    await mock('/__mock/drop');
    await sleep(300);
    await mock('/__mock/sign-in?state=signed_in');
    check(await says(p, 'Signed in', 15000) && await inChat(p), 'the connection went for a moment: nothing is lost');
    ws.close();
    await p.close();
  });

  await part('the browser opens no page by itself', async () => {
    await empty();
    const p = await first(412, 915, true);
    await p.eval(`window.open = (o => (...a) => window.__let ? o(...a) : null)(window.open.bind(window))`);
    await press(p, true, '.ai-chatgpt .btn', 'Sign in');
    await p.waitFor(`${q(`${box} .btn-primary`)}?.textContent === 'Open sign-in page'`, 8000);
    check(!/Waiting for you/.test(await text(p, box)), 'a blocked page: the button is what comes next, and nothing claims that it is open', await text(p, box));
    await back(p);
    await p.shot(`${SHOTS}/signin-chatgpt-blocked-phone-dark.png`);
    await p.eval(`window.__let = true`);
    await press(p, true, `${box} .btn`, 'Open sign-in page');
    check(await says(p, 'Waiting for you to finish in the browser'), 'pressed, it is open');
    await p.close();
  });

  await part('the apps', async () => {
    await empty();
    let p = await first(412, 915, true, { app: {} });
    await press(p, true, '.ai-chatgpt .btn', 'Sign in');
    check(await says(p, 'Waiting for you to finish in the browser') && !(await tabs(p)).length, 'the app opens the person\'s own browser and waits itself', await text(p, box));
    // Its phone ends the app behind the browser: it goes on with a code, for the same attempt.
    const id = (await going())[0].s.id;
    await back(p);
    await p.reload(1500);
    await p.waitFor(q(`${box} .code-big`), 20000).catch(() => {});
    check((await going())[0].s.id === id && !!(await text(p, `${box} .code-big`)), 'an app its phone had ended: the same sign-in goes on, with a code', await text(p, box));
    await mock('/__mock/sign-in?state=signed_in');
    check(await says(p, 'Signed in') && await inChat(p), 'and ends well');
    await p.close();

    for (const [app, name] of [[{ taken: true }, 'both ports are taken'], [{ noBrowser: true }, 'a device without a browser']]) {
      await empty();
      p = await first(1440, 900, false, { app });
      await press(p, false, '.ai-chatgpt .btn', 'Sign in');
      check(await p.waitFor(q(`${box} .code-big`), 8000).then(() => true, () => false), `${name}: a code, and no dead end`, await text(p, box));
      await press(p, false, `${box} .btn`, 'Open sign-in page');
      await sleep(300);
      const did = await p.eval('window.__did');
      check(did.some(([cmd, what]) => cmd === 'sign_in_code_page' && /\/codex\/device$/.test(what)) && !did.some(([cmd]) => /opener/.test(cmd)), `${name}: its page is opened by the app's own part, which opens only OpenAI's`, did);
      await p.close();
    }
  });

  await part('Settings, signed in and again', async () => {
    await empty();
    const p = await first(1440, 900, false);
    await press(p, false, '.setup-later');
    const settings = async () => {
      await p.eval(`__mod('lib/ui.ts').then(m => { m.setDrawerOpen?.(false); m.openSettings('models'); })`);
      await p.waitFor(q('.connect-grid'), 20000);
      await sleep(300);
    };
    await settings();
    await press(p, false, '.connect-card-btn', 'Sign in with ChatGPT');
    check(await says(p, 'Waiting for you'), 'Settings: it opens under its line', await text(p, box));
    await pictures(p, 'desktop', false, 'settings');
    await mock('/__mock/sign-in?state=signed_in&plan=team&same_as=ChatGPT%20(Work)');
    check(await says(p, 'Signed in · Team'), 'signed in there');
    await p.waitFor(`!${q(box)}`, 5000);
    check(await p.eval(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('same ChatGPT account as “ChatGPT (Work)”'))`), 'the same account under another name: said once');
    // Its sign-in ended meanwhile: a chat uses the account, so it is there and wants one.
    const ws = await wsClient('Elsewhere');
    await ws.rpc('create_session', { cwd: null, model: { provider: 'openai-codex', model: 'gpt-6' }, title: 'Dinner on Friday' });
    await mock('/__mock/sign-in?out=1');
    await press(p, false, '.card.provider .provider-actions .btn', 'Sign in');
    await says(p, 'Waiting for you');
    await pictures(p, 'desktop', false, 'card');
    // Signed in elsewhere before this one is through: its own end still closes it.
    await ws.rpc('complete_oauth', { provider: 'openai-codex', input: 'code' });
    await sleep(500);
    check(await p.eval(`!!${q(box)}`), 'signed in already: this one goes on until it is through');
    await mock('/__mock/sign-in?state=signed_in');
    check(await p.waitFor(`!${q(box)}`, 6000).then(() => true, () => false), 'signing in again while signed in ends as well');
    ws.close();
    await p.close();
  });

  for (const [size, w, h, touch] of SIZES) {
    await part(`${size}: a chat whose sign-in ended`, async () => {
      await mock('/__mock/reset');
      await mock('/__mock/sign-in?hold=1');
      const ws = await wsClient('Fixture');
      await ws.rpc('complete_oauth', { provider: 'openai-codex', input: 'code' });
      const chat = (await ws.rpc('create_session', { cwd: null, model: { provider: 'openai-codex', model: 'gpt-6' }, title: 'Dinner on Friday' })).result.id;
      const p = await device();
      await p.viewport(w, h, touch);
      await signIn(p, `Ended ${size}`);
      await mock('/__mock/sign-in?out=1');
      await p.eval(`__mod('lib/workspace.ts').then((w) => w.openSession('${chat}', { pane: w.workspace.focused() }))`);
      await ws.rpc('send', { session_id: chat, content: [{ type: 'text', text: 'What goes with salmon?' }] });
      await p.waitFor(q('.turn-help .btn'), 12000);
      const words = await text(p, '.failed');
      check(/^Your ChatGPT sign-in ended\./.test(words) && /Sign in/.test(await text(p, '.turn-help')) && !/Try again/.test(await text(p, '.turn-help')), `${size}: the chat says that it ended, and Sign in is right there`, [words, await text(p, '.turn-help')]);
      await press(p, touch, '.turn-help .btn', 'Sign in');
      check(await says(p, 'Waiting for you'), `${size}: it opens in place`, await text(p, box));
      await sleep(400);
      check((await buttons(p)) === 'Open sign-in page | Use a code instead' && (await text(p, '.turn-help')) === 'Close', `${size}: nothing else is offered meanwhile but a way out`, [await buttons(p), await text(p, '.turn-help')]);
      await pictures(p, size, touch, 'chat');
      const users = async () => (await ws.rpc('get_session', { session_id: chat })).result.entries;
      await mock('/__mock/sign-in?state=signed_in');
      check(await p.waitFor(`!${q('.turn-signin')} && !${q('.failed')}`, 15000).then(() => true, () => false), `${size}: signed in, the question goes out again by itself`);
      await sleep(1500);
      const entries = await users();
      check(entries.filter((e) => e.kind === 'user').length === 1 && entries.some((e) => e.kind === 'assistant'), `${size}: once, and it is answered`, entries.map((e) => e.kind));
      check(!p.errors.length, `${size}: no page errors`, p.errors);
      ws.close();
      await p.close();
    });
  }

  await part('on this computer, a server from before', async () => {
    await empty();
    await mock('/__mock/sign-in?legacy=1');
    const p = await first(412, 915, true);
    await press(p, true, '.ai-chatgpt .btn', 'Sign in');
    await p.waitFor(q(`${box} .code-big`), 8000);
    check((await main(p)) === 'Open sign-in page', 'an older server gives a code, and that still works', await text(p, box));
    check(await inChat(p) || await p.waitFor(`!${q('.setup-wizard')}`, 12000).then(() => true, () => false), 'and it goes on by itself');
    await p.close();
  });

  relay.close();
  await finish();
});
