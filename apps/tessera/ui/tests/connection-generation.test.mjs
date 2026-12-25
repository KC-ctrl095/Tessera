// What an answer from the server is measured by (src/lib/connectionGeneration.ts): the connection it came over.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

async function fresh() {
  const source = readFileSync(new URL('../src/lib/connectionGeneration.ts', import.meta.url), 'utf8').replace(/import .*backend.*\n/, '');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  let hear;
  globalThis.backend = { onStatus: (cb) => (hear = cb) };
  const { connectionGeneration } = await import(`data:text/javascript,${encodeURIComponent(js)}#${Math.random()}`);
  return { now: connectionGeneration, hear: (s) => hear({ endpoint: null, error: null, ...s }) };
}

test('told twice that it is connected, it is still the same connection', async () => {
  // Pairing says it, and so does taking over the connection it made. The first list is on its way in between: thrown
  // away for the second one, a new device would stay on "Connecting" until the app is opened again.
  const { now, hear } = await fresh();
  hear({ state: 'connecting', serverId: 'a' });
  hear({ state: 'connected', serverId: 'a', epoch: 7 });
  const asked = now();
  hear({ state: 'connected', serverId: 'a', epoch: 7 });
  assert.equal(now(), asked);
});

test('another connection, another server and a connection that ended are something else', async () => {
  const { now, hear } = await fresh();
  const seen = new Set([now()]);
  for (const s of [{ state: 'connected', serverId: 'a', epoch: 1 }, { state: 'connected', serverId: 'a', epoch: 2 }, { state: 'connected', serverId: 'b', epoch: 2 }, { state: 'offline', serverId: 'b' }, { state: 'connected', serverId: 'b', epoch: 2 }, { state: 'connected', serverId: 'b' }, { state: 'connected', serverId: 'b' }]) {
    hear(s);
    seen.add(now());
  }
  assert.equal(seen.size, 8);
});
