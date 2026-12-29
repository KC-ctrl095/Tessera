// Android's Share menu: what another app shared waits in the phone (here a synthetic ShareTarget.kt), comes up
// as a list of the chats, and one tap puts it into that chat's composer. Nothing is ever sent by itself.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, sleep, wsClient } from './cdp.mjs';

const SIZES = [['cover', 344, 882], ['phone', 412, 915], ['fold', 693, 769], ['fold-wide', 769, 693], ['tablet', 1316, 822]];

/** The app's shell on a phone. `late`: the server only answers after `__online()`. */
function shell(token, late) {
  return `(() => {
    const callbacks = {}, listeners = {}, pending = new Map(); let id = 0, rid = 0, epoch = 0, online = ${!late}, asked = false, ws = null;
    const emit = (event, payload) => (listeners[event] || []).forEach((id) => callbacks[id]?.({ event, id: 1, payload }));
    const connect = () => {
      const mine = ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)}));
      mine.onopen = () => emit('tessera://status', { state: 'connected', serverId: 'srv_mock', endpoint: location.origin, error: null, encrypted: true, epoch: ++epoch });
      mine.onmessage = (e) => {
        const m = JSON.parse(e.data), p = pending.get(m.id);
        if (m.event) emit('tessera://event', m.event);
        else if (p) { pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result ?? null); }
      };
    };
    window.__online = () => { online = true; if (asked && !ws) connect(); };
    window.__offline = () => {
      online = false; ws?.close(); ws = null;
      for (const p of pending.values()) p.reject({ code: 'transport', message: 'No connection' });
      pending.clear();
      emit('tessera://status', { state: 'offline', serverId: 'srv_mock', endpoint: null, error: 'No connection', encrypted: false, epoch: null });
    };
    // The phone hands a share out once, each file once and in pieces, and nothing while it is locked.
    const phone = window.__phone = { waiting: null, takes: 0, read: [], dropped: [], locked: false, delay: 0, sent: [] };
    const taken = {}; let hint, shares = 0;
    window.__share = (share) => {
      phone.waiting = { id: ++shares, text: '', textCut: false, filesCut: false, refused: [], ...share, files: (share.files ?? []).map((f) => ({ size: f.bytes?.length ?? 0, ...f })) };
      hint?.onmessage({ ignored: 'Only what share_take returns counts.' });
      return shares;
    };
    window.__unlock = () => { phone.locked = false; hint?.onmessage({}); };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, transformCallback(cb) { callbacks[++id] = cb; return id; }, unregisterCallback() {}, async invoke(cmd, args = {}) {
      switch (cmd) {
        case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
        case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Share test' }], active: 'srv_mock' };
        case 'server_connect': asked = true; if (online && !ws) connect(); return null;
        case 'rpc': {
          const { method, params } = args.request;
          if (method === 'send' || method === 'create_session') phone.sent.push(method);
          if (!ws) throw { code: 'transport', message: 'No connection' };
          return new Promise((resolve, reject) => { pending.set(++rid, { resolve, reject }); ws.send(JSON.stringify({ id: rid, method, params })); });
        }
        case 'share_watch': hint = args.events; return null;
        case 'share_take': {
          phone.takes++;
          if (phone.locked || document.hidden || !phone.waiting) return null;
          const share = taken[phone.waiting.id] = phone.waiting; phone.waiting = null;
          return { ...share, files: share.files.map(({ name, type, size }) => ({ name, type, size })) };
        }
        case 'share_read': {
          if (phone.delay) await new Promise((r) => setTimeout(r, phone.delay));
          const file = taken[args.share]?.files[args.file];
          if (!file || file.fail) throw file?.fail ?? 'unreadable';
          const from = file.at ?? 0, piece = file.bytes.slice(from, from + 65536);
          file.at = from + piece.length; phone.read.push(args.share + ':' + args.file);
          return piece.buffer;
        }
        case 'share_drop': phone.dropped.push(args.share); delete taken[args.share]; return null;
        case 'assistant_watch': case 'plugin:event|unlisten': case 'servers_save': case 'app_resumed': case 'server_disconnect': case 'notifications_get': case 'notifications_seen': case 'notifications_take_opened': return null;
        case 'assistant_take_pending': return { pending: false, listen: false };
        default: throw 'command ' + cmd + ' not found';
      }
    } };
    // Invented things to share: a screenshot, photos, documents.
    const draw = (w, h, type, paint) => new Promise((done) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h; paint(c.getContext('2d'));
      c.toBlob(async (b) => done(new Uint8Array(await b.arrayBuffer())), type, 0.9);
    });
    const words = (x, size, text, at, colour = '#1d2329', weight = 400) => { x.fillStyle = colour; x.font = weight + ' ' + size + 'px Inter, Roboto, sans-serif'; x.fillText(text, ...at); };
    window.__things = {
      screenshot: async () => ({ name: 'Screenshot_20260101_120000.png', type: 'image/png', bytes: await draw(720, 1560, 'image/png', (x) => {
        x.fillStyle = '#f4f6f4'; x.fillRect(0, 0, 720, 1560);
        words(x, 26, '18:12', [40, 52]); words(x, 54, 'Ridge loop', [40, 160], '#1d2329', 600); words(x, 30, '14.2 km · 4 h 35 min', [40, 212], '#5d6870');
        const g = x.createLinearGradient(0, 260, 0, 820); g.addColorStop(0, '#cfe3d4'); g.addColorStop(1, '#9cc3a8'); x.fillStyle = g; x.fillRect(0, 260, 720, 560);
        x.strokeStyle = '#d2562f'; x.lineWidth = 12; x.lineJoin = 'round'; x.beginPath(); [[120, 720], [190, 560], [310, 600], [380, 420], [540, 380], [610, 540], [480, 660], [120, 720]].forEach((q, i) => (i ? x.lineTo(...q) : x.moveTo(...q))); x.stroke();
        [['Start', 'Car park at the mill'], ['Climb', '640 m'], ['Water', 'Two springs, km 5 and km 9'], ['Weather', 'Dry until 16:00'], ['Bus back', '17:48 from the bridge']].forEach(([a, b], i) => { words(x, 28, a, [40, 900 + i * 120], '#5d6870'); words(x, 34, b, [40, 944 + i * 120]); x.fillStyle = '#dde3de'; x.fillRect(40, 970 + i * 120, 640, 2); });
      }) }),
      photo: async (n) => ({ name: 'IMG_20260101_1200' + (40 + n) + '.jpg', type: 'image/jpeg', bytes: await draw(1200, 900, 'image/jpeg', (x) => {
        const [top, low, far, near] = [['#f3c98b', '#f7e6c8', '#8a7f92', '#3f4a52'], ['#8fb9dc', '#e6f0f5', '#7d9a86', '#2f5140'], ['#5c6f93', '#d9b7a5', '#4f5a74', '#232c3a']][n % 3];
        const g = x.createLinearGradient(0, 0, 0, 640); g.addColorStop(0, top); g.addColorStop(1, low); x.fillStyle = g; x.fillRect(0, 0, 1200, 900);
        x.fillStyle = far; x.beginPath(); x.moveTo(0, 560); [[210, 330], [400, 500], [640, 240 + n * 30], [860, 470], [1040, 360], [1200, 520]].forEach((q) => x.lineTo(...q)); x.lineTo(1200, 900); x.lineTo(0, 900); x.fill();
        x.fillStyle = near; x.beginPath(); x.moveTo(0, 720); [[260, 610], [520, 700], [820, 600], [1200, 710]].forEach((q) => x.lineTo(...q)); x.lineTo(1200, 900); x.lineTo(0, 900); x.fill();
      }) }),
      file: async (name, type, size, more = {}) => ({ name, type, bytes: Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255), ...more }),
    };
    window.__send = async (list, more = {}) => __share({ ...more, files: await Promise.all(list.map(([what, ...args]) => __things[what](...args))) });
  })()`;
}

