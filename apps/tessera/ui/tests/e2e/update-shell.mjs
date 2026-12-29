// A stand-in for the app's native side, for the update suites: it connects and reconnects like the shell, and
// plays `app_update_state` / `app_update_start`. Nothing is installed.
//   __shell.calls   the native commands of updates, in order
//   app             { version, platform, way, brings_server, why } (kept over a reload, as an installed app is)
//                   and `running`, `failed` as the app says them after a reload
//   start           how app_update_start goes: { ms, install, fails, stays, comes, asks } (`comes`: the version it is afterwards;
//                   left out: the one asked for; "old": the one before runs again; `asks`: Android's question stays
//                   open until __shell.answer(yes))
//   __shell.more    further native commands a suite plays itself, by name
//   first           nothing is set up yet: the first page, whose "Start Tessera here" finds the server
import { APP, MOCK } from "./cdp.mjs";

export function source(token, app, start, first = false) {
  return `(() => {
    if (!sessionStorage.getItem('shell.app')) sessionStorage.setItem('shell.app', ${JSON.stringify(JSON.stringify(app))});
    const app = () => JSON.parse(sessionStorage.getItem('shell.app')), start = ${JSON.stringify(start)};
    const kept = JSON.parse(sessionStorage.getItem('shell.calls') || '[]');
    const callbacks = {}, listeners = {}, pending = new Map();
    let ws, rid = 0, cid = 0, epoch = 0;
    const shell = window.__shell = { calls: kept, start };
    const emit = shell.emit = (event, payload) => (listeners[event] || []).forEach((id) => callbacks[id]?.({ event, id, payload }));
    // (Only a connection that stands has a number, as in crates/client: the page takes one for a line it can ask over.)
    const status = (state) => emit('tessera://status', { state, serverId: 'srv_mock', endpoint: state === 'connected' ? location.origin : null, encrypted: true, error: null, epoch: state === 'connected' ? ++epoch : null });
    const rpc = shell.rpc = (request) => new Promise((resolve, reject) => { const id = ++rid; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, ...request })); });
    const connect = () => {
      const s = ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)}));
      s.onopen = () => status('connected');
      s.onclose = () => { for (const p of pending.values()) p.reject({ code: 'transport', message: 'Connection lost' }); pending.clear(); status('offline'); setTimeout(connect, 400); };
      s.onmessage = (m) => { const x = JSON.parse(m.data); if (x.event) return emit('tessera://event', x.event); const p = pending.get(x.id); pending.delete(x.id); if (p) x.error ? p.reject(x.error) : p.resolve(x.result ?? null); };
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const commands = {
      app_update_state: () => ({ ...app(), ...(shell.running ? { running: shell.running } : {}) }),
      async app_update_start(args) {
        const step = (stage, percent) => { shell.running = { stage, ...(percent === undefined ? {} : { percent }) }; emit('tessera://app-update', shell.running); };
        const version = JSON.parse(args.manifest).version;
        for (const p of [0, 25, 50, 75, 100]) { step('downloading', p); await sleep((start.ms ?? 1000) / 5); if (start.fails && p === 50) { shell.running = null; throw start.fails; } }
        step('installing');
        if (start.asks && !await new Promise((r) => { shell.answer = r; })) { shell.running = null; throw 'The update was cancelled. Tessera is as it was.'; }
        await sleep(start.install ?? 300);
        step('restarting');
        if (start.stays) return null;
        // A setup that brings the server: that one is away too, and comes back as the new version.
        if (app().brings_server) await fetch('${MOCK}/__mock/updates', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: start.comes === 'old' ? {} : { current: version } }) });
        setTimeout(() => {
          if (start.comes !== 'old') sessionStorage.setItem('shell.app', JSON.stringify({ ...app(), version: start.comes ?? version }));
          sessionStorage.setItem('shell.calls', JSON.stringify(shell.calls));
          location.reload();
        }, 400);
        return null;
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
      transformCallback(cb, once) { const id = ++cid; callbacks[id] = (x) => { if (once) delete callbacks[id]; cb(x); }; return id; },
      async invoke(cmd, args = {}) {
        if (cmd.startsWith('app_update_')) { shell.calls.push({ cmd, args }); return commands[cmd](args); }
        if (cmd === 'plugin:event|listen') { (listeners[args.event] ||= []).push(args.handler); return args.handler; }
        if (shell.more?.[cmd]) return shell.more[cmd](args);
        if (cmd === 'local_server_detect') return { available: true, running: false, url: null, saved: false };
        if (cmd === 'local_server_start') { sessionStorage.setItem('shell.there', '1'); return 'srv_mock'; }
        if (cmd === 'servers_get') return ${first} && !sessionStorage.getItem('shell.there') ? { servers: [], active: null } : { servers: [{ id: 'srv_mock', name: 'Mock server', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'This app' }], active: 'srv_mock' };
        if (cmd === 'server_connect' || cmd === 'server_switch') { if (!ws) connect(); else if (ws.readyState === 1) status('connected'); return null; }
        if (cmd === 'rpc') return rpc(args.request);
        return null;
      },
    };
  })();`;
}

/** This page is an app from now on. */
export async function asApp(p, app, { start = {} } = {}) {
  const { token } = await (await fetch(MOCK + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "123456", device_name: "This app" }) })).json();
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: source(token, { version: "0.3.0", platform: "linux-x86_64-desktop", way: "itself", brings_server: false, ...app }, start) });
  await p.goto(APP, 600);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
}
