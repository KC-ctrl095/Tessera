// Real notification settings UI with a synthetic native command bridge.
// No OS daemon, Android device or production server is used.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, sleep, wsClient } from './cdp.mjs';

function shell(token) {
  return `(() => {
    const callbacks = {}, listeners = {}, pending = new Map(); let id = 0, rid = 0, ws;
    window.__notificationSettings = { enabled: true, approvals: true, finished: true, subagents: true, jobs: true, errors: true, previews: false, keepAlive: 'while_busy', quiet: false, quietFrom: '22:00', quietTo: '07:00', permission: 'granted', batteryOptimized: null, keepAliveAvailable: false };
    const emit = (event, payload) => (listeners[event] || []).forEach(id => callbacks[id]?.({ event, id: 1, payload }));
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, transformCallback(cb) { callbacks[++id] = cb; return id; }, async invoke(cmd, args = {}) {
      switch (cmd) {
        case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
        case 'plugin:event|unlisten': return null;
        case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Notification settings' }], active: 'srv_mock' };
        case 'servers_save': return null;
        case 'server_connect': if (!ws) { ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)})); ws.onopen = () => emit('tessera://status', { state: 'connected', serverId: 'srv_mock', endpoint: location.origin, error: null, encrypted: true, epoch: 1 }); ws.onmessage = e => { const m = JSON.parse(e.data); if (m.event) emit('tessera://event', m.event); else if (pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result ?? null); } }; } return null;
        case 'rpc': return new Promise((resolve, reject) => { const id = ++rid; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method: args.request.method, params: args.request.params })); });
        case 'notifications_get': return { ...window.__notificationSettings };
        case 'notifications_set': Object.assign(window.__notificationSettings, args.settings); return { ...window.__notificationSettings };
        case 'notifications_test': window.__shownHere = true; return { ...window.__notificationSettings };
        case 'app_resumed': case 'server_disconnect': case 'notifications_seen': case 'notifications_take_opened': return null;
        default: throw 'command ' + cmd + ' not found';
      }
    } };
  })()`;
}