const NOTE = 'Thursday moves to 14:30, room 2.04. Can you bring the numbers for the heating quote and last week\'s photo of the meter?';
const LINK = 'https://www.example.org/guides/repotting-orchids?from=share';
const LONG = Array.from({ length: 30 }, (_, i) => `${i + 1}. ${['Feed the starter', 'Mix flour and water', 'Rest for an hour', 'Fold the dough', 'Shape and chill'][i % 5]}, then write down the time and the temperature.`).join('\n');

const view = `document.querySelector('.share-view')`;
const gone = `!${view}`;
const titles = `[...document.querySelectorAll('.share-view .srow-title')].map((e) => e.textContent)`;
const toasts = `[...document.querySelectorAll('.toast')].map((e) => e.textContent).join(' | ')`;
/** What the tile in use shows, holds and has the keyboard in. */
const tile = `__mod('lib/workspace.ts').then((m) => {
  const pane = m.workspace.focused(), key = m.draftIdentity(pane), box = document.querySelector('.pane.focused .composer textarea');
  return { chat: m.workspace.panes[pane]?.content.sessionId ?? null, text: m.getDraft(pane), shown: box?.value,
    files: m.composerAttachments(key).map((a) => ({ name: a.name, kind: a.kind, size: a.size, pasted: a.pasted, data: a.data.length })), preparing: m.attachmentsPreparing(key),
    chips: document.querySelectorAll('.pane.focused .composer :is(.attachment, .file-chip)').length,
    keyboard: !!box && document.activeElement === box && box.selectionStart === box.value.length, tiles: m.workspace.orderOf(m.workspace.active()).length, sent: __phone.sent.length };
})`;
const settled = `${tile}.then((t) => !t.preparing && t.keyboard)`;

