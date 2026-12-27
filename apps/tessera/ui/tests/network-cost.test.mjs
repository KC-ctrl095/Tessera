import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as solid from 'solid-js/dist/solid.js';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/networkCost.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

test('a change of connection cost reaches every subscriber', () => {
  const device = { navigator: { connection: new EventTarget() } };
  const cost = {};
  new Function('exports', 'require', 'globalThis', js)(cost, () => solid, device);
  // Chat imports the module before any picture or web view asks about cost.
  const radio = device.navigator.connection = new EventTarget();
  const watches = [];
  device.tesseraNetworkCost = { postMessage: s => watches.push(s) };
  const preview = [], a = [], b = [];
  const dispose = solid.createRoot(stop => {
    solid.createEffect(() => { preview.push(cost.metered()); });
    return stop;
  });
  const stopA = cost.onCostChange(() => a.push(cost.metered()));
  const stopB = cost.onCostChange(() => b.push(cost.metered()));
  const change = fields => Object.assign(radio, fields).dispatchEvent(new Event('change'));
  change({ type: 'cellular' });
  change({ type: 'cellular' });
  assert.deepEqual([preview, a, b], [[false, true], [true], [true]]);
  assert.deepEqual(watches, ['watch']);
  device.tesseraNetworkCost.onmessage({ data: 'false' });
  stopA();
  device.tesseraNetworkCost.onmessage({ data: 'true' });
  stopB();
  change({ saveData: true });
  device.tesseraNetworkCost.onmessage({ data: 'false' });
  change({ saveData: false });
  dispose();
  assert.deepEqual(a, [true, false]);
  assert.deepEqual(b, [true, false, true]);
  assert.deepEqual(preview, [false, true, false, true, false]);
});
