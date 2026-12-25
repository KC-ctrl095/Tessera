import { Page } from '../cdp.mjs';

export async function attach(debug) {
  // Attach only to the browser just started with the file flag. The general
  // mock suite helper may start a different browser when a port disappears.
  const info = await (await fetch(`${debug}/json/version`, { headers: { connection: 'close' } })).json();
  const address = new URL(info.webSocketDebuggerUrl);
  address.host = new URL(debug).host;
  address.pathname = new URL(debug).pathname.replace(/\/$/, '') + address.pathname;
  const ws = new WebSocket(address);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map(), listeners = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data), request = pending.get(msg.id);
    if (request) {
      pending.delete(msg.id);
      if (msg.error) request.reject(Error(msg.error.message));
      else request.resolve(msg.result);
    }
    if (msg.method) for (const f of listeners.get(`${msg.sessionId}|${msg.method}`) ?? []) f(msg.params);
  });
  ws.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(Error('Chromium connection closed'));
    pending.clear();
  });
  const conn = {
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(Error('Chromium connection is not open'));
        ws.send(JSON.stringify({ id: ++id, method, params, sessionId }));
        pending.set(id, { resolve, reject });
      });
    },
    on(sessionId, method, fn) {
      const key = `${sessionId}|${method}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
      return () => listeners.get(key).delete(fn);
    },
  };
  const { browserContextId } = await conn.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const p = new Page(conn, sessionId, targetId);
  await p.init();
  return { p, close: () => ws.close() };
}
