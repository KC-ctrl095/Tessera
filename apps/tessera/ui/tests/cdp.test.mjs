import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A listening port, without launching Chrome or driving a real browser.
async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-test-'));
  const server = createServer((_, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://foreign/' })));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const env = process.env;
  const ws = globalThis.WebSocket;
  const pidFile = path.join(tmp, 'browser.json');
  process.env = { ...env, CDP_PORT: String(port), E2E_BROWSER_PID_FILE: pidFile, CHROMIUM: path.join(tmp, 'chrome') };
  globalThis.WebSocket = class {
    constructor(url) { this.url = url; queueMicrotask(() => this.onopen()); }
  };
  t.after(() => {
    process.env = env;
    globalThis.WebSocket = ws;
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  // Each suite imports the library afresh. Only the runner's pid file is shared.
  const suite = async () => (await import(`./e2e/cdp.mjs?${port}-${Math.random()}`)).browser();
  return { server, port, pidFile, suite };
}

test('a foreign CDP listener is refused before launch or discovery', async t => {
  const { server, port, pidFile, suite } = await fixture(t);
  const connection = t.mock.fn();
  server.on('connection', connection);
  await assert.rejects(suite(), new RegExp(`CDP port ${port} already in use`));
  assert.equal(connection.mock.callCount(), 0);
  assert.equal(fs.existsSync(pidFile), false);
});

test('only suites of the same run share the endpoint announced at launch', async t => {
  const { server, port, pidFile, suite } = await fixture(t);
  server.close();
  const url = `ws://127.0.0.1:${port}/devtools/browser/abcd`;
  fs.writeFileSync(process.env.CHROMIUM, `#!/bin/sh\necho 'DevTools listening on ${url}' >&2\nexec sleep 10\n`, { mode: 0o700 });
  const first = await suite();
  const { pid, start } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => process.kill(pid));
  assert.equal(first.ws.url, url);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  assert.equal((await suite()).ws.url, url);
  assert.equal(JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid, pid);
  fs.writeFileSync(pidFile, JSON.stringify({ pid, start: `${start}0`, webSocketDebuggerUrl: url }));
  await assert.rejects(suite(), /already in use/);
});
