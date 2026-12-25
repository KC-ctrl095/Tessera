// Mock-only notification menu coverage. The same fixtures can capture the base UI for review.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const sizes = [['cover', 344, 882], ['phone', 412, 915], ['fold', 840, 960], ['desktop', 1440, 900]];
const ui = (p, expr) => p.eval(`__mod('lib/ui.ts').then(u => { ${expr} })`);
const settings = (p) => ui(p, `u.openSettings('notifications')`);
const inbox = (p) => p.eval(`__mod('components/NotificationBell.tsx').then(m => m.openInbox())`);
const closeInbox = (p) => p.click('.notification-inbox .modal-close');
const closeSettings = (p) => ui(p, `u.setSettingsTab(null)`);
const more = (p) => p.clickText('.ux-alert-settings .disclosure', 'More');
const row = (id) => `[data-notification="${id}"]`;
const change = (p, selector, value) => p.eval(`(() => {
  const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)};
  e.dispatchEvent(new Event('change', { bubbles: true }));
})()`);

// Only these native calls are faked. The settings component and mock websocket are real.
const android = (token) => `(() => {
  const callbacks = {}, listeners = {}, pending = new Map(); let id = 0, rid = 0, ws;
  window.alertSettings = { enabled: true, approvals: true, finished: true, subagents: false, jobs: true, errors: true, previews: false,
    keepAlive: 'while_busy', quiet: false, quietFrom: '22:00', quietTo: '07:00', permission: 'denied', batteryOptimized: true, keepAliveAvailable: true };
  const emit = (event, payload) => (listeners[event] || []).forEach(id => callbacks[id]?.({ event, id: 1, payload }));
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, transformCallback(cb) { callbacks[++id] = cb; return id; }, async invoke(cmd, args = {}) {
    switch (cmd) {
      case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
      case 'plugin:event|unlisten': case 'servers_save': return null;
      case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Android fixture' }], active: 'srv_mock' };
      case 'server_connect': if (!ws) { ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)})); ws.onopen = () => emit('tessera://status', { state: 'connected', serverId: 'srv_mock', endpoint: location.origin, error: null, encrypted: true, epoch: 1 }); ws.onmessage = e => { const m = JSON.parse(e.data); if (m.event) emit('tessera://event', m.event); else if (pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result ?? null); } }; } return null;
      case 'rpc': return new Promise((resolve, reject) => { const id = ++rid; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method: args.request.method, params: args.request.params })); });
      case 'notifications_get': return { ...window.alertSettings };
      case 'notifications_open_settings': window.openedAlertSettings = true; return null;
      case 'notifications_set': Object.assign(window.alertSettings, args.settings); return { ...window.alertSettings };
      case 'app_resumed': case 'server_disconnect': case 'notifications_seen': case 'notifications_take_opened': return null;
      default: throw 'command ' + cmd + ' not found';
    }
  } };
})()`;