run(async () => {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const peer = await wsClient('Notification settings fixture');
  const token = (await (await fetch(MOCK + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Notification settings' }) })).json()).token;
  const p = await device();
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: shell(token) });
  await p.goto(APP); await p.waitFor(`document.querySelector('.workspace')`, 15000);
  await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab('notifications'))`);
  const policy = async () => (await peer.rpc('get_notification_policy')).result;
  const until = async (fn) => { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  const choose = (selector, value) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const said = `document.querySelector('#notification-test [role=status]').textContent`;
  await p.waitFor(`document.querySelector('#notification-policy select') && document.querySelector('#device-notifications [aria-checked=true]')`);
  check(await p.eval(`[...document.querySelectorAll('.ux-alert-settings .setting-title')].map(x => x.textContent).join('|') === 'Alerts on this device|Send a test|What can alert me?|Quiet at night|Daily summary|Muted'`), 'the first view: this device, then what holds for all of them');
  for (const on of [false, true]) {
    await p.click('#device-notifications [role=switch]');
    check(await until(() => p.eval(`window.__notificationSettings.enabled === ${on} && !!document.querySelector('#device-notifications [aria-checked=${on}]')`)), `one switch turns this device's alerts ${on ? 'on' : 'off'}`);
    check(await p.eval(`(({ finished, subagents, approvals, errors }) => finished && !subagents && approvals && errors)(window.__notificationSettings)`), '…and leaves what it had chosen about finished chats');
  }
  // Quiet at night: off unless switched on, two free times, on the server, by the person's own clock.
  const tops = `['#notification-quiet-hours [role=switch]', '#notification-digest', '#notification-source-rules'].map((s) => document.querySelector(s).getBoundingClientRect().top).join()`;
  const before = await p.eval(tops);
  check(!(await policy()).quiet && await p.eval(`document.querySelectorAll('#notification-quiet-hours input:disabled').length === 2`), 'quiet at night is off until it is switched on');
  await p.click('#notification-quiet-hours [role=switch]');
  await p.waitFor(`document.querySelectorAll('#notification-quiet-hours input:enabled').length === 2`);
  check(await until(async () => (await policy()).quiet) && await p.eval(tops) === before, 'nothing on the page moves when it is switched on', [before, await p.eval(tops)]);
  check(await p.eval(`document.querySelector('[aria-label="From"]').value === '22:00' && document.querySelector('[aria-label="Until"]').value === '07:00'`), 'from ten to seven to begin with');
  await choose('[aria-label="From"]', '21:45');
  await choose('[aria-label="Until"]', '06:30');
  check(await until(async () => (({ quiet, quiet_from, quiet_to }) => quiet && quiet_from === 1305 && quiet_to === 390)(await policy())), 'both times are free, and two quick changes are both saved', await policy());
  check((await policy()).time_zone === await p.eval(`Intl.DateTimeFormat().resolvedOptions().timeZone`), 'the times go by the clock of the person');
  await p.click('#notification-quiet-hours [role=switch]');
  check(await until(async () => !(await policy()).quiet), 'and it goes off again');
  // The daily summary at any time.
  check(await p.eval(`document.querySelector('[aria-label="How often the summary comes"]').value === 'daily' && document.querySelector('[aria-label="Time of the daily summary"]').value === '18:00'`), 'the daily summary comes at 18:00 by default');
  await choose('[aria-label="Time of the daily summary"]', '07:15');
  check(await until(async () => (await policy()).daily_at[0] === 435), 'its time is free');
  await choose('[aria-label="How often the summary comes"]', 'hourly');
  check(await until(async () => (await policy()).hourly) && await p.eval(`!document.querySelector('[aria-label="Time of the daily summary"]')`), 'or it comes every hour, without a time');
  await choose('[aria-label="How often the summary comes"]', 'daily');
  // What is muted, with a way back.
  check(await p.eval(`document.querySelector('#notification-source-rules').textContent.includes('Nothing')`), 'nothing is muted');
  const source = (await peer.rpc('mock_inbox', { add: { title: 'Synthetic monitoring result', source_key: 'bot_settings', source: 'bot', from: 'Monitor', urgent: true } })).result;
  await peer.rpc('set_notification_source', { key: source.source_key, level: 'silent' });
  await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab(null))`);
  await p.waitFor(`!document.querySelector('.ux-alert-settings')`);
  await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab('notifications'))`);
  await p.waitFor(`document.querySelector('[aria-label="Unmute Monitor"]')`);
  await p.click('[aria-label="Unmute Monitor"]');
  check(await until(async () => !(await policy()).sources.length) && await until(() => p.eval(`document.querySelector('#notification-source-rules').textContent.includes('Nothing')`)), 'Muted lists it, Unmute ends it');
  // A test: on this device, or to all of them; what came of it is one line.
  await p.clickText('#notification-test button', 'This device');
  check(await until(() => p.eval(`window.__shownHere === true && ${said} === 'Shown on this device.'`)), 'a test on this device is shown by this device');
  check(!(await peer.rpc('list_notification_inbox')).result.some(n => n.kind === 'test'), '…and goes to no other');
  await p.clickText('#notification-test button', 'All devices');
  await p.waitFor(`${said} === 'On its way…'`);
  const test = (await peer.rpc('list_notification_inbox')).result.find(n => n.kind === 'test');
  check(test?.level === 'page' && test.urgent, 'server test uses the real urgent Page path');
  await peer.rpc('report_notification_delivery', { ids: [test.id] });
  check(await until(() => p.eval(`${said} === 'Arrived on Notification settings fixture.'`)), 'it says where it arrived, once that device said so', await p.eval(said));
  for (const [label, width, height] of [['desktop', 1440, 900], ['phone', 390, 844], ['cover', 344, 882], ['fold', 880, 1000]]) {
    await p.viewport(width, height, width < 1000, width < 1000 ? 2 : 1);
    for (const theme of ['light', 'dark']) {
      await p.theme(theme); await sleep(400);
      const controls = await p.eval(`[...document.querySelectorAll('.ux-alert-settings :is(select, input, .btn)')].map((e) => { const r = e.getBoundingClientRect(); return [e.ariaLabel || e.textContent, r.left, r.right, r.height]; }).filter(([, l, r, h]) => l < 0 || r > innerWidth + 1 || h < ${width < 1000 ? 44 : 28})`);
      check(!controls.length, `${label} ${theme} choices fit and are big enough to press`, controls);
      check(await p.eval(`[...document.querySelectorAll('.ux-alert-settings .setting-help')].every((e) => !e.textContent || e.getBoundingClientRect().width >= 130)`), `${label} ${theme} no text is squeezed beside its control`);
      check(await p.eval(`!document.querySelector('.settings').textContent.includes("Helpers' reports")`), `${label} ${theme} has no helper/progress notification choice`);
      await p.shot(`${SHOTS}/notification-policy-${label}-${theme}.png`);
    }
  }
  await peer.close(); await p.close(); await finish();
});