async function open(label, w, h, { late = false } = {}) {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const { token } = await (await fetch(MOCK + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Share test' }) })).json();
  const p = await device();
  await p.viewport(w, h, true, 2);
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: shell(token, late) });
  await p.goto(APP);
  /** Tap the row, button or anything else that has this text. */
  p.press = async (selector, text) => {
    const at = await p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.getClientRects().length && (${JSON.stringify(text ?? null)} === null || e.textContent.trim() === ${JSON.stringify(text ?? '')})); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    if (!at) throw new Error(`nothing to press: ${selector} ${text ?? ''}`);
    await p.tap(...at);
  };
  p.pick = async (title) => { await p.press('.share-view .srow-title', title); await p.waitFor(gone); };
  /** Share it, and wait for the list of chats. */
  p.share = async (list, more) => { await p.rested(); const id = await p.eval(`__send(${JSON.stringify(list)}, ${JSON.stringify(more ?? {})})`); await p.waitFor(view); return id; };
  return p;
}

async function flows(label, w, h, theme) {
  const at = `${label}/${theme}`;
  // Cold: the share started the app, and the server is slow to answer.
  const p = await open(label, w, h, { late: true });
  await p.eval(`__send([['screenshot']])`);
  await sleep(600);
  check(await p.eval(`${gone} && !!__phone.waiting && !__phone.takes`), `${at}: until the chats are here the share stays in the phone`);
  await p.eval(`__online()`);
  await p.waitFor(view, 20000);
  await p.theme(theme);
  await p.waitFor(`document.querySelector('.share-view .attachment img')?.naturalWidth`);
  await p.waitFor(`__phone.dropped.length`);
  await sleep(400);

  const look = await p.eval(`(() => {
    const v = ${view}, r = v.getBoundingClientRect(), rows = [...v.querySelectorAll('.srow-main')].map((e) => e.getBoundingClientRect());
    const out = [...v.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && !e.closest('.attachments') && (b.left < r.left - 0.5 || b.right > r.right + 0.5); }).map((e) => String(e.className));
    return { full: !r.left && !r.top && r.width === innerWidth && r.height === innerHeight, width: r.width, height: r.height,
      centred: Math.abs(r.left + r.right - innerWidth) < 1 && Math.abs(r.top + r.bottom - innerHeight) < 1, out,
      rows: rows.length, low: rows.filter((b) => b.height < 43.5).length, touching: rows.slice(1).filter((b, i) => b.top < rows[i].bottom - 0.5).length, focus: document.activeElement?.className, over: document.elementFromPoint(innerWidth / 2, r.top + 24)?.closest('.share-view') === v };
  })()`);
  check(w <= 700 ? look.full : look.centred && look.width <= 560 && look.height < h, `${at}: ${w <= 700 ? 'the whole screen' : 'a sheet in the middle'}`, look);
  check(!look.out.length && look.over, `${at}: nothing sticks out, nothing lies over it`, look);
  check(look.rows > 6 && !look.low && !look.touching, `${at}: every chat has a finger's height of its own`, look);
  check(look.focus === 'share-chats', `${at}: the keyboard stays away until the search field is tapped`, look);
  await p.shot(`${SHOTS}/share-${label}-${theme}-one.png`);

  // The same chats as the sidebar, in its order; nothing that isn't an ordinary chat.
  const others = ['A nightly run', 'A helper', 'Housekeeping', 'Put away', 'Only here', 'A room'];
  await p.eval(`__mod('lib/store.ts').then((m) => {
    const like = JSON.parse(JSON.stringify(m.state.sessions['ses_2b7e91c04d5a'].info));
    [{ kind: 'job' }, { kind: 'subagent' }, { internal: true }, { archived: true }, { private: true }, { kind: 'channel' }].forEach((more, i) => m.upsertSession({ ...like, id: 'ses_other' + i, title: ${JSON.stringify(others)}[i], ...more }));
  })`);
  // (The sidebar's first heading also leads to the archive.)
  const items = (root) => `[...document.querySelectorAll('${root} .vrows > li')].map((e) => e.querySelector('.srow-title')?.textContent ?? e.firstChild.textContent)`;
  const listed = await p.eval(items('.share-view'));
  await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`);
  await p.waitFor(`document.querySelector('.sidebar .vrows > .srow')`);
  const sidebar = (await p.eval(items('.sidebar'))).filter((title) => title !== 'Housekeeping'); // A real server sends none like it.
  const n = Math.min(listed.length, sidebar.length);
  check(n > 8 && listed[0] === 'Pinned' && listed.includes('Yesterday') && JSON.stringify(listed.slice(0, n)) === JSON.stringify(sidebar.slice(0, n)), `${at}: the chats are the sidebar's, pinned first`, { listed, sidebar });
  const leads = await p.eval(`[...document.querySelectorAll('.share-view .vrows .srow')].filter((e) => e.querySelector('.srow-lead .avatar, .srow-lead svg, .srow-lead span')).map((e) => e.querySelector('.srow-title').textContent)`);
  check(leads.includes('Plan my week') && leads.includes('Why is CI slow?'), `${at}: a bot's chats have its picture`, leads);
  check(!others.some((t) => listed.includes(t)), `${at}: no scheduled, helper, archived, private or bot-room chats`, listed);

  // One tap: the chat, the picture in its composer, the keyboard there, nothing sent.
  await p.pick('Plan my week');
  await p.waitFor(settled);
  await p.waitFor(`document.querySelector('.pane.focused .composer .attachment img')?.naturalWidth`);
  let t = await p.eval(tile);
  const week = t.chat;
  check(t.files.length === 1 && t.files[0].kind === 'image' && t.files[0].name === 'Screenshot_20260101_120000.png' && t.chips === 1 && !t.text, `${at}: one tap puts the picture into the chat's composer`, t);
  check(await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions[${JSON.stringify(week)}].info.title === 'Plan my week')`), `${at}: that chat is on screen`);
  check(t.keyboard && !t.sent, `${at}: the keyboard is in the message box and nothing was sent`, t);
  check(await p.eval(`!document.querySelector('.drawer-layer.open')`), `${at}: no list or menu is left over the chat`);
  await sleep(500);
  await p.shot(`${SHOTS}/share-${label}-${theme}-picked.png`);

  // Files, into a composer that has something in it already.
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.setDraft(m.workspace.focused(), 'Compare these with'))`);
  await p.share([['file', 'Heating quote.pdf', 'application/pdf', 184320], ['photo', 0], ['photo', 1], ['file', 'Meter readings 2026.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 48128]]);
  await p.waitFor(`document.querySelectorAll('.share-view .attachment img').length === 2`);
  await sleep(300);
  const shown = await p.eval(`[...document.querySelectorAll('.share-view .file-chip')].map((e) => [...e.querySelectorAll('span')].map((s) => s.textContent).filter(Boolean))`);
  check(JSON.stringify(shown) === JSON.stringify([['Heating quote.pdf', '180 KB'], ['Meter readings 2026.xlsx', '47 KB']]), `${at}: files by name and size, pictures as small pictures`, shown);
  await p.shot(`${SHOTS}/share-${label}-${theme}-files.png`);
  await p.pick('Plan my week');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.chat === week && t.text === 'Compare these with' && t.files.map((f) => f.name).join() === 'Screenshot_20260101_120000.png,Heating quote.pdf,IMG_20260101_120040.jpg,IMG_20260101_120041.jpg,Meter readings 2026.xlsx', `${at}: what was there stays, the new files follow in order`, t);
  check(t.files[1].size === 184320 && t.files[1].data === 245760 && t.files[4].size === 48128, `${at}: whole files`, t.files);
  if (w >= 1100) check(t.tiles === (await p.eval(`__mod('lib/workspace.ts').then((m) => new Set(m.workspace.orderOf(m.workspace.active())).size)`)), `${at}: a chat that is open already gets no second tile`, t);

  // Text and a link: as text, below what is there.
  await p.share([], { text: NOTE });
  await sleep(300);
  check(await p.eval(`document.querySelector('.share-text').textContent === ${JSON.stringify(NOTE)} && !document.querySelector('.share-view .attachments')`), `${at}: shared text shows its first lines`);
  await p.shot(`${SHOTS}/share-${label}-${theme}-text.png`);
  await p.pick('Plan my week');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.text === `Compare these with\n${NOTE}\n` && t.shown === t.text && t.files.length === 5, `${at}: text goes below the draft`, t);
  await p.share([], { text: LINK });
  await p.press('.share-view .srow-title', 'New chat');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.chat === null && t.text === `${LINK}\n` && !t.files.length && t.keyboard && !t.sent, `${at}: New chat, with the link as plain text`, t);

  // Long text is a file, as when it is pasted.
  await p.share([], { text: LONG });
  check(await p.eval(`(() => { const e = document.querySelector('.share-text'), r = e.getBoundingClientRect(); return r.height < 80 && r.height > 40; })()`), `${at}: of a long text only the first lines show`);
  await p.press('.share-view .srow-title', 'New chat');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.files.length === 1 && t.files[0].name === 'Pasted text.txt' && t.files[0].pasted === LONG, `${at}: long text becomes a "Pasted text" file`, t);
  const beside = await p.eval(`__mod('lib/workspace.ts').then((m) => m.workspace.order().filter((id) => id !== m.workspace.focused()).map((id) => m.getDraft(id)))`);
  check(t.chat === null && t.text === '' && beside.includes(`${LINK}\n`), `${at}: a new chat of its own has it, the one begun before keeps its words`, [t.text, beside]);

  // Search: by title, and by the bot the chat is with.
  const dropsBefore = await p.eval(`__phone.dropped.length`);
  const searched = await p.share([], { text: NOTE });
  await p.press('.share-view .sb-search input');
  await p.type('caching');
  await p.waitFor(`${titles}.length === 2`);
  check(JSON.stringify(await p.eval(titles)) === JSON.stringify(['New chat', 'Summarize RFC 9110 caching']), `${at}: search finds a chat by its title`, await p.eval(titles));
  await p.press('.share-view [aria-label="Clear search"]');
  await p.press('.share-view .sb-search input');
  await p.type('forge');
  await p.waitFor(`${titles}.length === 2`);
  check(JSON.stringify(await p.eval(titles)) === JSON.stringify(['New chat', 'Why is CI slow?']), `${at}: and by its bot`, await p.eval(titles));
  await p.type('zz');
  await p.waitFor(`${titles}.length === 1`);
  check(await p.eval(`${view}.textContent.includes('Nothing matches “forgezz”.')`), `${at}: nothing found says so, New chat stays`);

  // Closing drops it: the phone's Back, Escape, the X.
  const closes = [['Back', () => p.eval(`history.back()`)], ['Escape', () => p.key('Escape', 'Escape', 0, 27)], ['X', () => p.press('.share-view .modal-close')]];
  const before = await p.eval(tile);
  let last = searched;
  for (const [how, close] of closes) {
    if (last !== searched) await p.waitFor(view);
    await close();
    await p.waitFor(gone);
    await p.waitFor(`__phone.dropped.includes(${last})`);
    const after = await p.eval(tile);
    check(JSON.stringify([after.chat, after.text, after.files]) === JSON.stringify([before.chat, before.text, before.files]) && await p.eval(`!__phone.waiting`), `${at}: ${how} closes it and drops what was shared`, after);
    if (how !== 'X') last = await p.share([['photo', 2]], { text: NOTE });
  }
  check(await p.eval(`__phone.dropped.length`) > dropsBefore, `${at}: the phone was told each time`);
  check(await p.eval(`history.state?.tesseraOverlay === undefined || !document.querySelector('.modal')`), `${at}: Back is free again`);
  check(!(await p.eval(`__phone.sent`)).length, `${at}: nothing was sent, no chat was made`, await p.eval(`__phone.sent`));
  check(!p.errors.length, `${at}: no errors on the page`, p.errors);
  await p.close();
}