run(async () => {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const peer = await wsClient('Alert fixture');
  const rpc = async (method, params) => {
    const ans = await peer.rpc(method, params);
    if (ans.error) throw new Error(JSON.stringify(ans.error));
    return ans.result;
  };
  const add = (attrs) => rpc('mock_inbox', { add: attrs });
  const p = await device();
  await signIn(p, 'Browser fixture');
  await settings(p); await p.waitFor(`document.querySelector('#device-notifications')`);
  const matrix = async (d, screen, inspect) => {
    for (const [label, w, h] of sizes) {
      await d.viewport(w, h, w < 1000, w < 1000 ? 2 : 1);
      for (const theme of ['dark', 'light']) {
        await d.theme(theme); await sleep(375);
        if (inspect) await inspect(`${label} ${theme}`, w, theme);
        await d.shot(`${SHOTS}/${screen}-${label}-${theme}.png`);
      }
    }
  };
  await p.waitFor(`document.querySelector('#notification-policy select')`);
  const titles = 'Alerts on this device|Send a test|What can alert me?|Quiet at night|Daily summary|Muted';
  check(await p.eval(`(() => { const e = document.querySelector('.ux-alert-settings'); return [...e.querySelectorAll('.setting-title')].map(x => x.textContent).join('|') === '${titles}' && !e.textContent.includes('Not available') && !document.querySelector('#notification-reminders'); })()`), 'the first view holds what people look for, the rest is behind More');
  await closeSettings(p);
  await inbox(p);
  await p.waitFor(`document.querySelector('.inbox-empty')?.textContent.includes('Nothing yet')`);
  await matrix(p, 'inbox-empty', async (label) => {
    check(await p.eval(`!document.querySelector('.inbox-list') && !!document.querySelector('.inbox-read-all:disabled')`), `${label}: empty inbox doesn't offer read actions`);
  });
  await closeInbox(p); await closeSettings(p);
  for (let i = 0; i < 24; i++) await add({ title: `Routine result ${i + 1}`, body: 'The check finished without finding anything new.', kind: 'message', from: 'Monitor', source: 'bot', source_key: 'bot_alert' });
  const reminder = await add({ title: 'Weekly summary', kind: 'reminder', delay: 86400, from: 'Monitor', source: 'job', source_key: 'job_alert' });
  const item = await add({ title: 'Check completed', body: 'The report is ready to read.', kind: 'message', from: 'Monitor', source: 'bot', source_key: 'bot_alert' });
  await p.waitFor(`document.querySelector('html.inbox-news')`);
  await p.eval(`__mod('lib/workspace.ts').then(w => w.openSession('ses_7d3a91e5c4b2'))`);
  await matrix(p, 'bell', async (label, width) => {
    const bell = await p.eval(`document.querySelector('.notification-bell')?.getAttribute('aria-label')`);
    if (width > 700) check(bell === 'Notifications, 25 unread', `${label}: compact bell has the exact unread label`, bell);
    else check(await p.eval(`getComputedStyle(document.querySelector('.head-menu'), '::after').content !== 'none'`), `${label}: closed sidebar signals unread`);
  });
  await inbox(p); await p.waitFor(`document.querySelector('.inbox-list')`);
  await matrix(p, 'inbox-long', async (label, w, theme) => {
    check(await p.eval(`(() => { const e = document.querySelector('.notification-inbox'), c = e.querySelector('.inbox-content'); return c.scrollWidth <= c.clientWidth + 1 && c.scrollHeight > c.clientHeight && [...e.querySelectorAll('.modal-close,.inbox-toolbar button,.inbox-more')].every(b => { const r = b.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; }); })()`), `${label}: long inbox fits, all controls 44 px`);
    const glance = await p.eval(`(() => { const c = document.querySelector('.inbox-content'), box = c.getBoundingClientRect(); const rows = [...c.querySelectorAll('li')]; const lines = (e) => Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight)); return { seen: rows.filter((r) => { const b = r.getBoundingClientRect(); return b.top >= box.top - 1 && b.bottom <= box.bottom + 1; }).length, oneLine: rows.every((r) => lines(r.querySelector('.inbox-head')) === 1 && lines(r.querySelector('.inbox-says')) === 1), edges: new Set(rows.flatMap((r) => [r.querySelector('strong'), r.querySelector('.inbox-says')].map((e) => Math.round(e.getBoundingClientRect().left)))).size }; })()`);
    check(glance.seen >= 10 && glance.oneLine && glance.edges === 1, `${label}: ten entries at a glance, two lines each, on one left edge`, glance);
    // What arrives waits behind "1 new": neither the reading position nor the toolbar moves.
    const visible = await p.eval(`(() => { const c = document.querySelector('.inbox-content'); c.scrollTop = 440; const t = c.getBoundingClientRect().top; const el = [...c.querySelectorAll('li')].find(e => e.getBoundingClientRect().bottom > t); el.dataset.anchorFixture = 'true'; return [el.dataset.notification, el.getBoundingClientRect().top, document.querySelector('.inbox-toolbar').getBoundingClientRect().height]; })()`);
    const arriving = await add({ title: `Arriving at ${w} ${theme}`, kind: 'message', source: 'bot', source_key: 'bot_alert', from: 'Monitor' });
    await p.waitFor(`document.querySelector('.inbox-new')?.textContent.trim() === '1 new'`);
    const stable = await p.eval(`(() => { const el = document.querySelector('[data-anchor-fixture]'); const t = document.querySelector('.inbox-toolbar').getBoundingClientRect(); return el.dataset.notification === '${visible[0]}' && Math.abs(el.getBoundingClientRect().top - ${visible[1]}) < 2 && t.height === ${visible[2]} && !document.querySelector('${row(arriving.id)}'); })()`);
    check(stable, `${label}: arrival preserves the visible row and toolbar`);
    await rpc('cancel_notification', { id: arriving.id });
    await p.eval(`document.querySelector('[data-anchor-fixture]').removeAttribute('data-anchor-fixture'); document.querySelector('.inbox-content').scrollTop = 0;`);
    // Next pair shows the same list, not a growing fixture.
    await p.waitFor(`!document.querySelector('.inbox-new')`);
  });
  {
    await p.viewport(344, 882, true, 2);
    const late = await add({ title: 'Came while the list was open', kind: 'message', source: 'bot', source_key: 'bot_alert', from: 'Monitor' });
    await p.waitFor(`document.querySelector('.inbox-new')`);
    await p.eval(`document.querySelector('.inbox-content').scrollTop = 440`);
    const pill = await p.box('.inbox-new'); await p.tap(pill.cx, pill.cy);
    await p.waitFor(`document.querySelector('${row(late.id)}') && !document.querySelector('.inbox-new')`);
    check(await p.eval(`document.querySelector('.inbox-content').scrollTop === 0`), 'pressing it shows what came, at the top');
    await rpc('cancel_notification', { id: late.id });
    const b = await p.box(`${row(item.id)} .inbox-item`); await p.tap(b.cx, b.cy);
    await p.waitFor(`!document.querySelector('${row(item.id)}').classList.contains('unread')`);
    check((await rpc('list_notification_inbox')).find(n => n.id === item.id)?.seen, 'one phone tap on a notification without a chat marks it read everywhere');
    await rpc('set_notification_source', { key: item.source_key, kind: 'message', level: 'digest' });
    const options = async (id) => { await p.click(`${row(id)} .inbox-more`); await p.waitFor(`document.querySelector('.menu-pop .menu-item')`); };
    await options(item.id);
    check(await p.eval(`document.querySelector('.menu-pop').textContent.includes('wait for the summary unless you asked for an alert.')`), 'its … says why it came');
    check((await rpc('get_notification_policy')).sources.some(r => r.key === item.source_key && r.level === 'digest'), 'opening … does not change the earlier choice');
    await p.clickText('.menu-pop .menu-item', 'Mute');
    await p.waitFor(`document.querySelector('${row(item.id)} .inbox-muted')`);
    const rules = (await rpc('get_notification_policy')).sources;
    check(rules.length === 1 && rules[0].key === item.source_key && rules[0].level === 'silent' && rules[0].kind == null && rules[0].name === 'Monitor', 'Mute is about everything from the one the entry names, and takes the place of the earlier choice', rules);
    check((await add({ title: 'Approval of a muted bot', kind: 'approval', source_key: item.source_key, from: 'Monitor' })).level === 'silent', 'its approvals are quiet too: they wait in the list');
    await closeInbox(p);
    await settings(p);
    await p.waitFor(`document.querySelector('#notification-source-rules li')`);
    check(await p.eval(`document.querySelector('#notification-source-rules li').textContent.includes('Monitor')`), 'Settings lists who is muted by name');
    await p.clickText('#notification-source-rules button', 'Unmute');
    await p.waitFor(`document.querySelector('#notification-source-rules').textContent.includes('Nothing')`);
    check(!(await rpc('get_notification_policy')).sources.length, 'Unmute removes that choice');
    await closeSettings(p); await inbox(p);
    await p.waitFor(`document.querySelector('${row(reminder.id)}')`);
    // (A day ahead: its day and time, as every moment is written, lib/when.ts.)
    const comes = await p.eval(`(() => { const at = new Date(${reminder.due_at}); return [document.querySelector('${row(reminder.id)} time').textContent, at.toLocaleDateString([], { weekday: 'short' }) + ' ' + at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), !!document.querySelector('.inbox-muted')]; })()`);
    check(comes[0] === comes[1] && !comes[2], 'unmuted in the list as well; a reminder says when it comes', comes);
    await options(reminder.id);
    await p.clickText('.menu-pop .menu-item', 'Cancel reminder');
    await p.waitFor(`!document.querySelector('${row(reminder.id)}')`);
    check(!(await rpc('list_notification_inbox')).some(n => n.id === reminder.id), 'Cancel removes a future reminder from the server');
  }
  await closeInbox(p);
  // Leave only the settings UI in the capture, not any toast from the mute fixture.
  await p.eval(`document.querySelectorAll('.toast-x').forEach(b => b.click()); window.Notification = class { static permission = 'denied'; async close() {} };`);
  await settings(p); await p.waitFor(`document.querySelector('#device-notifications') && document.querySelector('#notification-policy select')`);
  await matrix(p, 'settings', async (label) => {
    check(await p.eval(`document.querySelector('#device-notifications').textContent.includes("Blocked in this browser's settings for this site.") && document.querySelector('#device-notifications [role=switch]').disabled && !document.querySelector('#notification-reminders')`), `${label}: denied browser permission explains remedy; extras folded`);
    check(await p.eval(`(() => { const e = document.querySelector('.settings-body'); return e.scrollWidth <= e.clientWidth + 1; })()`), `${label}: settings fit without sideways scroll`);
    check(await p.eval(`(() => { const e = document.querySelector('.ux-alert-settings'); return [...e.querySelectorAll('.setting-title')].map(x => x.textContent).join('|') === '${titles}'; })()`), `${label}: the same rows with entries in the list`);
  });
  {
    await p.eval(`window.Notification = class { static permission = 'granted'; static async requestPermission() { return 'granted'; } constructor() { window.alertPosts = (window.alertPosts ?? 0) + 1; } close() {} }; window.dispatchEvent(new Event('focus'));`);
    await p.click('#device-notifications [role=switch]');
    await p.waitFor(`document.querySelector('#device-notifications [aria-checked=true]')`);
    await change(p, '#notification-policy select', 'inbox');
    for (let i = 0; i < 50 && (await rpc('get_notification_policy')).preset !== 'inbox'; i++) await sleep(100);
    check((await add({ title: 'Needed but nothing may alert', kind: 'approval' })).level === 'silent', 'the choice for all devices wins over a browser that is on');
    await p.clickText('#notification-test button', 'All devices');
    await p.waitFor(`window.alertPosts === 1`);
    check((await rpc('list_notification_inbox')).some(n => n.kind === 'test' && n.level === 'page'), 'a test comes even when nothing may alert, with the browser permission');
    await change(p, '#notification-policy select', 'important');
  }
  const token = (await (await fetch(MOCK + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Android fixture' }) })).json()).token;
  const d = await device(); await d.viewport(344, 882, true, 2);
  await d.send('Page.addScriptToEvaluateOnNewDocument', { source: android(token) });
  await d.goto(APP); await d.waitFor(`document.querySelector('.workspace')`, 15000);
  await settings(d); await d.waitFor(`document.querySelector('.notify-system')`);
  await matrix(d, 'settings-android', async (label) => {
    check(await d.eval(`document.querySelector('#device-notifications').textContent.includes("Blocked in this device's settings.") && document.querySelector('#device-notifications [role=switch]').disabled && document.querySelector('.notify-system').textContent === 'Open system settings'`), `${label}: denied native permission names the blocker and system fix`);
    check(await d.eval(`!document.querySelector('#notification-sound') && document.querySelector('.ux-alert-settings .setting-scope').textContent === 'This device' && (({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth + 1)(document.querySelector('.settings-body'))`), `${label}: Android options folded; device scope first; nothing sideways`);
  });
  {
    await d.click('.notify-system');
    check(await d.eval(`window.openedAlertSettings === true`), 'denied permission links to the native settings command');
    // One night for all devices, kept by the server: the phone has no second one of its own.
    await d.click('#notification-quiet-hours [role=switch]');
    await d.waitFor(`document.querySelector('[aria-label="From"]:enabled')`);
    await change(d, '[aria-label="From"]', '21:30');
    for (let i = 0; i < 50 && (await rpc('get_notification_policy')).quiet_from !== 1290; i++) await sleep(100);
    const night = await rpc('get_notification_policy');
    check(night.quiet && night.quiet_from === 1290 && night.quiet_to === 420, 'quiet at night, switched on at the phone, holds for all devices', night);
    await d.eval(`window.alertSettings.permission = 'granted'; window.dispatchEvent(new Event('focus'))`);
    await d.waitFor(`!document.querySelector('.notify-system')`);
    await more(d);
    await d.waitFor(`document.querySelector('#notification-sound')`);
    check(await d.eval(`document.querySelectorAll('#notification-quiet-hours').length === 1 && !window.alertSettings.quiet && document.querySelector('#notification-sound').textContent.includes('system settings')`), 'the phone keeps no second night; its sound is the system’s');
    await d.eval(`document.querySelector('#notification-quiet-hours').scrollIntoView({ block: 'center' })`);
    await d.shot(`${SHOTS}/settings-android-quiet.png`);
  }
  await d.close(); await p.close(); peer.close(); finish();
});
