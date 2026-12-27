import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
const calls = [], events = new Map();
globalThis.nativeCore = { invoke: async (...args) => { if (args[0] !== 'page_events') calls.push(args); } };
globalThis.nativeEvent = { listen: async (name, fn) => { events.set(name, fn); } };
const source = fs.readFileSync(new URL('../src/lib/transport.ts', import.meta.url), 'utf8')
  .replace(/^import .*from "\.\/util";$/m, 'const lsGet = () => null, lsSet = () => {}, uid = () => "test";')
  .replace('import("@tauri-apps/api/core")', 'Promise.resolve(globalThis.nativeCore)')
  .replace('import("@tauri-apps/api/event")', 'Promise.resolve(globalThis.nativeEvent)');
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { TauriTransport } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const link = new TauriTransport(), statuses = [];
link.onStatus(s => statuses.push(s.state));
await new Promise(r => setImmediate(r));
const emit = (epoch) => events.get('tessera://status')({ payload: { state: 'connected', serverId: 'same', epoch } });
const request = { method: 'listen_start', params: { operation: 'phrase' } };
link.selectServer('same');
emit(11);
const old = link.call(request, new AbortController().signal);
emit(12);
await assert.rejects(old, /connection changed/i);
assert.deepEqual(calls, []);
assert.deepEqual(statuses, ['connected', 'disconnected', 'connected']);
await link.call(request, new AbortController().signal);
assert.deepEqual(calls.pop(), ['rpc', { request, serverId: 'same', epoch: 12 }]);
await link.call(request);
assert.deepEqual(calls.pop(), ['rpc', { request, serverId: 'same' }]);
console.log('ok native RPC pins the current epoch and never calls after it changes');