/** What goes wrong, and what gets in the way. */
async function edges(label, w, h) {
  const p = await open(label, w, h);
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.ready)`, 20000);
  const text = () => p.eval(toasts);
  const clear = () => p.eval(`document.querySelectorAll('.toast button[aria-label="Dismiss"], .toast .toast-x').forEach((b) => b.click())`);

  // One file can't be read, one is too large, though its app said otherwise: the rest arrives.
  await p.eval(`(async () => { const ok = await __things.photo(0); __share({ files: [
    { name: 'Notes.txt', type: 'text/plain', size: 12, fail: 'unreadable' }, ok, { name: 'Walk.mp4', type: 'video/mp4', size: 900, fail: 'too large' }] }); })()`);
  await p.waitFor(view);
  await p.waitFor(`${toasts}.includes('Notes.txt')`);
  check((await text()).includes("Walk.mp4 is larger than 25 MB. Notes.txt couldn't be read."), `${label}: one message names the files that can't be had`, await text());
  check(await p.eval(`document.querySelectorAll('.toast').length === 1 && !document.querySelector('.share-view .file-chip') && document.querySelectorAll('.share-view .attachment').length === 1`), `${label}: only what can be attached is left in the list`);
  await sleep(300);
  const free = await p.eval(`(() => { const r = document.querySelector('.share-view .modal-close').getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2), t = document.querySelector('.toast').getBoundingClientRect(), h = document.querySelector('.share-view h2').getBoundingClientRect(); return { x: !!hit?.closest('.modal-close'), title: t.top >= h.bottom || t.left >= h.right }; })()`);
  check(free.x && free.title, `${label}: the message lies over neither the title nor the X that closes the list`, free);
  await p.shot(`${SHOTS}/share-${label}-failed.png`);
  await p.pick('Plan my week');
  await p.waitFor(settled);
  let t = await p.eval(tile);
  check(t.files.map((f) => f.name).join() === 'IMG_20260101_120040.jpg', `${label}: the rest is attached`, t);
  await clear();

  // Nothing usable: no list, just the reason.
  const takes = await p.eval(`__phone.takes`);
  await p.eval(`__share({ files: [{ name: 'Holiday.mp4', type: 'video/mp4', size: 400 << 20 }] })`);
  await p.waitFor(`${toasts}.includes('Holiday.mp4 is larger than 25 MB.')`);
  check(await p.eval(`${gone} && __phone.takes > ${takes} && !__phone.read.some((r) => r.startsWith('2:'))`), `${label}: a file that says it is too large is not read, and no list opens for nothing`);
  await clear();
  await p.eval(`__share({ files: [], refused: ['keys.json'] })`);
  await p.waitFor(`${toasts}.includes("keys.json couldn't be read.")`);
  await clear();
  await p.eval(`__share({ files: [{ name: 'Gone.pdf', type: 'application/pdf', size: 900, fail: 'unreadable' }] })`);
  await p.waitFor(`${toasts}.includes("Gone.pdf couldn't be read.")`);
  await p.waitFor(gone);
  await clear();
  await p.eval(`__share({ text: '  ' })`);
  await p.waitFor(`${toasts}.includes("What was shared couldn't be read.")`);
  check(await p.eval(gone), `${label}: nothing to add, no list`);
  await clear();

  // Text that begins like a command is a file: it must not run when it is sent.
  await p.share([], { text: '/yolo' });
  await p.press('.share-view .srow-title', 'New chat');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.text === '' && t.files.length === 1 && t.files[0].pasted === '/yolo', `${label}: text that begins like a command goes in as a file`, t);

  // The composer's own limit counts what is in it already.
  await p.eval(`(async () => { const f = await __things.photo(1); __share({ filesCut: true, files: Array.from({ length: 10 }, (_, i) => ({ ...f, name: 'Page ' + (i + 1) + '.jpg' })) }); })()`);
  await p.waitFor(view);
  await p.waitFor(`document.querySelectorAll('.share-view .attachment img').length === 10`);
  check((await text()).includes('Attach at most 10 files at a time.'), `${label}: more than ten says so`, await text());
  check(await p.eval(`(() => { const e = document.querySelector('.share-view .attachments'); return e.scrollWidth > e.clientWidth && e.getBoundingClientRect().height < 100 && getComputedStyle(e).scrollbarWidth === 'none'; })()`), `${label}: ten files stay one line that scrolls, without a bar under it`);
  await clear();
  await p.pick('Plan my week');
  await p.waitFor(`${tile}.then((t) => t.files.length === 10 && !t.preparing)`, 20000);
  await sleep(300);
  t = await p.eval(tile);
  check(t.files[0].name === 'IMG_20260101_120040.jpg' && t.files[9].name === 'Page 9.jpg' && await p.eval(`document.querySelectorAll('.toast').length`) === 1, `${label}: with one attached already nine more fit, said once`, t.files.map((f) => f.name));
  await clear();

  // Slow files: the list and the chat don't wait for them, and they reach the picked chat wherever the user is by then.
  await p.eval(`__phone.delay = 600`);
  await p.share([['photo', 0], ['photo', 1]], { text: NOTE });
  await p.pick('Summarize RFC 9110 caching');
  await p.waitFor(`${tile}.then((t) => t.keyboard)`);
  t = await p.eval(tile);
  const slow = t.chat;
  check(t.preparing && t.files.length < 2 && t.text === `${NOTE}\n`, `${label}: the text is there at once, the pictures are on their way`, t);
  await p.eval(`__mod('lib/workspace.ts').then((m) => { window.__slow = m.draftIdentity(m.workspace.focused()); m.openSession('ses_2b7e91c04d5a', { newPane: m.workspace.mode() !== 'mobile' }); })`);
  await p.waitFor(`__mod('lib/workspace.ts').then((m) => m.composerAttachments(__slow).length === 2 && !m.attachmentsPreparing(__slow))`, 20000);
  t = await p.eval(tile);
  check(t.chat !== slow && !t.files.length, `${label}: slow pictures go to the picked chat, not to the one on screen now`, t);

  // A chat with nothing in it yet has its own message box, which only comes once that is known.
  await p.eval(`__phone.delay = 0`);
  const other = await wsClient('The other device');
  await other.rpc('create_session', { cwd: null, model: null, title: 'Balcony garden' });
  other.close();
  await p.waitFor(`__mod('lib/store.ts').then((m) => Object.values(m.state.sessions).some((s) => s.info.title === 'Balcony garden' && !s.loaded))`);
  await p.share([], { text: NOTE });
  await p.pick('Balcony garden');
  await p.waitFor(`document.querySelector('.pane.focused .hero .composer textarea')`);
  await sleep(600);
  t = await p.eval(tile);
  check(t.keyboard && t.text === `${NOTE}\n`, `${label}: the keyboard goes along into an empty chat's own message box`, t);

  // A newer share takes the place of one still open; one already picked goes on.
  const first = await p.share([['photo', 0]]);
  await p.eval(`__send([['file', 'Newer.pdf', 'application/pdf', 5000]])`);
  await p.waitFor(`document.querySelector('.share-view .file-chip-name')?.textContent === 'Newer.pdf' && __phone.dropped.includes(${first})`);
  check(await p.eval(`document.querySelectorAll('.share-view').length === 1 && !document.querySelector('.share-view .attachment')`), `${label}: a newer share takes the place of the open one`);

  // The connection goes while it is open: it stays, and so does what was shared.
  await p.eval(`__phone.delay = 0; __offline()`);
  await sleep(500);
  check(await p.eval(`!!${view} && ${titles}.length > 6`), `${label}: without a connection the list stays`);
  await p.pick('Explain my home network');
  await p.waitFor(settled);
  t = await p.eval(tile);
  check(t.files.map((f) => f.name).join() === 'Newer.pdf' && t.keyboard, `${label}: and the file waits in the chat until the server is back`, t);
  await p.eval(`__online()`);
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state === 'connected')`);
  check((await p.eval(tile)).files.length === 1, `${label}: it is still there after reconnecting`);

  // Locked: nothing is shown until the phone is open.
  await p.eval(`__phone.locked = true`);
  await p.eval(`__send([['photo', 2]])`);
  await sleep(500);
  check(await p.eval(`${gone} && !!__phone.waiting`), `${label}: on a locked phone nothing comes up`);
  await p.eval(`__unlock()`);
  await p.waitFor(view);
  // Coming back to the app later doesn't bring it up again.
  await p.press('.share-view .modal-close');
  await p.waitFor(gone);
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  await sleep(400);
  check(await p.eval(gone), `${label}: closed, it doesn't come back`);

  // Over whatever was open: the app's own pages give way to the chat, a chat that is at work keeps its place.
  await p.eval(`__mod('lib/ui.ts').then((m) => m.setSettingsTab('general'))`);
  await p.waitFor(`document.querySelector('.settings')`);
  await p.share([['photo', 1]]);
  const order = await p.eval(titles);
  await p.eval(`__mod('lib/store.ts').then((m) => m.setState('sessions', 'ses_91d0c3e7a8b2', 'info', 'updated_at', Date.now() + 60000))`);
  await sleep(200);
  check(JSON.stringify(await p.eval(titles)) === JSON.stringify(order), `${label}: a chat that gets busy doesn't move the rows under a finger`, await p.eval(titles));
  await p.pick('Plan my week');
  await p.waitFor(settled);
  check(await p.eval(`!document.querySelector('.settings') && !document.querySelector('.modal')`), `${label}: Settings gives way to the picked chat`);
  check(!(await p.eval(`__phone.sent`)).length, `${label}: nothing was sent, no chat was made`, await p.eval(`__phone.sent`));
  check(!p.errors.length, `${label}: no errors on the page`, p.errors);
  await p.close();
}

run(async () => {
  for (const [label, w, h] of SIZES) for (const theme of ['dark', 'light']) await flows(label, w, h, theme);
  await edges('phone', 412, 915);
  await edges('tablet', 1316, 822);
  finish();
});
